/**
 * 准备期停止的源码级集成：真实 SessionManager → 产品 pi 工厂 → 已装 pi → loopback SSE。
 * 只在公开扩展注册边界加入可控钩子，HTTP/转录/终态均走产品实现，不复制运行循环。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelRuntime, type AgentSession, type ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { Credential } from '@earendil-works/pi-ai'
import type { ProtocolEvents } from '../../../src/protocol'
import { InspectStore, JsonStorageDriver } from '../../../src/host/storage'
import { ApprovalRegistry } from '../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../src/host/runtime/mcp/config'
import { ProjectRegistry } from '../../../src/host/runtime/project'
import { SessionManager } from '../../../src/host/runtime/session/manager'
import { SkillStore } from '../../../src/host/runtime/skills/store'
import { readPiTranscript } from '../../../src/host/kernel/pi-session-factory'

const imageFixture = resolve('tests/fixtures/附件兼容/一像素.png')

const hooks = vi.hoisted(() => ({
  input: (): Promise<{ action: 'continue' | 'handled' } | undefined> => Promise.resolve(undefined),
  beforeStart: (): Promise<void> => Promise.resolve(),
  payload: (...args: [unknown]): Promise<unknown> => { void args; return Promise.resolve(undefined) },
  build: (): Promise<void> => Promise.resolve(),
  compactAbort: (): Promise<void> => Promise.resolve(),
  sessions: [] as AgentSession[],
  prompts: [] as Promise<void>[]
}))

vi.mock('../../../src/host/runtime/hook-seat', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/host/runtime/hook-seat')>()
  return {
    ...original,
    createCogentHooks: (options: Parameters<typeof original.createCogentHooks>[0]) => {
      const extension = original.createCogentHooks(options)
      const factory = typeof extension === 'function' ? extension : extension.factory
      return {
        ...(typeof extension === 'function' ? { name: 'preparation-test-hooks' } : extension),
        factory: (api: ExtensionAPI) => {
          const initialized = factory(api)
          api.on('input', () => hooks.input())
          api.on('before_agent_start', () => hooks.beforeStart())
          api.on('before_provider_request', (event) => hooks.payload(event.payload))
          return initialized
        }
      }
    }
  }
})

vi.mock('../../../src/host/kernel/pi-session-factory', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/host/kernel/pi-session-factory')>()
  return {
    ...original,
    createPiSession: async (options: Parameters<typeof original.createPiSession>[0]) => {
      await hooks.build()
      const result = await original.createPiSession(options)
      hooks.sessions.push(result.session)
      const prompt = result.session.prompt.bind(result.session)
      result.session.prompt = (...args) => {
        const pending = prompt(...args)
        hooks.prompts.push(pending)
        return pending
      }
      const compact = result.session.compact.bind(result.session)
      const abort = result.session.abort.bind(result.session)
      let inCompaction = false
      result.session.compact = async (...args) => {
        inCompaction = true
        try { return await compact(...args) } finally { inCompaction = false }
      }
      result.session.abort = async () => {
        if (inCompaction) await hooks.compactAbort()
        await abort()
      }
      return result
    }
  }
})

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((done) => { release = done })
  return { promise, release }
}

const PROVIDER = 'custom/preparation-stop'
const MODEL = 'preparation-model'
type Terminal =
  | { method: 'run.completed'; params: ProtocolEvents['run.completed'] }
  | { method: 'run.failed'; params: ProtocolEvents['run.failed'] }

let root: string
let sourceRoot: string
let server: Server
let manager: SessionManager
let sessionId: string
let requests: string[]
let terminals: Terminal[]
let answer: { text: string; finish: 'stop' | 'length' }
let releases: Array<() => void>

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cogent-preparation-http-'))
  sourceRoot = mkdtempSync(join(tmpdir(), 'cogent-preparation-source-'))
  requests = []
  terminals = []
  releases = []
  hooks.sessions = []
  hooks.prompts = []
  hooks.input = () => Promise.resolve(undefined)
  hooks.beforeStart = () => Promise.resolve()
  hooks.payload = () => Promise.resolve(undefined)
  hooks.build = () => Promise.resolve()
  hooks.compactAbort = () => Promise.resolve()
  answer = { text: '完整回答', finish: 'stop' }
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (part: Buffer) => { body += part.toString() })
    request.on('end', () => {
      requests.push(body)
      const frame = (delta: object, finish: string | null) => ({
        id: 'preparation-test', object: 'chat.completion.chunk', created: 0, model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }]
      })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: answer.text }, null))}\n\n`)
      // length必须实报用满模型输出上限；极低用量的length会被pi当可恢复异常先撤销。
      const outputTokens = answer.finish === 'length' ? 4_096 : 2
      response.write(`data: ${JSON.stringify({ ...frame({}, answer.finish), usage: {
        prompt_tokens: 10, completion_tokens: outputTokens, total_tokens: 10 + outputTokens
      } })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const storedCredentials = new Map<string, Credential>([[PROVIDER, { type: 'api_key', key: 'preparation-test-key' }]])
  const runtime = await ModelRuntime.create({
    modelsPath: null, modelsStorePath: join(root, 'models-cache.json'), refreshOnCreate: false,
    credentials: {
      read: (id) => Promise.resolve(storedCredentials.get(id)),
      list: () => Promise.resolve([...storedCredentials].map(([providerId, credential]) => ({ providerId, type: credential.type }))),
      modify: async (id, update) => {
        const value = await update(storedCredentials.get(id))
        if (value === undefined) storedCredentials.delete(id)
        else storedCredentials.set(id, value)
        return value
      },
      delete: (id) => { storedCredentials.delete(id); return Promise.resolve() }
    }
  })
  const credentials = new CredentialRegistry()
  credentials.set(PROVIDER, 'preparation-test-key')
  const storage = new JsonStorageDriver(root)
  manager = new SessionManager(credentials, storage, (method, params) => {
    if (method === 'run.completed') terminals.push({ method, params: params as ProtocolEvents['run.completed'] })
    if (method === 'run.failed') terminals.push({ method, params: params as ProtocolEvents['run.failed'] })
  }, new ProjectRegistry(storage), new ApprovalRegistry(root), new McpConfigStore(root),
  new SkillStore(root, join(root, 'agents')), new InspectStore(root), runtime, root)
  // 请求数量与载荷断言只针对主 Agent，后台标题的并发/取消由标题专册覆盖。
  manager.titleSettings.set({ enabled: false })
  manager.syncCustomProviders([{ id: PROVIDER, name: '准备期测试', baseUrl: endpoint, models: [],
    modelDefs: [{ id: MODEL, reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 4_096 }]
  }], [])
  sessionId = manager.create({ cwd: root }).id
})

afterEach(async () => {
  for (const release of releases) release()
  await Promise.allSettled(hooks.prompts)
  manager.disposeAll()
  for (const session of hooks.sessions) session.dispose()
  server.closeAllConnections()
  await new Promise<void>((done) => { server.close(() => done()) })
  // 删除目标必须是本测试在系统临时根下创建的单个目录。
  expect(dirname(root)).toBe(resolve(tmpdir()))
  expect(root.split(/[\\/]/).at(-1)).toMatch(/^cogent-preparation-http-/)
  expect(sourceRoot.split(/[\\/]/).at(-1)).toMatch(/^cogent-preparation-source-/)
  rmSync(root, { recursive: true, force: true }); rmSync(sourceRoot, { recursive: true, force: true })
})

function blockNext(phase: 'input' | 'beforeStart' | 'build' | 'compactAbort') {
  const entered = deferred()
  const resume = deferred()
  releases.push(resume.release)
  hooks[phase] = async () => {
    hooks[phase] = () => Promise.resolve(undefined)
    entered.release()
    await resume.promise
    return undefined
  }
  return { entered: entered.promise, release: resume.release }
}

async function waitTerminals(count: number) {
  await vi.waitFor(() => expect(terminals).toHaveLength(count), { timeout: 10_000, interval: 10 })
}

function submit(text = '准备期停止的问题') {
  manager.submit(sessionId, text, MODEL, 'off', PROVIDER)
}

describe('真实 pi 准备期取消与终态内容', () => {
  it('装配等待期间原模型被删除时明确失败，不用默认模型创建实例', async () => {
    const gate = blockNext('build')
    submit('装配期间模型失效')
    await gate.entered
    manager.syncCustomProviders([], [])
    gate.release()
    await waitTerminals(1)
    const terminal = terminals[0]
    if (terminal.method !== 'run.failed') throw new Error('失效模型必须使本轮失败')
    expect(terminal.params.message).toContain(`${PROVIDER}/${MODEL}`)
    expect(hooks.sessions).toHaveLength(0)
    expect(requests).toHaveLength(0)
  })

  it('L1 context_edit缩减实际onPayload与HTTP旧工具结果，保留原JSONL、最近五轮和请求配对', async () => {
    submit('装配压力回归'); await waitTerminals(1)
    const pi = hooks.sessions[0], contextWindow = pi.model!.contextWindow
    const old = 'L1-HEAD-MARK ' + 'x'.repeat(12_000) + ' L1-MIDDLE-MARK ' + 'y'.repeat(12_000) + ' L1-TAIL-MARK'
    const seedAssistant = (id: string) => {
      const assistant = pi.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'assistant')!
      if (assistant.type !== 'message' || assistant.message.role !== 'assistant') throw new Error('缺少真实助手夹具')
      return pi.sessionManager.appendMessage({ ...assistant.message, content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'fixture.txt' } }] })
    }
    let targetId = ''
    for (let round = 0; round < 6; round++) {
      seedAssistant(`l1-call-${round}`)
      const id = pi.sessionManager.appendMessage({ role: 'toolResult', toolCallId: `l1-call-${round}`, toolName: 'read', isError: false,
        content: [{ type: 'text', text: round === 0 ? old : `L1-RECENT-${round}` }], timestamp: Date.now() })
      if (round === 0) targetId = id
    }
    pi.refreshContext()
    const payloads: string[] = []
    hooks.payload = payload => { payloads.push(JSON.stringify(payload)); return Promise.resolve(undefined) }
    submit('低水位仍保留全部原文'); await waitTerminals(2)
    expect(payloads.at(-1)).toContain('L1-MIDDLE-MARK')
    expect(pi.sessionManager.getBranch().filter(entry => entry.type === 'context_edit')).toHaveLength(0)
    const threshold = pi.settingsManager.getCompactionSettings(pi.model).reserveTokens
    const pressured = contextWindow - threshold - 1_000
    pi.sessionManager.appendMessage({ role: 'user', content: 'L1-PRESSURE ' + 'p'.repeat(pressured * 4), timestamp: Date.now() })
    pi.refreshContext()
    submit('触发裁剪，发送下一请求'); await waitTerminals(3)
    const edits = pi.sessionManager.getBranch().filter(entry => entry.type === 'context_edit')
    expect(edits.some(entry => entry.targetId === targetId)).toBe(true)
    expect(pi.sessionManager.getBranch().some(entry => entry.type === 'compaction')).toBe(false)
    for (const payload of [payloads.at(-1)!, requests.at(-1)!]) {
      expect(payload).toContain('L1-HEAD-MARK'); expect(payload).toContain('L1-TAIL-MARK')
      expect(payload).toContain('已裁剪'); expect(payload).not.toContain('L1-MIDDLE-MARK')
      for (let round = 1; round < 6; round++) expect(payload).toContain(`L1-RECENT-${round}`)
    }
    const original = pi.sessionManager.getBranch().find(entry => entry.id === targetId)!
    expect(JSON.stringify(original)).toContain('L1-MIDDLE-MARK')
    const wire = JSON.parse(requests.at(-1)!) as { messages: Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }> }
    const calls = new Set(wire.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []))
    for (const message of wire.messages.filter(message => message.role === 'tool')) expect(calls.has(message.tool_call_id!)).toBe(true)
  })
  it('纯文本与真实 user entry 保存文件来源，历史回读保留相同回合和 cwd', async () => {
    manager.submit(sessionId, '纯文本来源', MODEL, 'off', PROVIDER, [], 'file-turn')
    await waitTerminals(1)
    const messages = manager.messages(sessionId)
    const user = messages.find((message) => message.role === 'user')!
    const assistant = messages.find((message) => message.role === 'assistant')!
    expect(user.turnId).toBe('file-turn'); expect(assistant.turnId).toBe('file-turn')
    expect(user.fileContext?.cwd).toBe(root)
    expect(user.fileContext?.platform).toBe(process.platform)
    expect(user.fileContext?.roots).toEqual([root])
    const entry = hooks.sessions[0].sessionManager.getBranch().find((entry) => entry.type === 'message' && entry.message.role === 'user')!
    expect(user.fileContext?.userEntryId).toBe(entry.id)
    expect(readPiTranscript(root, root, sessionId)?.find((message) => message.role === 'user')?.fileContext).toEqual(user.fileContext)
    expect(manager.fileContext(sessionId, 'file-turn').saved).toBe(true)
    expect(() => manager.fileContext(sessionId, 'made-up')).toThrow('回合不存在')
  })
  it('历史超额只临时省图，异步扩展最终加图超额才拒发HTTP，观测记录有效载荷', async () => {
    manager.syncCustomProviders([{ id: PROVIDER, name: '请求额度', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, models: [],
      modelDefs: [{ id: MODEL, input: ['text','image'], contextWindow: 128000, maxTokens: 4096 }] }], [])
    hooks.beforeStart = () => {
      hooks.sessions.at(-1)!.model!.inputLimits = { images: { maxPerRequest: 1 } }
      return Promise.resolve()
    }
    hooks.payload = async (payload) => { await Promise.resolve(); return { ...payload as Record<string,unknown>, user: 'async-original-payload' } }
    const original = join(sourceRoot, 'budget.png')
    copyFileSync(imageFixture, original)
    const ref = await manager.attachments.importPath(original)
    manager.submit(sessionId,'第一次',MODEL,'off',PROVIDER,[ref.id]); await waitTerminals(1)
    expect(terminals[0]).toMatchObject({ method: 'run.completed' }); expect(requests).toHaveLength(1)
    expect(requests[0]).toContain('async-original-payload')
    const recorded = new InspectStore(root).load(sessionId).find((entry) => entry.e.kind === 'api.request')!
    expect(recorded.d?.blocks[0].content).toContain('async-original-payload')
    manager.submit(sessionId,'第二次',MODEL,'off',PROVIDER,[ref.id]); await waitTerminals(2)
    expect(terminals[1].method).toBe('run.completed')
    expect(requests).toHaveLength(2)
    const pi = hooks.sessions[0], branch = pi.sessionManager.getBranch()
    const originalImages = branch.flatMap(entry => entry.type === 'message' && entry.message.role === 'user'
      && Array.isArray(entry.message.content) ? entry.message.content.filter(block => block.type === 'image') : [])
    expect(originalImages).toHaveLength(2)
    expect(branch.filter(entry => entry.type === 'context_edit')).toEqual([])
    expect(branch.some(entry => entry.type === 'custom' && entry.customType === 'cogent.media-projection.v1')).toBe(true)
    expect((requests[1].match(/data:image\/png;base64,/g) ?? [])).toHaveLength(1)
    hooks.payload = async payload => {
      await Promise.resolve()
      const body = payload as { messages: unknown[] }
      return { ...body, messages: [...body.messages, { role: 'user', content: [{ type: 'image_url',
        image_url: { url: `data:image/png;base64,${readFileSync(imageFixture).toString('base64')}` } }] }] }
    }
    manager.submit(sessionId,'扩展末段新增一张图',MODEL,'off',PROVIDER); await waitTerminals(3)
    expect(terminals[2].method).toBe('run.failed')
    if (terminals[2].method !== 'run.failed') throw new Error('最终载荷应拒绝超额请求')
    expect(terminals[2].params.message).toContain('含历史共 2')
    expect(requests).toHaveLength(2)
    hooks.payload = () => Promise.resolve(undefined)
    const fresh = manager.create({ cwd: root }).id
    manager.submit(fresh,'新聊天',MODEL,'off',PROVIDER,[ref.id]); await waitTerminals(4)
    expect(terminals[3]).toMatchObject({ method: 'run.completed' }); expect(requests).toHaveLength(3)
  })
  it('附件按实际用户条目 id 绑定，历史恢复原始正文且保留原件', async () => {
    const original = join(sourceRoot, '原件.txt'); writeFileSync(original, '附件正文')
    const ref = await manager.attachments.importPath(original)
    rmSync(original)
    manager.submit(sessionId, '请看附件', MODEL, 'off', PROVIDER, [ref.id], 'input-test')
    await waitTerminals(1)
    expect(terminals[0].method).toBe('run.completed')
    expect(requests[0]).toContain('read_attachment')
    const messages = manager.messages(sessionId).filter((message) => message.role === 'user')
    expect(messages).toHaveLength(1); expect(messages[0]).toMatchObject({ content: '请看附件', attachments: [ref] })
    const branch = hooks.sessions[0].sessionManager.getBranch()
    const userEntry = branch.find((entry) => entry.type === 'message' && entry.message.role === 'user')!
    const metadata = branch.find((entry) => entry.type === 'custom' && entry.customType === 'cogent.attachment-input.v1')!
    expect(metadata.type === 'custom' && metadata.data).toMatchObject({ userEntryId: userEntry.id, inputId: 'input-test' })
    expect(readPiTranscript(root, root, sessionId)?.find((message) => message.role === 'user')).toHaveProperty('attachmentInput.attachments', [ref])
    hooks.sessions[0].sessionManager.appendCompaction('附件相关摘要', userEntry.id, 100)
    expect(manager.messages(sessionId).find((message) => message.role === 'user')?.attachments).toEqual([ref])
  })
  it('带附件在 input 前停止，原始正文和附件各保存一份', async () => {
    const ref = await manager.attachments.finish(manager.attachments.begin('空.txt', 0, ''))
    const gate = blockNext('input')
    manager.submit(sessionId, '', MODEL, 'off', PROVIDER, [ref.id], 'pure-file-stop')
    await gate.entered; manager.abort(sessionId); gate.release(); await waitTerminals(1)
    expect(requests).toHaveLength(0)
    expect(manager.messages(sessionId).filter((message) => message.role === 'user')).toMatchObject([{ content: '', attachments: [ref] }])
  })
  it('图片能力来自模型声明，原生图片真实进入 pi 请求', async () => {
    manager.syncCustomProviders([{ id: PROVIDER, name: '图片测试', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      models: [], modelDefs: [{ id: MODEL, reasoning: false, input: ['text', 'image'], contextWindow: 128_000, maxTokens: 4096 }] }], [])
    const original = join(sourceRoot, '一像素.png')
    copyFileSync(imageFixture, original)
    const ref = await manager.attachments.importPath(original)
    manager.submit(sessionId, '', MODEL, 'off', PROVIDER, [ref.id])
    await waitTerminals(1)
    expect(terminals[0]).toMatchObject({ method: 'run.completed' })
    expect(requests[0]).toContain('image_url')
    expect(manager.listModels().models.find((model) => model.provider === PROVIDER && model.id === MODEL)?.input).toEqual(['text', 'image'])
    expect(manager.messages(sessionId).find((message) => message.role === 'user')).toMatchObject({ content: '', attachments: [ref] })
  })
  it('同一模型同一聊天的图片能力热更新，关闭后实际请求不再含图片，控制台同步保留原生请求', async () => {
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
    const configure = (input: Array<'text' | 'image'>) => manager.syncCustomProviders([{ id: PROVIDER, name: '能力热更新', baseUrl: endpoint,
      models: [], modelDefs: [{ id: MODEL, reasoning: false, input, contextWindow: 128_000, maxTokens: 4096 }] }], [])
    configure(['text', 'image'])
    const original = join(sourceRoot, '图片.png')
    copyFileSync(imageFixture, original)
    const ref = await manager.attachments.importPath(original)
    manager.submit(sessionId, '开启图片', MODEL, 'off', PROVIDER, [ref.id]); await waitTerminals(1)
    expect(requests[0]).toContain('image_url')
    const changes = hooks.sessions[0].sessionManager.getBranch().filter((entry) => entry.type === 'model_change').length
    configure(['text'])
    manager.submit(sessionId, '关闭图片后再发', MODEL, 'off', PROVIDER, [ref.id]); await waitTerminals(2)
    expect(terminals[1]).toMatchObject({ method: 'run.completed' })
    expect(requests[1]).not.toContain('image_url')
    expect(hooks.sessions[0].model?.input).toEqual(['text'])
    expect(hooks.sessions[0].sessionManager.getBranch().filter((entry) => entry.type === 'model_change')).toHaveLength(changes)
    configure(['text', 'image'])
    manager.submit(sessionId, '再次开启', MODEL, 'off', PROVIDER, [ref.id]); await waitTerminals(3)
    expect(requests[2]).toContain('image_url')
    const records = new InspectStore(root).load(sessionId).filter((record) => record.e.kind === 'api.request')
    expect(records).toHaveLength(3)
    expect(records[0].d?.blocks[0].content).toContain('image_url')
    expect(records[1].d?.blocks[0].content).not.toContain('image_url')
  })
  it.each(['input', 'beforeStart'] as const)('%s 等待中停止，恢复后零HTTP且user恰一份', async (phase) => {
    const gate = blockNext(phase)
    submit()
    await gate.entered
    expect(requests).toHaveLength(0)
    expect(manager.abort(sessionId)).toBe(true)
    gate.release()
    await waitTerminals(1)
    expect(terminals[0]).toMatchObject({ method: 'run.failed', params: { reason: 'aborted' } })
    expect(requests).toHaveLength(0)
    expect(manager.messages(sessionId).filter((message) => message.role === 'user').map((message) => message.content))
      .toEqual(['准备期停止的问题'])
    expect(readPiTranscript(root, root, sessionId)?.filter((message) => message.role === 'user')).toHaveLength(1)
    const saved = manager.messages(sessionId).find((message) => message.role === 'user')!
    expect(saved.fileContext?.cwd).toBe(root)
    expect(saved.turnId).toBeTypeOf('string')
    submit('停止后的下一问')
    await waitTerminals(2)
    expect(requests).toHaveLength(1)
    expect(terminals[1].method).toBe('run.completed')
  })

  it('pi尚未装配时停止，装配返回后只持久化user，不调用模型', async () => {
    const gate = blockNext('build')
    submit()
    await gate.entered
    expect(manager.abort(sessionId)).toBe(true)
    expect(() => submit('不能抢入')).toThrow('会话正在回复、压缩或回退中')
    gate.release()
    await waitTerminals(1)
    expect(terminals[0]).toMatchObject({ method: 'run.failed', params: { reason: 'aborted' } })
    expect(requests).toHaveLength(0)
    expect(readPiTranscript(root, root, sessionId)?.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(manager.messages(sessionId).filter((message) => message.role === 'user').map((message) => message.content))
      .toEqual(['准备期停止的问题'])
  })

  it('input被handled时不会永久占用运行位，也不捏造模型回答', async () => {
    hooks.input = () => Promise.resolve({ action: 'handled' })
    submit()
    await waitTerminals(1)
    expect(requests).toHaveLength(0)
    expect(terminals[0].method).toBe('run.completed')
    expect(manager.abort(sessionId)).toBe(false)
    expect(manager.messages(sessionId).filter((message) => message.role === 'assistant')).toEqual([])
  })

  it('手动续写在pi preflight早停，已有截断前缀和usage不丢', async () => {
    answer = { text: '原始前缀', finish: 'length' }
    submit('需要续写的问题')
    await waitTerminals(1)
    expect(terminals[0]).toMatchObject({ method: 'run.completed', params: { stopReason: 'length' } })
    const prefix = terminals[0].params.messages!.map((message) => message.content).join('')
    expect(prefix).toBe('原始前缀'.repeat(4))
    const oldRequestCount = requests.length
    const gate = blockNext('input')
    const continuing = manager.continueSession(sessionId)
    await gate.entered
    expect(manager.abort(sessionId)).toBe(true)
    gate.release()
    await continuing
    await waitTerminals(2)
    expect(requests).toHaveLength(oldRequestCount)
    expect(terminals[1]).toMatchObject({ method: 'run.failed', params: { reason: 'aborted' } })
    expect(terminals[1].params.messages!.map((message) => message.content).join('')).toBe(prefix)
  })

  it('正常手动续写的终态快照包含原前缀和新增尾部，usage只算各自一次', async () => {
    answer = { text: '前缀', finish: 'length' }
    submit('需要续写的问题')
    await waitTerminals(1)
    expect(terminals[0]).toMatchObject({ method: 'run.completed', params: { stopReason: 'length' } })
    const prefix = terminals[0].params.messages!.map((message) => message.content).join('')
    const priorOutput = terminals[0].params.messages!.reduce((sum, message) => sum + message.usage!.output, 0)
    expect(hooks.sessions[0].agent.state.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'length' })
    answer = { text: '新增尾部', finish: 'stop' }
    await manager.continueSession(sessionId)
    await waitTerminals(2)
    expect(terminals[1].method).toBe('run.completed')
    expect(terminals[1].params.messages!.map((message) => message.content).join('')).toBe(`${prefix}新增尾部`)
    expect(terminals[1].params.messages!.reduce((sum, message) => sum + message.usage!.output, 0)).toBe(priorOutput + 2)
  })

  it('手动压缩装配期间停止，不启动摘要HTTP且预约释放', async () => {
    manager.setSelection(sessionId, { model: { provider: PROVIDER, id: MODEL }, thinkingLevel: 'off' })
    const gate = blockNext('build')
    const compacting = manager.compactSession(sessionId)
    const rejected = expect(compacting).rejects.toThrow('压缩已中止')
    await gate.entered
    expect(manager.abort(sessionId)).toBe(true)
    gate.release()
    await rejected
    expect(requests).toHaveLength(0)
    expect(terminals).toEqual([])
    expect(manager.abort(sessionId)).toBe(false)
    submit('取消压缩后提问')
    await waitTerminals(1)
    expect(terminals[0].method).toBe('run.completed')
  })

  it('手动压缩内部await-abort窗口停止，由compaction_start交接且零新增HTTP', async () => {
    submit('第一轮足够压缩的上下文')
    await waitTerminals(1)
    submit('第二轮足够压缩的上下文')
    await waitTerminals(2)
    const pi = hooks.sessions[0]
    pi.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1, reserveTokens: 128 } })
    const transcript = manager.messages(sessionId)
    const priorRequests = requests.length
    let sawCompaction = false
    let aborted = false
    pi.subscribe((event) => {
      if (event.type === 'compaction_start') sawCompaction = true
      if (event.type === 'compaction_end') aborted = event.aborted
    })
    const gate = blockNext('compactAbort')
    const compacting = manager.compactSession(sessionId)
    const rejected = expect(compacting).rejects.toThrow('Compaction cancelled')
    await gate.entered
    expect(manager.abort(sessionId)).toBe(true)
    gate.release()
    await rejected
    expect(sawCompaction).toBe(true)
    expect(aborted).toBe(true)
    expect(requests).toHaveLength(priorRequests)
    expect(terminals).toHaveLength(2)
    expect(manager.messages(sessionId)).toEqual(transcript)
    expect(manager.abort(sessionId)).toBe(false)
  })

  it.each([false, true])('input准备期间删除（已有转录=%s），旧preflight不发HTTP或复活文件', async (withHistory) => {
    if (withHistory) {
      submit('之前已保存的一轮')
      await waitTerminals(1)
      await Promise.allSettled(hooks.prompts)
    }
    const priorRequests = requests.length
    const priorTerminals = terminals.length
    const gate = blockNext('input')
    submit('删除前尚未提交给模型的问题')
    await gate.entered
    const piFile = hooks.sessions[0].sessionManager.getSessionFile()!
    expect(existsSync(piFile)).toBe(withHistory)
    expect(manager.delete(sessionId)).toBe(true)
    gate.release()
    await Promise.allSettled(hooks.prompts)
    expect(requests).toHaveLength(priorRequests)
    expect(terminals).toHaveLength(priorTerminals)
    expect(manager.abort(sessionId)).toBe(false)
    expect(existsSync(piFile)).toBe(false)
  })
})
