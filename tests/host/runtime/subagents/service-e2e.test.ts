/**
 * 子会话座的端到端（docs/计划/子会话座实现.md §6 步 4）：真实 SessionManager + 产品工厂 + loopback SSE，
 * 只在模型端点造假。父模型调 subagent → 子会话跑一轮 → 结算经队列回到父会话：
 * - 后台形态在父回合结束后起一个带 origin 的合成回合（隐藏用户消息，历史投影仍能还原来源与用量）；
 * - 前台形态把报告作为工具结果交回，用量归到工具调用所在的父回合，不起合成回合。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ProtocolEvents } from '../../../../src/protocol'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { PI_AGENT_DIR_NAME, findPiTranscriptFile, piSubagentsDir, readPiTranscript } from '../../../../src/host/kernel/transcript'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { McpRuntimeManager } from '../../../../src/host/runtime/mcp/runtime'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { SubagentPersistence, type StoredSubagent } from '../../../../src/host/runtime/subagents/persistence'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'
import { SkillStore } from '../../../../src/host/runtime/skills/store'
import { FileService } from '../../../../src/host/runtime/files/reader'
import { canonicalFilePath } from '../../../../src/host/runtime/files/authority'

vi.setConfig({ testTimeout: 30_000 })

const PROVIDER = 'custom/subagent-e2e'
const MODEL = 'e2e-model'

interface Step { text?: string; calls?: Array<{ name: string; args: object }>; gate?: Promise<void> }

let root: string
let ws: string
let hostRoot: string
let server: Server
let runtime: ModelRuntime
let mcpRuntime: McpRuntimeManager
let registry: AgentRegistry
let manager: SessionManager
/** 父会话与子会话的应答脚本分开排：同一台假模型两端都在用，按请求体区分是谁的 */
let parentScript: Step[]
let childScript: Step[]
let requests: Array<{ model: string; reasoning_effort?: string; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> }>
let events: Array<{ method: string; params: unknown }>
let callSeq: number
let release: () => void
let gate: Promise<void>
let sessionId: string
let baseUrl: string
let storage: JsonStorageDriver
/** 同一批协作者跨「重启」复用：换的只有 SessionManager（内存态清零），数据根不变 */
let collaborators: {
  credentials: CredentialRegistry; project: ProjectRegistry; approvals: ApprovalRegistry
  skills: SkillStore; inspect: InspectStore; mcpConfig: McpConfigStore
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cogent-subagent-e2e-'))
  ws = join(root, 'ws')
  hostRoot = join(root, 'home')
  mkdirSync(ws)
  mkdirSync(hostRoot)
  parentScript = []
  childScript = []
  requests = []
  events = []
  callSeq = 0
  let open!: () => void
  gate = new Promise<void>((done) => { open = done })
  release = open
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (part: Buffer) => { body += part.toString() })
    const respond = async (step: Step | undefined): Promise<void> => {
      requests.push(JSON.parse(body) as { model: string; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> })
      try {
        if (step?.gate !== undefined) await step.gate
        if (step === undefined || response.destroyed) { response.end(); return }
        const frame = (delta: object, finish: string | null) => ({
          id: 'subagent-e2e', object: 'chat.completion.chunk', created: 0, model: MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }]
        })
        const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (step.calls !== undefined) {
          const tool_calls = step.calls.map((call, index) => ({
            index, id: `call-${callSeq++}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) }
          }))
          response.write(`data: ${JSON.stringify(frame({ role: 'assistant', tool_calls }, null))}\n\n`)
          response.write(`data: ${JSON.stringify({ ...frame({}, 'tool_calls'), usage })}\n\n`)
        } else {
          response.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: step.text ?? '' }, null))}\n\n`)
          response.write(`data: ${JSON.stringify({ ...frame({}, 'stop'), usage })}\n\n`)
        }
        response.end('data: [DONE]\n\n')
      } catch { /* 客户端已断开 */ }
    }
    // 会话标题一类的辅助请求不带工具、也不吃聊天脚本：直接回一句正文。
    // 聊天请求（父/子）都带 tools：按子会话系统提示里的「你由智能体 main 委派」分流两端的脚本
    //（冷恢复的子会话首条是用户直发的消息，不带智能体标记，不能按消息前缀判）
    request.on('end', () => {
      const chat = body.includes('"tools"')
      void respond(chat ? (body.includes('你由智能体 main 委派') ? childScript : parentScript).shift() : { text: '会话标题' })
    })
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  runtime = await ModelRuntime.create({
    modelsPath: null, modelsStorePath: join(root, 'models-cache.json'), refreshOnCreate: false,
    credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]), modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined) }
  })
  await runtime.setRuntimeApiKey(PROVIDER, 'test-key')
  storage = new JsonStorageDriver(hostRoot)
  const mcpConfig = new McpConfigStore(hostRoot)
  mcpRuntime = new McpRuntimeManager({ config: mcpConfig, hostRoot })
  registry = new AgentRegistry(hostRoot)
  collaborators = {
    credentials: new CredentialRegistry(), project: new ProjectRegistry(storage), approvals: new ApprovalRegistry(hostRoot),
    skills: new SkillStore(hostRoot, join(hostRoot, 'agents')), inspect: new InspectStore(hostRoot), mcpConfig
  }
  manager = mount()
  sessionId = manager.create({ cwd: ws }).id
})

afterEach(async () => {
  release()
  manager.disposeAll()
  await mcpRuntime.disposeAll()
  server.closeAllConnections()
  await new Promise<void>((done) => { server.close(() => done()) })
  expect(dirname(root)).toBe(resolve(tmpdir()))
  expect(root.split(/[\\/]/).at(-1)).toMatch(/^cogent-subagent-e2e-/)
  rmSync(root, { recursive: true, force: true })
})

