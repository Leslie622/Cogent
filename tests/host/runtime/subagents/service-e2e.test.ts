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
  expect((syntheticStarts()[0].params as ProtocolEvents['run.started']).origin).toEqual({ kind: 'subagent', names: ['worker'] })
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
  expect(synthetic?.origin).toEqual({ kind: 'subagent', names: ['worker'] })
  expect(synthetic?.content).toContain('worker 回报')
  expect(synthetic?.usage?.subagents).toMatchObject({ calls: 1 })
  // 第一条真实的 subagent 调用在历史里绑到了子会话
  const parentTurn = history.find((message) => message.role === 'assistant' && (message.toolCalls ?? []).some((tool) => tool.name === 'subagent'))
  const call = parentTurn?.toolCalls?.find((tool) => tool.name === 'subagent')
  expect(call?.subagent).toMatchObject({ childSessionId: states[0].id, name: 'worker', type: 'general' })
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
  // 过程页可回看；结束后不能续聊
  expect(manager.subagentMessages(sessionId, states[0].id).some((message) => message.role === 'assistant' && message.content.includes('审查完毕'))).toBe(true)
  expect(() => manager.subagentSend(sessionId, states[0].id, '再来一次')).toThrow('一次性的技能执行')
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

it('合成回合起步时带着前缀代送的失联说明：回合身份与来源条目落在合成回合自己的那条消息上', async () => {
  // 父会话先有一个普通回合：模型选择随会话持久化，重启后冷恢复的子会话继承它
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
  parentScript.push({ text: 'old-worker 把结论发回来了。' })
  childScript.push({ text: '接着上次的说：read 工具在 src/host/... 里实现。' })
  // 用户在过程页直接给失联的子会话发消息（不起父会话的回合）：它冷恢复后结算，父会话空闲即起合成回合
  manager.subagentSend(sessionId, 'stale-1', '把结论发回来')
  await until(() => expect(syntheticStarts()).toHaveLength(1))
  expect((syntheticStarts()[0].params as ProtocolEvents['run.started']).origin).toEqual({ kind: 'subagent', names: ['old-worker'] })
  await until(() => expect(terminals()).toHaveLength(2))
  expect((terminals()[1].params as { reason?: string }).reason).toBeUndefined()
  // 重启后父会话还没经过用户回合：冷恢复的子会话与合成回合都沿用会话上次的模型（不是工厂缺省）
  expect(manager.subagentStates(sessionId)[0]).toMatchObject({ name: 'old-worker', status: 'completed', activations: 2 })

  // 合成回合的第一步请求：失联说明在前、结算通知在后，两条都送到了
  const first = requests.find((request) => JSON.stringify(request.messages).includes('后台子智能体 old-worker 已完成'))
  const text = JSON.stringify(first?.messages)
  expect(text.indexOf('宿主上次没有正常退出')).toBeGreaterThan(-1)
  expect(text.indexOf('宿主上次没有正常退出')).toBeLessThan(text.indexOf('后台子智能体 old-worker 已完成'))
  // 来源条目（turn）落在合成回合自己的那条宿主消息上，不是失联说明；回合身份绑的也是它
  const entries = transcriptEntries(sessionId)
  const marked = entries.filter((entry) => entry.customType === 'cogent.subagent-origin.v1')
  expect(marked).toHaveLength(1)
  const origin = marked[0]?.data as { turn?: true; names: string[]; userEntryId: string }
  expect(origin).toMatchObject({ turn: true, names: ['old-worker'] })
  const own = entries.find((entry) => entry.id === origin.userEntryId) as { message?: { content?: unknown } } | undefined
  expect(JSON.stringify(own?.message)).toContain('后台子智能体 old-worker 已完成')
  const final = manager.messages(sessionId).findLast((message) => message.role === 'assistant')
  expect(final?.content).toContain('old-worker 把结论发回来了')
  expect(final?.origin).toEqual({ kind: 'subagent', names: ['old-worker'] })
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