const terminals = () => events.filter((event) => event.method === 'run.completed' || event.method === 'run.failed')
const syntheticStarts = () => events.filter((event) => {
  const params = event.params as ProtocolEvents['run.started']
  return event.method === 'run.started' && params.origin !== undefined
})
/** 等到断言成立。全套并行时机器吃紧，默认 1 秒不够：一次用例要走完父回合、子会话、结算与合成回合多次模型往返 */
const until = (assert: () => void): Promise<void> => vi.waitFor(assert, { timeout: 15_000 })

function mount(): SessionManager {
  const next = new SessionManager(
    collaborators.credentials, storage,
    (method, params) => { events.push({ method, params }) },
    collaborators.project, collaborators.approvals, collaborators.mcpConfig,
    collaborators.skills, collaborators.inspect, runtime, hostRoot,
    mcpRuntime, undefined, undefined,
    registry
  )
  // 自定义 provider 是内存态：每个 SessionManager 装配时同步一次（真 Host 启动时从业务配置装载）
  next.syncCustomProviders([{
    id: PROVIDER, name: '子会话端到端', baseUrl, models: [],
    modelDefs: [
      { id: MODEL, reasoning: false, input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 },
      { id: 'child-reasoner', reasoning: true, thinkingLevels: ['low', 'high'], input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 }
    ]
  }], [])
  return next
}

/**
 * 模拟 Host 重启：同一个数据根上换一个 SessionManager（内存态清零），随后做一次启动对账（同 host-main）。
 * prepare 在「旧 Host 已停、新 Host 未起」之间执行：用来落盘上次异常退出留下的状态
 */
function remount(prepare?: () => void): void {
  manager.disposeAll()
  prepare?.()
  manager = mount()
  manager.reconcileSubagents()
}

it('后台：父回合先结束，子会话结算后起一个带 origin 的合成回合；历史投影还原来源与子会话用量', async () => {
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '查一处实现', prompt: '查一下 read 工具在哪实现', name: 'worker' } }] },
    { text: '已经让 worker 去找了，等它回来。' },
    { text: 'worker 回报：read 工具在 src/host/... 里实现。' }
  )
  // 子会话的应答卡在闸门后：父回合先结束，结算才发生（走合成回合）
  childScript.push({ text: 'read 工具在 src/host/... 里实现。', gate })
  manager.submit(sessionId, '帮我查 read 工具的实现', MODEL, undefined, PROVIDER)
  // 父回合收尾（第二次请求拿到最终回复）后，才放行子会话的应答
  await until(() => expect(terminals().length).toBe(1))
  expect((terminals()[0].params as { reason?: string }).reason).toBeUndefined()
  expect(syntheticStarts()).toHaveLength(0)
  release()
  // 结算投到空闲的父会话 → 合成回合
  await until(() => expect(syntheticStarts()).toHaveLength(1))
  expect((syntheticStarts()[0].params as ProtocolEvents['run.started']).origin).toEqual({
    kind: 'subagent',
    names: ['worker'],
    status: 'completed',
    summary: 'read 工具在 src/host/... 里实现。'
  })
  await until(() => expect(terminals().length).toBe(2))

  const states = manager.subagentStates(sessionId)
  expect(states).toHaveLength(1)
  expect(states[0]).toMatchObject({ name: 'worker', status: 'completed', activations: 1, depth: 1, background: true })

  // 子会话转录可从过程页回看
  const messages = manager.subagentMessages(sessionId, states[0].id)
  expect(messages.some((message) => message.role === 'assistant' && message.content.includes('read 工具在'))).toBe(true)

  // 父会话历史：宿主消息不成泡；合成回合的助手消息带来源与子会话用量
  const history = manager.messages(sessionId)
  expect(history.every((message) => !(message.role === 'user' && message.content.startsWith('[cogent:subagent]')))).toBe(true)
  const synthetic = history.findLast((message) => message.role === 'assistant')
  expect(synthetic?.origin).toEqual({
    kind: 'subagent',
    names: ['worker'],
    status: 'completed',
    summary: 'read 工具在 src/host/... 里实现。'
  })
  expect(synthetic?.content).toContain('worker 回报')
  expect(synthetic?.usage?.subagents).toMatchObject({ calls: 1 })
  // 第一条真实的 subagent 调用在历史里绑到了子会话
  const parentTurn = history.find((message) => message.role === 'assistant' && (message.toolCalls ?? []).some((tool) => tool.name === 'subagent'))
  const call = parentTurn?.toolCalls?.find((tool) => tool.name === 'subagent')
  expect(call?.subagent).toMatchObject({ childSessionId: states[0].id, name: 'worker', type: 'general' })
})
it('父会话已装配时改选择，后台结算新起的合成回合使用新模型及力度', async () => {
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '后台查询', prompt: '查询实现', name: 'worker' } }] },
    { text: '等待后台查询。' },
    { text: '按新模型汇总报告。' }
  )
  childScript.push({ text: '查询完成。', gate })
  manager.submit(sessionId, '开始', MODEL, 'off', PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  manager.setSelection(sessionId, { model: { provider: PROVIDER, id: 'child-reasoner' }, thinkingLevel: 'high' })
  release()
  await until(() => expect(terminals()).toHaveLength(2))
  expect(requests.at(-1)).toMatchObject({ model: 'child-reasoner', reasoning_effort: 'high' })
  expect(manager.selectionSnapshot(sessionId).summary.selection).toEqual({ model: { provider: PROVIDER, id: 'child-reasoner' }, thinkingLevel: 'high' })
})

it('前台：报告作为工具结果交回父回合，不起合成回合；用量归到工具调用所在的父回合', async () => {

  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '查一处实现', prompt: '查一下 read 工具在哪实现', name: 'worker', background: false } }] },
    { text: 'worker 说 read 工具在 src/host/... 里实现。' }
  )
  childScript.push({ text: 'read 工具在 src/host/... 里实现。' })
  manager.submit(sessionId, '帮我查 read 工具的实现', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals().length).toBe(1))
  expect(syntheticStarts()).toHaveLength(0)
  const history = manager.messages(sessionId)
  const final = history.findLast((message) => message.role === 'assistant')
  expect(final?.content).toContain('worker 说')
  // 用量挂在**工具调用所在的那条消息**上（前台报告随工具结果回来，不抬到后续文本段）
  const callMessage = history.find((message) => message.role === 'assistant' && (message.toolCalls ?? []).some((tool) => tool.name === 'subagent'))
  expect(callMessage?.usage?.subagents).toMatchObject({ calls: 1 })
  const call = callMessage?.toolCalls?.find((tool) => tool.name === 'subagent')
  expect(call?.subagent).toMatchObject({ name: 'worker', type: 'general' })
  // 前台不产生结算通知，也不该把报告当宿主消息写进父转录
  const runstarts = events.filter((event) => event.method === 'run.started')
  expect(runstarts).toHaveLength(1)
  expect(history.every((message) => !(message.role === 'user' && message.content.startsWith('[cogent:subagent]')))).toBe(true)
})

/** 某个子会话的过程直播信封（按到达序） */
const streamOf = (childId: string): ProtocolEvents['subagents.stream'][] =>
  events.filter((event) => event.method === 'subagents.stream')
    .map((event) => event.params as ProtocolEvents['subagents.stream'])
    .filter((item) => item.subagentId === childId)

it('过程直播经会话管理器逐事件出门：历史快照 → 输入气泡 → 工具起止 → 逐字正文 → 终态的权威转录与回查一致', async () => {
  writeFileSync(join(ws, 'note.txt'), 'hello', 'utf8')
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '查一处实现', prompt: '查一下 read 工具在哪实现', name: 'worker', background: false } }] },
    { text: 'worker 说 read 工具在 src/host/... 里实现。' }
  )
  childScript.push({ calls: [{ name: 'read', args: { path: join(ws, 'note.txt') } }] }, { text: 'read 工具在 src/host/... 里实现。' })
  manager.submit(sessionId, '帮我查 read 工具的实现', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  const childId = manager.subagentStates(sessionId)[0].id
  const stream = streamOf(childId)
  // 信封的归属是父会话 + 子会话；父会话自己的事件不混进来
  expect(stream.every((item) => item.sessionId === sessionId)).toBe(true)

  const started = stream[0].event
  if (started.method !== 'run.started') throw new Error(`直播的第一条应当是 run.started，实际是 ${started.method}`)
  // 首次激活没有历史：快照为空；此后每个带运行身份的事件都是同一个 runId
  const runId = started.params.runId
  expect(started.params).toEqual({ runId, messages: [] })
  const scoped = stream.flatMap((item) => {
    const params = item.event.params
    if ('runId' in params && params.runId !== undefined) return [params.runId]
    return 'messageId' in params ? [params.messageId] : []
  })
  expect(scoped.length).toBeGreaterThan(1)
  expect(scoped.every((id) => id === runId || id.startsWith(`${runId}:`))).toBe(true)

  const methods = stream.map((item) => item.event.method)
  expect(methods.indexOf('input.delivered')).toBe(1)
  expect(methods.indexOf('tool.started')).toBeLessThan(methods.indexOf('tool.completed'))
  expect(methods.indexOf('tool.completed')).toBeLessThan(methods.indexOf('message.delta'))
  expect(methods.at(-1)).toBe('run.completed')
  expect(stream[1].event).toMatchObject({ method: 'input.delivered', params: { messageId: `${runId}:1`, text: expect.stringContaining('查一下 read 工具在哪实现') as string } })
  expect(stream.find((item) => item.event.method === 'tool.started')?.event).toMatchObject({ params: { name: 'read', kind: 'read' } })
  expect(stream.find((item) => item.event.method === 'tool.completed')?.event).toMatchObject({ params: { isError: false } })
  // 正文逐字：增量拼起来就是最终回答
  const deltas = stream.flatMap((item) => (item.event.method === 'message.delta' ? [item.event.params.delta] : []))
  expect(deltas.join('')).toBe('read 工具在 src/host/... 里实现。')
  // 终态带权威转录，与过程页的回查是同一份
  const final = stream.at(-1)?.event
  if (final?.method !== 'run.completed') throw new Error(`直播的最后一条应当是 run.completed，实际是 ${final?.method}`)
  expect(final.params).toEqual({ runId, messages: manager.subagentMessages(sessionId, childId) })
})

/** 见到上浮的审批就批：子会话的写调用在父会话面板裁决，端到端里没有人点，轮询代点 */
async function approveAll(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const request = events.find((event) => event.method === 'approval.request')
    if (request !== undefined) { manager.respondApproval((request.params as { requestId: string }).requestId, true); return }
    await new Promise((done) => setTimeout(done, 20))
  }
}

it('子会话改了文件：改动清单在改动回合收尾时落定并发布；过程页的文件入口按同一回合取来源，父模型写的任务文本不算用户授权', async () => {
  // 工作区外的文件：任务文本（父模型写的）与用户输入里带同一个链接，授权结果必须不同
  const outside = join(root, 'outside.txt').replace(/\\/g, '/')
  writeFileSync(outside, 'private', 'utf8')
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '写一个文件', prompt: `把 note.txt 写成 hello，再看看 [工作区外的文件](${outside})`, name: 'writer', background: false } }] },
    { text: 'writer 说写完了。' }
  )
  childScript.push({ calls: [{ name: 'write', args: { path: join(ws, 'note.txt'), content: 'hello' } }] }, { text: '写完了。' })
  void approveAll()
  manager.submit(sessionId, `让 writer 写文件，对一下 [工作区外的文件](${outside})`, MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  const childId = manager.subagentStates(sessionId)[0].id
  const started = streamOf(childId)[0].event
  if (started.method !== 'run.started') throw new Error(`直播的第一条应当是 run.started，实际是 ${started.method}`)
  const turnId = started.params.runId
  const same = (a: string, b: string): boolean => canonicalFilePath(a) === canonicalFilePath(b)

  // 改动回合记在父会话名下，id 是受管存储认的安全 id：子会话收尾时清单落定并发布（带冒号的旧 id 在这里被存储拒收）
  expect(turnId).toMatch(/^[a-zA-Z0-9_-]{1,160}$/)
  await until(() => expect(events.filter((event) => event.method === 'changes.updated')).toHaveLength(1))
  expect(events.find((event) => event.method === 'changes.updated')?.params).toMatchObject({
    sessionId, turnId, state: 'ready', totalAdded: 1, totalDeleted: 0, items: [{ path: 'note.txt' }]
  })

  // 过程页的文件入口按改动回合取来源：读的是子转录里那次激活的上下文与工具引用
  const source = manager.fileContext(sessionId, turnId)
  expect(source.saved).toBe(true)
  expect(source.context.roots.some((path) => same(path, ws))).toBe(true)
  expect(source.references?.map(ref => [canonicalFilePath(ref.path), ref.turnId])).toEqual([[canonicalFilePath(join(ws, 'note.txt')), turnId]])
  expect(source.explicitTargets).toEqual([])
  const files = new FileService((owner, turn) => manager.fileContext(owner, turn))
  // 子会话真写过的文件进得了预览；任务文本里那条链接不授予精确来源（工作区外）
  expect(same((await files.resolve(sessionId, join(ws, 'note.txt'), turnId)).path, join(ws, 'note.txt'))).toBe(true)
  await expect(files.resolve(sessionId, outside, turnId)).rejects.toThrow('文件不在已授权工作区、目录或真实消息引用中')

  // 对照：同一条链接出自用户本人的输入（父会话自己的来源）就是精确来源；两份缓存互不顶掉
  expect(same((await files.resolve(sessionId, outside)).path, outside)).toBe(true)
  expect(manager.fileContext(sessionId, turnId).explicitTargets).toEqual([])
  await expect(files.resolve(sessionId, outside, turnId)).rejects.toThrow('文件不在已授权工作区、目录或真实消息引用中')

  // 查无此子会话的改动回合：与查无此回合同一个答复
  expect(() => manager.fileContext(sessionId, 'sub-nobody-1')).toThrow('文件来源尚未保存或该回合不存在')
})

it('设置里的内置模型覆盖进入真实子会话请求，重置后下一回合恢复父模型', async () => {
  registry.setModelOverride({ name: 'general', model: `${PROVIDER}/child-reasoner`, thoughtLevel: 'high' })
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '独立审查', prompt: '审查一个文件', name: 'custom-worker', background: false } }] },
    { text: '已完成自定义模型审查。' }
  )
  childScript.push({ text: '审查结果。' })
  manager.submit(sessionId, '先用独立模型审查', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  const child = requests.find(request => JSON.stringify(request.messages).includes('你由智能体 main 委派'))
  expect(child).toMatchObject({ model: 'child-reasoner', reasoning_effort: 'high' })
  expect(manager.subagentStates(sessionId)[0].status).toBe('completed')
  registry.setModelOverride({ name: 'general' })
  const start = requests.length
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '再次审查', prompt: '审查另一个文件', name: 'default-worker', background: false } }] },
    { text: '已恢复默认。' }
  )
  childScript.push({ text: '新的审查结果。' })
  manager.submit(sessionId, '恢复默认后再审查', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(2))
  const resumed = requests.slice(start).find(request => JSON.stringify(request.messages).includes('你由智能体 main 委派'))
  expect(resumed?.model).toBe(MODEL)
  expect(manager.subagentStates(sessionId).every(state => state.status === 'completed')).toBe(true)
})

/** 首个聊天请求里的用户消息（JSON 串）：断言模型实际看到了什么。自动标题请求不带 tools，排除在外 */
const modelSawUser = (): string | undefined => {
  const chat = requests.find((request) => request.tools !== undefined)
  const user = chat?.messages.find((message) => message.role === 'user')
  return user === undefined ? undefined : JSON.stringify(user.content)
}

/** 手放一枚用户级技能（声明 context: fork，沿用 explore 的工具面） */
function placeForkSkill(): void {
  const dir = join(hostRoot, 'skills', 'review')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: review\ndescription: 分叉审查\ncontext: fork\nagent: explore\n---\n\n审查给定的目标 $ARGUMENTS，只读不改。\n')
}

it('技能 fork：声明 context: fork 的技能在一次性子会话里前台执行，报告作 skill 工具的结果交回并绑到子会话', async () => {
  placeForkSkill()
  parentScript.push(
    { calls: [{ name: 'skill', args: { name: 'review', args: 'src/auth' } }] },
    { text: '审查结论：src/auth 没有问题。' }
  )
  childScript.push({ text: 'src/auth 审查完毕，没有发现问题。' })
  manager.submit(sessionId, '帮我审查 src/auth', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  // 前台：父回合等它结束，不起合成回合
  expect(events.filter((event) => event.method === 'run.started')).toHaveLength(1)
  const states = manager.subagentStates(sessionId)
  expect(states[0]).toMatchObject({ name: 'skill-1', type: 'skill:review', skill: 'review', status: 'completed', background: false, fork: false })

  // 子会话的首个请求：技能正文（$ARGUMENTS 已替换）进 system prompt，参数是任务；工具面取 explore，且没有任何委派工具
  const childRequest = requests.find((request) => JSON.stringify(request.messages).includes('请按技能 review 的说明完成下面的任务'))
  const childText = JSON.stringify(childRequest?.messages)
  expect(childText).toContain('审查给定的目标 src/auth，只读不改。')
  expect(childText).toContain('任务：\\nsrc/auth')
  expect(childRequest?.tools?.map((tool) => tool.function.name)).toEqual(['read', 'grep', 'find', 'ls'])

  const history = manager.messages(sessionId)
  expect(history.findLast((message) => message.role === 'assistant')?.content).toContain('审查结论')
  // skill 调用在历史里绑到了子会话，用量归到这次调用所在的这条消息
  const callMessage = history.find((message) => message.role === 'assistant' && (message.toolCalls ?? []).some((tool) => tool.name === 'skill'))
  expect(callMessage?.toolCalls?.find((tool) => tool.name === 'skill')?.subagent).toMatchObject({ childSessionId: states[0].id, name: 'skill-1', type: 'skill:review' })
  expect(callMessage?.usage?.subagents).toMatchObject({ calls: 1 })
  // 父模型拿到的工具结果是套了框架的报告，且不说可以继续指挥它
  const parentSaw = JSON.stringify(requests.filter((request) => request.tools !== undefined && request !== childRequest).map((request) => request.messages))
  expect(parentSaw).toContain('[子会话回传]')
  expect(parentSaw).toContain('src/auth 审查完毕，没有发现问题。')
  expect(parentSaw).not.toContain('继续指挥')
  // 过程页可回看
  expect(manager.subagentMessages(sessionId, states[0].id).some((message) => message.role === 'assistant' && message.content.includes('审查完毕'))).toBe(true)
  // 结束后不能续聊：父模型再给它发消息被拒，不起第二次激活
  parentScript.push({ calls: [{ name: 'send_message', args: { to: 'skill-1', message: '再来一次' } }] }, { text: '它是一次性的执行，已经结束了。' })
  manager.submit(sessionId, '再让它审查一次', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(2))
  expect(JSON.stringify(requests.filter((request) => request.tools !== undefined).at(-1)?.messages)).toContain('一次性的技能执行')
  expect(manager.subagentStates(sessionId)[0]).toMatchObject({ status: 'completed', activations: 1 })
})

it('技能 fork 遇上委派关闭：技能改在当前会话加载，工具结果里附说明，不起子会话', async () => {
  placeForkSkill()
  registry.updateConfig({ limits: { maxDepth: 0 } })
  parentScript.push(
    { calls: [{ name: 'skill', args: { name: 'review', args: 'src/auth' } }] },
    { text: '已在当前会话里完成审查。' }
  )
  manager.submit(sessionId, '帮我审查 src/auth', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  const parentSaw = JSON.stringify(requests.filter((request) => request.tools !== undefined).map((request) => request.messages))
  // JSON 串里的引号已转义，断言取不带引号的片段
  expect(parentSaw).toContain('<skill_content name=')
  expect(parentSaw).toContain('声明 context: fork（应在独立子会话里执行），但当前子智能体委派不可用（委派已关闭），已改为在当前会话加载')
  expect(manager.subagentStates(sessionId)).toEqual([])
  expect(historySkillCall(sessionId)?.subagent).toBeUndefined()
})

/** 历史里第一条 skill 调用（没有则 undefined） */
const historySkillCall = (id: string) =>
  manager.messages(id).find((message) => message.role === 'assistant' && (message.toolCalls ?? []).some((tool) => tool.name === 'skill'))?.toolCalls?.find((tool) => tool.name === 'skill')

it('合成回合进行中的历史快照带隐藏的边界条目：落在上一回合的回答之后、本回合已落盘的回答之前；回合结束即撤', async () => {
  let open!: () => void
  const settleGate = new Promise<void>((done) => { open = done })
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '查一处实现', prompt: '查一下 read 工具在哪实现', name: 'worker' } }] },
    { text: '已经让 worker 去找了，等它回来。' },
    // 合成回合先调一次 list_agents（落盘一段），再卡在最终应答前
    { calls: [{ name: 'list_agents', args: {} }] },
    { text: 'worker 回报：read 工具在 src/host/... 里实现。', gate: settleGate }
  )
  childScript.push({ text: 'read 工具在 src/host/... 里实现。' })
  manager.submit(sessionId, '帮我查 read 工具的实现', MODEL, undefined, PROVIDER)
  await until(() => expect(syntheticStarts()).toHaveLength(1))
  // 合成回合的第一段（带 list_agents 的工具调用）已落盘，最终应答还卡着
  await until(() => {
    expect(manager.snapshotMessages(sessionId).some((message) => (message.toolCalls ?? []).some((tool) => tool.name === 'list_agents'))).toBe(true)
  })

  const snapshot = manager.snapshotMessages(sessionId)
  const boundary = snapshot.findIndex((message) => message.hidden === true)
  expect(boundary).toBeGreaterThan(0)
  expect(snapshot[boundary]).toMatchObject({ role: 'user', content: '', origin: { kind: 'subagent', names: ['worker'] } })
  const before = snapshot.slice(0, boundary)
  const after = snapshot.slice(boundary + 1)
  // 边界之前：用户提问与上一回合的回答
  expect(before.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['帮我查 read 工具的实现'])
  expect(before.at(-1)?.content).toContain('已经让 worker 去找了')
  // 边界之后只有本回合的实时分段：没有别的用户消息，已落盘的那段不因转录与实时分段各出一次而重复
  expect(after.filter((message) => message.role === 'user')).toEqual([])
  expect(after.filter((message) => (message.toolCalls ?? []).some((tool) => tool.name === 'list_agents'))).toHaveLength(1)
  expect(after.every((message) => message.origin === undefined || message.role === 'assistant')).toBe(true)

  open()
  await until(() => expect(terminals()).toHaveLength(2))
  // 回合结束后快照回到转录投影：边界条目随之撤销
  expect(manager.snapshotMessages(sessionId).some((message) => message.hidden === true)).toBe(false)
  expect(manager.messages(sessionId).at(-1)?.content).toContain('worker 回报')
})

/** 父会话的模型请求（子会话的首条消息带 `[来自智能体 main 的消息]`，按它分流） */
const parentRequests = (): typeof requests =>
  requests.filter((request) => request.tools !== undefined && !JSON.stringify(request.messages).includes('[来自智能体 main 的消息]'))

/** 父转录的条目原文（逐行）：核对面源条目落在哪条用户消息上 */
function transcriptEntries(id: string): Array<Record<string, unknown>> {
  const file = findPiTranscriptFile(ws, hostRoot, id)
  return file === undefined ? [] : readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
}

it('父回合还在跑时结算合流：下一步模型请求前送达、不起合成回合；来源随消息落盘，历史还原本回合的子会话用量', async () => {
  let openParent!: () => void
  let openChild!: () => void
  const parentGate = new Promise<void>((done) => { openParent = done })
  const childGate = new Promise<void>((done) => { openChild = done })
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '查一处实现', prompt: '查一下 read 工具在哪实现', name: 'worker' } }] },
    { calls: [{ name: 'list_agents', args: {} }], gate: parentGate },
    { text: 'worker 回报：read 工具在 src/host/... 里实现。' }
  )
  childScript.push({ text: 'read 工具在 src/host/... 里实现。', gate: childGate })
  manager.submit(sessionId, '帮我查 read 工具的实现', MODEL, undefined, PROVIDER)
  // 父会话的第二步请求已经到了（挂起等闸门），才放行子会话：结算落在这个回合进行中
  await until(() => expect(parentRequests()).toHaveLength(2))
  openChild()
  await until(() => expect(manager.subagentStates(sessionId)[0]?.status).toBe('completed'))
  // 合流落进 pi 的队列是内部异步链、没有可观察事件；放行前留一段静置（真实使用里模型一步远慢于这条链）
  await new Promise((done) => setTimeout(done, 300))
  openParent()
  await until(() => expect(terminals().length).toBe(1))
  expect(syntheticStarts()).toHaveLength(0)
  // 下一步模型请求带着通知：一步合流（steer 模式 all），不另起回合
  expect(parentRequests()).toHaveLength(3)
  expect(JSON.stringify(parentRequests()[2]?.messages)).toContain('后台子智能体 worker 已完成')

  // 直播终态与历史投影是同一份账：用量归到接收结算的这个回合；宿主消息不成泡、用户回合不带来源
  const live = terminals()[0].params as ProtocolEvents['run.completed']
  expect(live.messages?.findLast((message) => message.role === 'assistant')?.usage?.subagents).toMatchObject({ calls: 1 })
  const history = manager.messages(sessionId)
  const final = history.findLast((message) => message.role === 'assistant')
  expect(final?.content).toContain('worker 回报')
  expect(final?.usage?.subagents).toMatchObject({ calls: 1 })
  expect(final?.origin).toBeUndefined()
  expect(history.every((message) => !(message.role === 'user' && message.content.startsWith('[cogent:subagent]')))).toBe(true)
  // 来源条目随合流的那条宿主消息落盘，不带 turn（它没有开启回合）
  const marked = transcriptEntries(sessionId).filter((entry) => entry.customType === 'cogent.subagent-origin.v1')
  expect(marked).toHaveLength(1)
  expect(marked[0]?.data).toMatchObject({ version: 1, names: ['worker'], usage: { calls: 1 } })
  expect(marked[0]?.data).not.toHaveProperty('turn')
})

it('失联说明随重启后的第一次用户回合代送；模型给失联的子会话发消息让它从索引冷恢复，结算在父会话空闲后起合成回合，来源条目落在合成回合自己的那条消息上', async () => {
  // 父会话先有一个普通回合
  parentScript.push({ text: '好的，先聊点别的。' })
  manager.submit(sessionId, '先聊点别的', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  // Host 异常退出留下一条 running：重启对账置 lost，说明等父会话下一次运行时代送
  const stale: StoredSubagent = {
    id: 'stale-1', name: 'old-worker', type: 'general', description: '旧的查找', depth: 1, fork: false, background: true,
    launchedBy: 'main', parentCallId: 'call-old', createdAt: 1, activations: 1, lastSeq: 1, transcriptCwd: ws, status: 'running', startedAt: 2
  }
  remount(() => new SubagentPersistence(piSubagentsDir(join(hostRoot, PI_AGENT_DIR_NAME))).write(sessionId, { version: 1, seq: 1, subagents: [stale] }))
  expect(manager.subagentStates(sessionId)[0]).toMatchObject({ name: 'old-worker', status: 'lost' })

  // 父模型给失联的子会话发消息：目录从盘上加载，它带着新消息开始一轮；子会话的应答卡在闸门后。
  // 父脚本的第三步留给后面的合成回合
  parentScript.push(
    { calls: [{ name: 'send_message', args: { to: 'old-worker', message: '把结论发回来' } }] },
    { text: '已经让 old-worker 把结论发回来。' },
    { text: 'old-worker 把结论发回来了。' }
  )
  childScript.push({ text: '接着上次的说：read 工具在 src/host/... 里实现。', gate })
  manager.submit(sessionId, '让 old-worker 把结论发回来', MODEL, undefined, PROVIDER)
  // 失联说明在这一回合的首次模型请求前代送；结算通知那时还没有
  const notice = (request: { messages: Array<{ role: string; content: unknown }> }): string => JSON.stringify(request.messages)
  await until(() => expect(requests.some((request) => request.tools !== undefined && notice(request).includes('宿主上次没有正常退出'))).toBe(true))
  const first = requests.find((request) => request.tools !== undefined && notice(request).includes('宿主上次没有正常退出'))
  expect(notice(first!)).toContain('old-worker')
  expect(notice(first!)).not.toContain('后台子智能体 old-worker 已完成')
  await until(() => expect(manager.subagentStates(sessionId)[0]).toMatchObject({ status: 'running', activations: 2 }))
  // 冷恢复的子会话沿用父会话的模型（子会话的请求卡在闸门后，但已经发出）
  await until(() => {
    const child = requests.find((request) => JSON.stringify(request.messages).includes('你由智能体 main 委派'))
    expect(child?.model).toBe(MODEL)
  })

  // 父回合先结束，才放行子会话的应答：结算落在父会话空闲时 → 合成回合
  await until(() => expect(terminals()).toHaveLength(2))
  release()
  await until(() => expect(syntheticStarts()).toHaveLength(1))
  expect((syntheticStarts()[0].params as ProtocolEvents['run.started']).origin).toMatchObject({ kind: 'subagent', names: ['old-worker'], status: 'completed' })
  await until(() => expect(terminals()).toHaveLength(3))
  expect((terminals()[2].params as { reason?: string }).reason).toBeUndefined()
  expect(manager.subagentStates(sessionId)[0]).toMatchObject({ name: 'old-worker', status: 'completed', activations: 2 })

  // 合成回合的第一步请求带着结算通知
  expect(requests.some((request) => JSON.stringify(request.messages).includes('后台子智能体 old-worker 已完成'))).toBe(true)
  // 来源条目（turn）落在合成回合自己的那条宿主消息上，不是失联说明（它没有来源）；回合身份绑的也是它
  const entries = transcriptEntries(sessionId)
  const marked = entries.filter((entry) => entry.customType === 'cogent.subagent-origin.v1')
  expect(marked).toHaveLength(1)
  const origin = marked[0]?.data as { turn?: true; names: string[]; userEntryId: string }
  expect(origin).toMatchObject({ turn: true, names: ['old-worker'] })
  const own = entries.find((entry) => entry.id === origin.userEntryId) as { message?: { content?: unknown } } | undefined
  expect(JSON.stringify(own?.message)).toContain('后台子智能体 old-worker 已完成')
  const final = manager.messages(sessionId).findLast((message) => message.role === 'assistant')
  expect(final?.content).toContain('old-worker 把结论发回来了')
  expect(final?.origin).toMatchObject({ kind: 'subagent', names: ['old-worker'], status: 'completed' })
  expect(final?.usage?.subagents).toMatchObject({ calls: 1 })
  expect(final?.fileContext?.userEntryId).toBe(origin.userEntryId)
})

it('键入式点名：受理段解析并归一类型，模型收到改写后的回合指令；历史气泡仍是用户原文', async () => {
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '找实现', prompt: '找出 read 工具的实现位置', subagent_type: 'explore', background: false } }] },
    { text: 'explore 回报：在 src/host/runtime/files 里。' }
  )
  childScript.push({ text: 'read 工具在 src/host/runtime/files 里实现。' })
  // 大小写不敏感：受理段归一成定义名 explore，任务全文原样跟上
  manager.submit(sessionId, '/agent:Explore 找出 read 工具的实现位置', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  const seen = modelSawUser()
  expect(seen).toContain('subagent_type 传 `explore`')
  expect(seen).toContain('任务：\\n找出 read 工具的实现位置')
  expect(seen).not.toContain('/agent:Explore')
  // 模型没有给实例名：按类型分配缺省实例名
  expect(manager.subagentStates(sessionId)[0]).toMatchObject({ name: 'agent-1', type: 'explore', status: 'completed' })
  // 实时与历史两条路径都显示用户原文，不把改写后的指令当成用户发言
  expect(manager.messages(sessionId)[0]).toMatchObject({ role: 'user', content: '/agent:Explore 找出 read 工具的实现位置' })
  // 转录里模型看到的用户条目是改写后的指令；原文挂在它的呈现元数据上（首条是 system 提示词条目）
  const persisted = readPiTranscript(ws, hostRoot, sessionId) ?? []
  const persistedUser = persisted.find((message) => message.role === 'user')
  expect(persistedUser?.agentInput).toMatchObject({ text: '/agent:Explore 找出 read 工具的实现位置', type: 'explore' })
  expect(JSON.stringify(persistedUser?.content)).toContain('subagent_type 传 `explore`')
})

it('只有类型没有任务的 /agent:<类型> 不是点名：原文照常发给模型', async () => {
  parentScript.push({ text: '你想让我做什么？' })
  manager.submit(sessionId, '/agent:explore', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  expect(modelSawUser()).toContain('/agent:explore')
  expect(modelSawUser()).not.toContain('请用子智能体类型')
})

it('点名解析不出（拼写错误、已禁用、委派关闭）在受理段同步拒绝：不起回合、不落用户消息', () => {
  expect(() => manager.submit(sessionId, '/agent:reviwer 检查改动', MODEL, undefined, PROVIDER))
    .toThrow('未知的子智能体类型 "reviwer"。可用类型：general、explore')
  registry.setEnabled('explore', false)
  expect(() => manager.submit(sessionId, '/agent:explore 找出 read 工具的实现位置', MODEL, undefined, PROVIDER))
    .toThrow('子智能体类型 "explore" 已禁用')
  registry.updateConfig({ limits: { maxDepth: 0 } })
  expect(() => manager.submit(sessionId, '/agent:general 检查改动', MODEL, undefined, PROVIDER)).toThrow('子智能体委派已关闭')
  expect(events.filter((event) => event.method === 'run.started')).toHaveLength(0)
  expect(requests).toHaveLength(0)
  expect(readPiTranscript(ws, hostRoot, sessionId)).toBeUndefined()
})

it('合成回合途中第二个子智能体完成合流：直播与历史投影同步合并双方名字与摘要', async () => {
  let releaseA!: () => void
  let releaseB!: () => void
  let releaseSynth!: () => void
  const gateA = new Promise<void>((done) => { releaseA = done })
  const gateB = new Promise<void>((done) => { releaseB = done })
  const gateSynth = new Promise<void>((done) => { releaseSynth = done })
  parentScript.push(
    {
      calls: [
        { name: 'subagent', args: { description: 'A', prompt: '做 A', name: 'worker-a' } },
        { name: 'subagent', args: { description: 'B', prompt: '做 B', name: 'worker-b' } }
      ]
    },
    { text: '已派出两个子智能体。' },
    { calls: [{ name: 'list_agents', args: {} }], gate: gateSynth },
    { text: '两个都已完成。' }
  )
  childScript.push({ text: '报告A', gate: gateA }, { text: '报告B', gate: gateB })
  manager.submit(sessionId, '并行做 A 和 B', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))

  // worker-a 先结算并开启合成回合；合成回合在首轮模型请求处悬停等待
  releaseA()
  await until(() => expect(syntheticStarts()).toHaveLength(1))
  expect((syntheticStarts()[0].params as ProtocolEvents['run.started']).origin).toMatchObject({ kind: 'subagent', names: ['worker-a'] })

  // worker-b 在合成回合进行中完成，先留在队列；放行工具调用批次后于 tool_batch 边界 steer 并入该回合
  releaseB()
  await until(() => expect(manager.subagentStates(sessionId).find((state) => state.name === 'worker-b')?.status).toBe('completed'))
  expect(events.some((event) => event.method === 'subagents.originUpdated')).toBe(false)

  releaseSynth()
  await until(() => expect(events.some((event) => event.method === 'subagents.originUpdated')).toBe(true))
  const originUpdate = events.findLast((event) => event.method === 'subagents.originUpdated')?.params as { origin: { names: string[]; status?: string; summary?: string } }
  expect(originUpdate.origin).toEqual({ kind: 'subagent', names: ['worker-a', 'worker-b'], status: 'completed', summary: '报告A；报告B' })

  await until(() => expect(terminals()).toHaveLength(2))
  const originUpdatedIndex = events.findIndex((event) => event.method === 'subagents.originUpdated')
  const syntheticEndIndex = events.findLastIndex((event) => event.method === 'run.completed')
  expect(originUpdatedIndex).toBeGreaterThan(-1)
  expect(originUpdatedIndex).toBeLessThan(syntheticEndIndex)
  const syntheticFirst = manager.messages(sessionId).find((message) => message.role === 'assistant' && message.origin !== undefined)
  expect(syntheticFirst?.origin).toEqual({ kind: 'subagent', names: ['worker-a', 'worker-b'], status: 'completed', summary: '报告A；报告B' })
})

it('纯文本回复途中用户主动停止后台子智能体：不被 steer 劫持进同一回合，文章完整保留；另起合成回合带禁接管约束', async () => {
  let openEssay!: () => void
  let openChild!: () => void
  let openSynth!: () => void
  const essayGate = new Promise<void>((done) => { openEssay = done })
  const childWaitGate = new Promise<void>((done) => { openChild = done })
  const synthGate = new Promise<void>((done) => { openSynth = done })
  parentScript.push(
    { calls: [{ name: 'subagent', args: { description: '查磁盘空间', prompt: '统计主目录占用', name: 'disk-audit' } }] },
    { text: '已派出 disk-audit 在后台查看。' },
    // 第二轮用户输入「输出1000字」：纯文本回复挂在闸门上期间用户停止 disk-audit
    { text: '这里是完整的千字文章正文。', gate: essayGate },
    // 上一轮结束后另起合成回合，看到用户主动停止指引后只做简短确认（挂闸以核对独立回合边界）
    { text: '收到，disk-audit 已按你的操作停止，未继续执行。', gate: synthGate }
  )
  childScript.push({ text: '不会跑完的中途输出', gate: childWaitGate })

  // 先让第一轮派出并进入后台等待
  manager.submit(sessionId, '帮我看下磁盘空间', MODEL, undefined, PROVIDER)
  await until(() => expect(terminals()).toHaveLength(1))
  const subagentId = manager.subagentStates(sessionId)[0].id
  // 等子会话真正发出首个模型请求并悬停在闸门上
  await until(() => expect(requests.some((request) => JSON.stringify(request.messages).includes('你由智能体 main 委派'))).toBe(true))

  // 第二轮：用户让模型输出 1000 字，模型纯文本响应挂起中
  manager.submit(sessionId, '输出1000字', MODEL, undefined, PROVIDER)
  await until(() => expect(parentRequests()).toHaveLength(3))

  // 中途用户停止后台子智能体（与问题截图同场景）
  expect(manager.subagentInterrupt(sessionId, subagentId)).toBe(true)
  openChild()
  await until(() => expect(manager.subagentStates(sessionId)[0]?.status).toBe('interrupted'))
  // 父回合还在等文章出完：没有开启合成回合，也没把用户停止的通知提前并进千字回合
  expect(syntheticStarts()).toHaveLength(0)

  // 放行千字文章的纯文本回复：本回合干净收尾，文章本身不被后续消息压进折叠区
  openEssay()
  await until(() => expect(terminals()).toHaveLength(2))
  expect(terminals()[1].method).toBe('run.completed')

  // 回合结束后才另起一个独立的合成回合，并告诉主模型是用户主动取消、不要接管重跑
  await until(() => expect(syntheticStarts()).toHaveLength(1))
  expect((syntheticStarts()[0].params as ProtocolEvents['run.started']).origin).toMatchObject({
    kind: 'subagent',
    names: ['disk-audit'],
    status: 'interrupted'
  })
  openSynth()
  await until(() => expect(terminals()).toHaveLength(3))

  const parentReqs = parentRequests()
  expect(parentReqs).toHaveLength(4)
  // 第 3 次请求（输出 1000 字）未混入子智能体通知；第 4 次请求（独立合成回合）才携带用户停止与禁接管提示
  expect(JSON.stringify(parentReqs[2]?.messages)).not.toContain('后台子智能体 disk-audit')
  const syntheticReqText = JSON.stringify(parentReqs[3]?.messages)
  expect(syntheticReqText).toContain('后台子智能体 disk-audit 已被用户主动停止，没有做完')
  expect(syntheticReqText).toContain('不要用 send_message 让它继续或重跑，也不要由你自己接手去执行它未完成的工作')

  // 历史回读：千字文章在用户回合干净独立成段，独立合成回合在后且带上 interrupted origin
  const history = manager.messages(sessionId)
  const essayAssistant = history.find((message) => message.role === 'assistant' && message.content.includes('这里是完整的千字文章正文'))
  expect(essayAssistant).toBeDefined()
  expect(essayAssistant?.origin).toBeUndefined()
  const synthAssistant = history.findLast((message) => message.role === 'assistant')
  expect(synthAssistant?.content).toContain('disk-audit 已按你的操作停止')
  expect(synthAssistant?.origin).toMatchObject({ kind: 'subagent', names: ['disk-audit'], status: 'interrupted' })
})
