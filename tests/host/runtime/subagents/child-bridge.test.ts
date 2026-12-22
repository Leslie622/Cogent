/**
 * 子会话装配适配器的源码级集成（docs/模块/子会话座.md）：真实父 pi（产品工厂）→ SessionChildBridge
 * → 产品工厂的 child 分支 → loopback SSE。只在模型端点造假；装配、工具面、审批桥、工作区指令
 * 单源装配、转录落盘与 pi 实例释放都走产品实现。SessionManager 的接线在服务层（步 4）另有集成册。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { MutableModels } from '@earendil-works/pi-ai'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { ModelRuntime, type AgentSession, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { shutdownPiSession } from '../../../../src/host/kernel/pi-lifecycle'
import { createPiSession } from '../../../../src/host/kernel/pi-session-factory'
import { readSessionBranch } from '../../../../src/host/kernel/transcript'
import { createAskTool, createTodoTool } from '../../../../src/host/runtime/interact-tools'
import { CustomProviderRegistry } from '../../../../src/host/runtime/models/custom-providers'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { McpRuntimeManager } from '../../../../src/host/runtime/mcp/runtime'
import { buildSystemPrompt } from '../../../../src/host/runtime/prompts'
import { SkillStore } from '../../../../src/host/runtime/skills/store'
import { createSkillTool } from '../../../../src/host/runtime/skills/tool'
import { SessionChildBridge, lastCompleteTurnEntryId, type ChildBridgeContext } from '../../../../src/host/runtime/session/child-bridge'
import type { Session } from '../../../../src/host/runtime/session/state'
import type { FileContext } from '../../../../src/shared/files'
import { Activation } from '../../../../src/host/runtime/subagents/activation'
import { OfficeRuntimeOwner } from '../../../../src/host/runtime/office/runtime-owner'
import { OfficeCandidates } from '../../../../src/host/runtime/office/candidates/service'
import { OutputsService } from '../../../../src/host/runtime/outputs/service'
import type { FileLeaseBridge } from '../../../../src/host/runtime/file-views/lease-bridge'
import { OFFICE_TOOL_NAMES } from '../../../../src/host/runtime/tool-meta'
import { builtinAgentDefinitions } from '../../../../src/host/runtime/subagents/definitions'
import { HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME } from '../../../../src/protocol'
import { HtmlRenderLibraryCatalog } from '../../../../src/host/runtime/html-render/libraries'
import { HtmlRenderBridge } from '../../../../src/host/runtime/html-render/host-bridge'
import { HtmlRenderService } from '../../../../src/host/runtime/html-render/service'
import type { AgentDefinition, ChildEvent, ChildRun, ChildRunSpec } from '../../../../src/host/runtime/subagents/types'

vi.setConfig({ testTimeout: 30_000 })

const PROVIDER = 'custom/child-bridge'
const NOKEY_PROVIDER = 'custom/child-nokey'
const MODEL = 'child-model'
/** 会出思考增量的模型：过程直播里思考逐字下发的夹具 */
const REASONER = 'child-reasoner'
const SLASH_MODEL = 'deepseek-ai/DeepSeek-V4'
const NOKEY_MODEL = 'nokey-model'
const AGENTS_MARKER = '工作区规则标记-CHILD-BRIDGE'
const NOTE = 'note.txt'

/** 假模型的一步应答：思考、工具调用或正文；gate 是写响应前的闸门，测试在它后面做投递、中止等动作 */
interface Step { text?: string; thinking?: string; calls?: Array<{ name: string; args: object }>; makeCalls?: (request: WireRequest) => Array<{ name: string; args: object }>; gate?: Promise<void> }
interface WireRequest {
  model: string
  messages: Array<{ role: string; content: unknown; tool_calls?: Array<{ id: string; function: { name: string } }> }>
  tools?: Array<{ function: { name: string } }>
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((done) => { release = done })
  return { promise, release }
}

let root: string
let ws: string
let hostRoot: string
let server: Server
let runtime: ModelRuntime
let catalog: MutableModels
let mcpRuntime: McpRuntimeManager
let script: Step[]
let requests: WireRequest[]
let callSeq: number
let releases: Array<() => void>
let parent: Session
let parentPi: AgentSession
let context: ChildBridgeContext
let decideApproval: Mock<ChildBridgeContext['decideApproval']>
let askUser: Mock<ChildBridgeContext['askUser']>
let requestSecret: Mock<ChildBridgeContext['requestSecret']>
let bridge: SessionChildBridge
let general: AgentDefinition
let explore: AgentDefinition
let officeCleanup: Array<() => Promise<void>>

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cogent-child-bridge-'))
  ws = join(root, 'ws')
  hostRoot = join(root, 'home')
  mkdirSync(ws)
  mkdirSync(hostRoot)
  writeFileSync(join(ws, 'AGENTS.md'), `# 规则\n${AGENTS_MARKER}\n`, 'utf8')
  writeFileSync(join(ws, NOTE), 'hello', 'utf8')
  script = []
  requests = []
  callSeq = 0
  releases = []
  officeCleanup = []
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (part: Buffer) => { body += part.toString() })
    // 脚本按请求先后出队；闸门后面的写入可能落在已断开的连接上，一律吞掉
    const respond = async (step: Step | undefined): Promise<void> => {
      requests.push(JSON.parse(body) as WireRequest)
      try {
        if (step?.gate !== undefined) await step.gate
        if (step === undefined || response.destroyed) { response.end(); return }
        const frame = (delta: object, finish: string | null) => ({
          id: 'child-bridge', object: 'chat.completion.chunk', created: 0, model: MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }]
        })
        const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const calls = step.makeCalls?.(requests.at(-1)!) ?? step.calls
        if (calls !== undefined) {
          const tool_calls = calls.map((call, index) => ({
            index, id: `call-${callSeq++}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) }
          }))
          response.write(`data: ${JSON.stringify(frame({ role: 'assistant', tool_calls }, null))}\n\n`)
          response.write(`data: ${JSON.stringify({ ...frame({}, 'tool_calls'), usage })}\n\n`)
        } else {
          if (step.thinking !== undefined) response.write(`data: ${JSON.stringify(frame({ role: 'assistant', reasoning_content: step.thinking }, null))}\n\n`)
          response.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: step.text ?? '' }, null))}\n\n`)
          response.write(`data: ${JSON.stringify({ ...frame({}, 'stop'), usage })}\n\n`)
        }
        response.end('data: [DONE]\n\n')
      } catch { /* 客户端已断开 */ }
    }
    request.on('end', () => { void respond(script.shift()) })
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  runtime = await ModelRuntime.create({
    modelsPath: null, modelsStorePath: join(root, 'models-cache.json'), refreshOnCreate: false,
    credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]), modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined) }
  })
  await runtime.setRuntimeApiKey(PROVIDER, 'test-key')
  const modelDefs = [
    { id: MODEL, reasoning: false, input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 },
    // 模型 id 自带斜杠：定义里写 provider/id 时要按已知供应商前缀切分
    { id: SLASH_MODEL, reasoning: false, input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 }
  ]
  const reasoner = { id: REASONER, reasoning: true, thinkingLevels: ['low', 'high'], input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 }
  // 第二家供应商不带凭据：模型目录里有、却发不出请求；它也收录了同名模型，用来制造 id 歧义
  catalog = builtinModels()
  new CustomProviderRegistry(catalog, runtime).sync([
    { id: PROVIDER, name: '子会话测试', baseUrl, models: [], modelDefs: [...modelDefs, reasoner] },
    { id: NOKEY_PROVIDER, name: '无凭据', baseUrl, models: [], modelDefs: [modelDefs[0], { ...modelDefs[0], id: NOKEY_MODEL }] }
  ], [])
  mcpRuntime = new McpRuntimeManager({ config: new McpConfigStore(hostRoot), hostRoot })

  parent = {
    summary: { id: randomUUID(), title: '父会话', createdAt: 0, updatedAt: 0, cwd: ws, permissionMode: 'ask', planEnabled: false },
    todos: [],
    workspace: { cwd: ws, roots: [ws] }
  }
  // 与 InteractionBroker 的判定矩阵同构：ask 档的写类与执行类工具挂到用户面板（调 onPending），
  // autonomous 只挂执行类，auto 与只读工具自动放行
  decideApproval = vi.fn<ChildBridgeContext['decideApproval']>((_session, toolName, _callId, _args, _signal, child, onPending) => {
    const pending = child?.mode === 'ask' ? ['bash', 'edit', 'write'].includes(toolName) : child?.mode === 'autonomous' && toolName === 'bash'
    if (pending) onPending()
    return Promise.resolve({ block: false })
  })
  askUser = vi.fn<ChildBridgeContext['askUser']>(() => Promise.resolve({ answers: [] }))
  requestSecret = vi.fn<ChildBridgeContext['requestSecret']>(() => Promise.resolve({ status: 'cancelled', note: '' }))
  context = {
    sessions: new Map([[parent.summary.id, parent]]),
    ensurePiSession: async (session) => {
      if (session.pi === undefined) {
        const { session: pi } = await createPiSession({
          cwd: ws, hostRoot, sessionId: session.summary.id, mcpRuntime, modelRuntime: runtime,
          systemPrompt: buildSystemPrompt([ws], [ws]),
          // 父会话的宿主工具（与 kernel-bridge 同名）：子会话据此求工具面的交集
          customTools: [
            createSkillTool({ load: () => { throw new Error('父会话的技能加载在本册不使用') } }),
            createAskTool({ ask: () => Promise.resolve({ answers: [] }) }),
            createTodoTool({ updateTodos: () => {} })
          ],
          approval: { decide: () => Promise.resolve({ block: false }) },
          onEvent: () => {},
          observe: () => {}
        })
        session.pi = pi
      }
      return session.pi
    },
    captureWorkspace: (session) => session.workspace!,
    workspaceRoots: (session) => session.workspace!.roots,
    projectIdOf: () => undefined,
    modelRuntime: runtime,
    models: catalog,
    mcpRuntime,
    hostRoot,
    runtimeSection: null,
    skillStore: new SkillStore(hostRoot, join(root, 'agents')),
    decideApproval,
    askUser,
    requestSecret,
    // 观测归属：装配侧经这两个端口把子会话的请求/轮次记进父会话时间线；这里的单测不关心观测
    observeChild: () => {},
    noteChildTurn: () => {}
  }
  bridge = new SessionChildBridge(context)
  // 父会话已选定模型（产品里由 submit 的 RunCoordinator 设置）：子会话缺省继承它
  parentPi = await context.ensurePiSession(parent)
  await parentPi.setModel(catalog.getModel(PROVIDER, MODEL)!)
  const definitions = builtinAgentDefinitions()
  general = definitions.find((definition) => definition.name === 'general')!
  explore = definitions.find((definition) => definition.name === 'explore')!
})

afterEach(async () => {
  for (const release of releases) release()
  if (parent.pi !== undefined) await shutdownPiSession(parent.pi)
  for (const cleanup of officeCleanup) await cleanup()
  await mcpRuntime.disposeAll()
  server.closeAllConnections()
  await new Promise<void>((done) => { server.close(() => done()) })
  // 删除目标必须是本测试在系统临时根下创建的单个目录。
  expect(dirname(root)).toBe(resolve(tmpdir()))
  expect(root.split(/[\\/]/).at(-1)).toMatch(/^cogent-child-bridge-/)
  rmSync(root, { recursive: true, force: true })
})

function gate(): { promise: Promise<void>; release: () => void } {
  const next = deferred()
  releases.push(next.release)
  return next
}

function makeSpec(overrides: Partial<ChildRunSpec> = {}): ChildRunSpec {
  const childId = randomUUID()
  return {
    childId,
    parentSessionId: parent.summary.id,
    origin: { kind: 'subagent', name: 'agent-1', type: 'general', childSessionId: childId, parentSessionId: parent.summary.id, parentCallId: 'parent-call-1', activationSeq: 1 },
    definition: general,
    transcriptCwd: ws,
    depth: 1,
    maxDepth: 1,
    tools: [],
    definitions: [general],
    agentsSection: null,
    launchedBy: 'main',
    prompt: '[来自智能体 main 的消息]\n读 note.txt 并汇报内容',
    fork: false,
    changeTurn: { turnId: `sub-${childId}-1`, owner: {} },
    limits: { maxTurns: 30, foreground: false },
    ...overrides
  }
}

/** 启动一次激活，并把折叠事件喂给真实的 Activation（与服务层的接法一致） */
async function drive(spec: ChildRunSpec, observe?: (event: ChildEvent) => void): Promise<{ run: ChildRun; events: ChildEvent[]; activation: Activation }> {
  const events: ChildEvent[] = []
  // start 返回句柄之前事件就已开始到达：中止回调经 holder 拿句柄，不在句柄存在前调用
  const holder: { run?: ChildRun } = {}
  const activation = new Activation(spec.limits, () => { void holder.run?.abort() })
  const run = await bridge.start(spec, (event) => { events.push(event); observe?.(event); activation.handle(event) })
  holder.run = run
  return { run, events, activation }
}

const readNote = (): { name: string; args: object } => ({ name: 'read', args: { path: join(ws, NOTE) } })
const toolNames = (request: WireRequest): string[] => (request.tools ?? []).map((tool) => tool.function.name).sort()
const systemText = (request: WireRequest): string => request.messages.filter((message) => message.role === 'system').map((message) => String(message.content)).join('\n')
/** 正文块数组取其文本（pi 的 openai-completions 方言把用户消息发成 text 块数组；工具调用的助手消息 content 为 null） */
const textPart = (part: unknown): string => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : '')
const contentText = (content: unknown): string => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(textPart).join('') : '')
const dialog = (request: WireRequest): string[] => request.messages.filter((message) => message.role !== 'system').map((message) => contentText(message.content))
const eventTypes = (events: ChildEvent[], ...excluded: ChildEvent['type'][]): string[] => events.filter((event) => !excluded.includes(event.type)).map((event) => event.type)
const textOf = (events: ChildEvent[]): string => events.flatMap((event) => (event.type === 'textDelta' ? [event.delta] : [])).join('')

async function managedOffice() {
  const worker = join(root, 'office-worker.mjs')
  writeFileSync(worker, `import {createInterface} from 'node:readline';import {writeFileSync,mkdirSync} from 'node:fs';import {join} from 'node:path';
createInterface({input:process.stdin}).on('line',line=>{const f=JSON.parse(line),o=f.params.outputDir;mkdirSync(o,{recursive:true});let files=[],details={};
if(f.op==='inspect'){const inspection={format:'xlsx',checks:[{name:'structure',status:'pass',required:true}]};const text=JSON.stringify(inspection),p=join(o,'check.json');writeFileSync(p,text);files=[{path:p,relPath:'check.json',mime:'application/json',bytes:Buffer.byteLength(text)}];details={inspection};}
else {const p=join(o,'page.png'),bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZHkAAAAASUVORK5CYII=','base64');writeFileSync(p,bytes);files=[{path:p,relPath:'page.png',mime:'image/png',bytes:bytes.length}];details={totalPages:1,pages:[{relPath:'page.png',page:1,width:1,height:1}]};}
process.stdout.write(JSON.stringify({id:f.id,ok:true,result:{outputDir:o,files,backend:'javascript',warnings:[],details}})+'\\n');});`)
  const office = new OfficeRuntimeOwner({ hostRoot, workerPath: worker })
  const candidates = new OfficeCandidates(hostRoot, office, () => true)
  const services = { office, candidates, leaseBridge: {} as FileLeaseBridge }
  Object.assign(context, { officeServices: services })
  const oldNames = parentPi.getActiveToolNames.bind(parentPi)
  vi.spyOn(parentPi, 'getActiveToolNames').mockImplementation(() => [...oldNames(), ...OFFICE_TOOL_NAMES])
  const skill = join(hostRoot, 'skills', 'xlsx'); mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: xlsx\ndescription: 工作簿生产\n---\n先核对数据后生成候选。')
  await parentPi.setModel({ ...catalog.getModel(PROVIDER, MODEL)!, input: ['text', 'image'] })
  const source = join(ws, 'book.xlsx'); writeFileSync(source, 'workbook')
  officeCleanup.push(async () => { await candidates.dispose(); await office.dispose() })
  return { office, candidates, source }
}

function lastCandidate(request: WireRequest): { candidateId: string; snapshots: string[] } {
  const text = request.messages.map(message => contentText(message.content)).findLast(value => /^\{"candidateId"/.test(value))!
  return JSON.parse(text.split('\n')[0]) as { candidateId: string; snapshots: string[] }
}
/**
 * 子转录里的对话消息。不含 pi 的 system 条目（系统提示词与工具声明的快照，fork 来的转录里有两份）；
 * 转录文件还没落盘（一条消息都没追加过）时为空
 */
const transcriptMessages = (file: string, childId: string): AgentMessage[] =>
  existsSync(file) ? readSessionBranch(file, ws, childId).flatMap((entry) => (entry.type === 'message' && entry.message.role !== 'system' ? [entry.message] : [])) : []
const transcriptRoles = (file: string, childId: string): string[] => transcriptMessages(file, childId).map((message) => message.role)
/** 子转录根目录下的全部文件（目录还没建 = 没有任何子转录） */
const subagentFiles = (): string[] => {
  const dir = join(hostRoot, 'pi', 'subagents')
  return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }) : []
}

describe('lastCompleteTurnEntryId · fork 切点', () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  const entry = (id: string, message: AgentMessage): SessionEntry => ({ type: 'message', id, parentId: null, timestamp: '', message })
  const user = (id: string, text: string): SessionEntry => entry(id, { role: 'user', content: text, timestamp: 0 })
  const assistant = (id: string, toolCalls = 0): SessionEntry =>
    entry(id, { role: 'assistant', content: toolCalls === 0 ? [{ type: 'text', text: '答' }] : Array.from({ length: toolCalls }, (_, i) => ({ type: 'toolCall' as const, id: `${id}-c${i}`, name: 'read', arguments: {} })), api: 'openai-completions', provider: 'custom/x', model: 'm', usage, stopReason: toolCalls === 0 ? 'stop' : 'toolUse', timestamp: 0 })
  const results = (assistantId: string, count: number): SessionEntry[] =>
    Array.from({ length: count }, (_, i): SessionEntry => entry(`${assistantId}-r${i}`, { role: 'toolResult', toolCallId: `${assistantId}-c${i}`, toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 0 }))

  it('空分支没有切点；纯文本回合的助手消息就是切点', () => {
    expect(lastCompleteTurnEntryId([])).toBeUndefined()
    expect(lastCompleteTurnEntryId([user('u1', '问')])).toBeUndefined()
    expect(lastCompleteTurnEntryId([user('u1', '问'), assistant('a1')])).toBe('a1')
  })

  it('带工具调用的回合：声明的调用都已有结果才算完整，切点落在最后一个结果上', () => {
    expect(lastCompleteTurnEntryId([user('u1', '问'), assistant('a1', 2), ...results('a1', 2)])).toBe('a1-r1')
    // 结果不够：在途回合，跳过它继续往前找
    expect(lastCompleteTurnEntryId([user('u1', '问'), assistant('a1', 2), ...results('a1', 1)])).toBeUndefined()
    // 结果多于声明（不该出现）：同样不算完整
    expect(lastCompleteTurnEntryId([user('u1', '问'), assistant('a1', 1), ...results('a1', 2)])).toBeUndefined()
  })

  it('最近一个完整回合之前的在途回合不影响；非消息条目跳过', () => {
    const branch: SessionEntry[] = [
      user('u1', '问一'), assistant('a1', 1), ...results('a1', 1), user('u2', '问二'), assistant('a2'),
      { type: 'model_change', id: 'm1', parentId: null, timestamp: '', provider: 'custom/x', modelId: 'm' },
      assistant('a3', 2)
    ]
    expect(lastCompleteTurnEntryId(branch)).toBe('a2')
  })
})

describe('子会话受管办公能力', () => {
  it('真实子 pi 实读技能、单文件转授、终审后 Host 验收回父申报，子会话仍无 report_outputs', async () => {
    const f = await managedOffice()
    script.push(
      { calls: [{ name: 'skill', args: { name: 'xlsx' } }] },
      { makeCalls: request => [{ name: 'office_prepare', args: { inputs: [{ delegationHandle: /"delegationHandle":"([^"]+)"/.exec(dialog(request).join('\n'))![1] }] } }] },
      { makeCalls: request => [{ name: 'office_render', args: { input: lastCandidate(request).snapshots[0] } }] },
      { makeCalls: request => {
        const prepared = lastCandidate(request)
        const text = request.messages.map(message => contentText(message.content)).findLast(value => value.includes('候选审阅凭据：'))!
        const receipt = JSON.parse(/候选审阅凭据：(\{[^\n]+\})；/.exec(text)![1]) as { renderReceiptId: string }
        return [{ name: 'office_review', args: { candidateId: prepared.candidateId, receiptIds: [receipt.renderReceiptId], content: 'pass', visual: 'pass', note: '核对数据与实际送达的全部页面' } }]
      } },
      { text: '工作簿已核对，交付归父会话。' }
    )
    const spec = makeSpec({ officeInputs: [f.source] })
    const driven = await drive(spec), result = await driven.run.done
    expect(result.error).toBeUndefined()
    expect(result.officeCandidates).toEqual([f.source])
    expect(toolNames(requests[0])).toContain('office_prepare')
    expect(toolNames(requests[0])).not.toContain('report_outputs')
    const firstUser = dialog(requests[0]).join('\n')
    expect(firstUser).toContain('delegationHandle')
    expect(firstUser).not.toContain('workbook')
    expect(driven.events.filter(event => event.type === 'toolEnd').every(event => !event.isError)).toBe(true)
    const owner = {}, outputs = new OutputsService(hostRoot, () => {}, { resolveOfficeCandidate: (...args) => f.candidates.resolve(...args) })
    const fileContext: FileContext = { version: 1, turnId: 'parent-delivery', userEntryId: 'parent-user', cwd: ws, roots: [ws], platform: process.platform }
    outputs.begin(parent.summary.id, 'parent-delivery', owner)
    await outputs.stage(parent.summary.id, fileContext, owner, 'report', [{ path: f.source }])
    await outputs.settle(parent.summary.id, 'report', true)
    await outputs.finalize(parent.summary.id, 'parent-delivery', owner, 'completed')
    const item = (await outputs.get(parent.summary.id))[0].published[0]
    expect(item.office?.checks.every(check => !check.required || check.status === 'pass')).toBe(true)
    expect(readFileSync(await outputs.storage.verify(item), 'utf8')).toBe('workbook')
    await f.candidates.releaseRun(parent.summary.id, owner); await outputs.drain()
  })

  it('未实读技能与计划模式准备候选均被拒绝，子结束后转授输入撤销', async () => {
    const f = await managedOffice()
    parent.summary.planEnabled = true
    script.push(
      { calls: [{ name: 'office_prepare', args: { inputs: [f.source] } }] },
      { calls: [{ name: 'skill', args: { name: 'xlsx' } }] },
      { calls: [{ name: 'office_prepare', args: { inputs: [f.source] } }] },
      { text: '仅分析，未建立候选。' }
    )
    const spec = makeSpec({ officeInputs: [f.source] })
    const driven = await drive(spec); await driven.run.done
    const errors = driven.events.filter(event => event.type === 'toolEnd' && event.isError)
    expect(errors).toHaveLength(2)
    expect(dialog(requests[1]).join('\n')).toContain('未加载')
    expect(dialog(requests[3]).join('\n')).toContain('计划模式')
    const token = /"delegationHandle":"([^"]+)"/.exec(dialog(requests[0]).join('\n'))![1]
    expect(f.candidates.transferredInput(spec.childId, spec.changeTurn, token)).toBeUndefined()
  })

  it('中止实际子运行撤销转授句柄，技能正文更新后已读凭据失效', async () => {
    const f = await managedOffice(), waiting = gate()
    script.push({ calls: [{ name: 'skill', args: { name: 'xlsx' } }] }, { text: '等待', gate: waiting.promise })
    const spec = makeSpec({ officeInputs: [f.source] }), driven = await drive(spec)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    const token = /"delegationHandle":"([^"]+)"/.exec(dialog(requests[0]).join('\n'))![1]
    expect(f.candidates.transferredInput(spec.childId, spec.changeTurn, token)).toBeDefined()
    await driven.run.abort(); await driven.run.done
    expect(f.candidates.transferredInput(spec.childId, spec.changeTurn, token)).toBeUndefined()

    script.push({ calls: [{ name: 'skill', args: { name: 'xlsx' } }] }, { makeCalls: () => {
      const path = join(hostRoot, 'skills', 'xlsx', 'SKILL.md')
      writeFileSync(path, readFileSync(path, 'utf8') + '\n定义已更新')
      return [{ name: 'office_prepare', args: { inputs: [f.source] } }]
    } }, { text: '需要重新读取技能' })
    const updated = await drive(makeSpec()); await updated.run.done
    expect(updated.events.some(event => event.type === 'toolEnd' && event.name === 'office_prepare' && event.isError)).toBe(true)
  })
})

describe('SessionChildBridge · 起一个子会话并收尾', () => {
  it('真实工具调用、事件折叠、用量累计；转录落在父会话名下并带血缘', async () => {
    script.push({ calls: [readNote()] }, { text: '读到：hello' })
    const spec = makeSpec()
    const { run, events, activation } = await drive(spec)
    expect(await run.done).toEqual({ aborted: false, delivered: true, undelivered: [] })

    // runStart 先于一切（过程直播从这里开始）；pi 先开轮（turn_start）、再追加用户消息——首条任务进了转录
    // 才折成 inputDelivered，排在首个 turnStart 之后、任何增量之前（agent-loop.ts:127-130,216-222）
    expect(eventTypes(events, 'textDelta')).toEqual(['runStart', 'turnStart', 'inputDelivered', 'toolStart', 'toolEnd', 'turnEnd', 'turnStart', 'turnEnd', 'settled'])
    expect(textOf(events)).toBe('读到：hello')
    expect(events[2]).toMatchObject({ type: 'inputDelivered', text: spec.prompt, timestamp: expect.any(Number) as number })
    const toolStart = events.find((event) => event.type === 'toolStart')
    expect(toolStart).toMatchObject({ name: 'read', kind: 'read' })
    // 摘要走 tool-meta 的 read 摘要器（参数超长时按既定上限截断）
    expect(toolStart?.type === 'toolStart' && toolStart.summary.startsWith('read(')).toBe(true)
    // 工具结束带主会话 tool.completed 同一组的呈现字段：结果摘要与工具产出的文件引用
    const toolEnd = events.find((event) => event.type === 'toolEnd')
    expect(toolEnd).toMatchObject({ name: 'read', isError: false, diff: undefined, mcpResult: undefined, subagent: undefined })
    if (toolEnd?.type !== 'toolEnd') throw new Error('缺少 toolEnd 事件')
    expect(toolEnd.summary.length).toBeGreaterThan(0)
    expect(toolEnd.fileRefs.map((ref) => ref.path)).toEqual([join(ws, NOTE)])
    const turns = events.filter((event) => event.type === 'turnEnd')
    expect(turns[0]).toMatchObject({ text: '', toolCalls: 1, usage: { input: 10, output: 2 } })
    // 用量是 bridge 逐轮累加后的累计值
    expect(turns[1]).toMatchObject({ text: '读到：hello', toolCalls: 0, stopReason: 'stop', usage: { input: 20, output: 4 } })
    expect(activation.finish()).toMatchObject({ stopReason: 'completed', turns: 2, text: '读到：hello' })

    const file = run.transcriptFile!
    expect(dirname(file)).toBe(join(hostRoot, 'pi', 'subagents', parent.summary.id))
    const header = JSON.parse(readFileSync(file, 'utf8').split('\n')[0]) as Record<string, unknown>
    expect(header).toMatchObject({ type: 'session', id: spec.childId, parentSession: parent.pi!.sessionManager.getSessionFile() })
    expect(transcriptRoles(file, spec.childId)).toEqual(['user', 'assistant', 'toolResult', 'assistant'])
  })

  it('工具面是父工具面的子集：继承内置与宿主工具，按父会话登记的四件与深度闸门收走', async () => {
    script.push({ text: '收到' })
    await drive(makeSpec())
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const names = toolNames(requests[0])
    for (const tool of ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', 'skill', 'ask_user']) expect(names, tool).toContain(tool)
    for (const tool of ['todo_write', 'report_outputs', 'read_attachment', 'enter_plan', 'submit_plan', 'subagent', 'tool_search', 'app__canvas__render']) {
      expect(names, tool).not.toContain(tool)
    }
  })

  it('系统提示词：类型正文与子智能体须知在前，AGENTS.md 单源注入一次且不含 pi <project_context>，父会话动态段不带进来', async () => {
    script.push({ text: '收到' })
    await drive(makeSpec())
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const system = systemText(requests[0])
    expect(system).toContain('你是一个通用子智能体')
    expect(system).toContain('# 子智能体须知')
    expect(system).toContain('你由智能体 main 委派')
    expect(system).toContain('# 工作区')
    expect(system.split(AGENTS_MARKER)).toHaveLength(2)
    expect(system).toContain('<workspace_instructions')
    expect(system).not.toContain('<project_context>')
    for (const section of ['cogent_outputs', 'cogent_session_assets', 'cogent_todos', 'cogent_plan_active', 'mcp_servers']) {
      expect(system, section).not.toContain(`<${section}>`)
    }
    expect(system).toContain('<cogent_permission>')
  })

  it('explore：只给只读四件，不注入 AGENTS.md，说明里不提它没有的能力', async () => {
    script.push({ text: '找到两处' })
    await drive(makeSpec({ definition: explore }))
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(toolNames(requests[0])).toEqual(['find', 'grep', 'ls', 'read'])
    const system = systemText(requests[0])
    expect(system).toContain('你是一个只读的探索子智能体')
    expect(system).not.toContain(AGENTS_MARKER)
    expect(system).not.toContain('ask_user 的提问会显示在父会话里')
    expect(system).not.toContain('send_message 用于中途协调与汇报')
  })

  it('思考增量与正文增量各走各的：thinkingDelta 在前、textDelta 在后，互不混入', async () => {
    script.push({ thinking: '先想一想', text: '答案' })
    const { run, events } = await drive(makeSpec({ definition: { ...general, model: `${PROVIDER}/${REASONER}` } }))
    await run.done
    const deltas = events.flatMap((event) => (event.type === 'thinkingDelta' || event.type === 'textDelta' ? [`${event.type}:${event.delta}`] : []))
    expect(deltas).toEqual(['thinkingDelta:先想一想', 'textDelta:答案'])
    // 思考不进账本：轮数与正文都只认正文
    expect(events.filter((event) => event.type === 'turnEnd').at(-1)).toMatchObject({ text: '答案' })
  })

  it('bash 的流式输出折成 toolProgress 的尾部快照；结束时 toolEnd 带结果摘要', async () => {
    script.push({ calls: [{ name: 'bash', args: { command: 'echo first; sleep 1; echo second' } }] }, { text: '完成' })
    const { run, events } = await drive(makeSpec())
    await run.done
    const progress = events.flatMap((event) => (event.type === 'toolProgress' ? [event.text] : []))
    // pi 的 bash 工具按 100ms 节流下发输出快照：命令跑了一秒多，中途至少有一帧带着第一行
    expect(progress.some((text) => text.includes('first'))).toBe(true)
    const end = events.find((event) => event.type === 'toolEnd')
    expect(end).toMatchObject({ name: 'bash', isError: false })
    if (end?.type !== 'toolEnd') throw new Error('缺少 toolEnd 事件')
    expect(end.summary).toContain('second')
  })
})

describe('SessionChildBridge · 投递、中止与两道闸', () => {
  it('运行中 steer 的消息在下一步模型请求前送达并进转录；落定后拒收', async () => {
    const first = gate()
    script.push({ calls: [readNote()], gate: first.promise }, { text: '补充已收到' })
    const spec = makeSpec()
    const { run, events } = await drive(spec)
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const followUp = '[来自智能体 main 的消息]\n补充：结论里注明文件名'
    const second = '[来自智能体 main 的消息]\n再补充：顺带看一眼测试'
    expect(await run.steer(followUp)).toBe(true)
    // 第二条也在同一个下一步请求里：工厂把 pi 的 steer 模式设成 all（缺省 one-at-a-time 每个步边界只送一条）
    expect(await run.steer(second)).toBe(true)
    first.release()
    expect(await run.done).toEqual({ aborted: false, delivered: true, undelivered: [] })
    expect(dialog(requests[1])).toEqual([spec.prompt, expect.any(String), expect.any(String), followUp, second])
    expect(transcriptRoles(run.transcriptFile!, spec.childId)).toEqual(['user', 'assistant', 'toolResult', 'user', 'user', 'assistant'])
    // 进了转录的三条输入各是一条 inputDelivered（过程页的用户气泡）
    expect(events.flatMap((event) => (event.type === 'inputDelivered' ? [event.text] : []))).toEqual([spec.prompt, followUp, second])
    expect(await run.steer('太晚了')).toBe(false)
  })

  it('已被接收却没来得及消费的消息如实报回：运行被中止，它不进转录', async () => {
    const final = gate()
    script.push({ calls: [readNote()] }, { text: '不该出现', gate: final.promise })
    const spec = makeSpec()
    const { run, activation } = await drive(spec)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    expect(await run.steer('迟到的消息')).toBe(true)
    await run.abort()
    final.release()
    expect(await run.done).toEqual({ aborted: true, delivered: true, undelivered: ['迟到的消息'] })
    expect(activation.finish().stopReason).toBe('cancelled')
    // pi 给被中止的那一轮留一条 aborted 的助手消息；没消费的投递不在转录里
    const messages = transcriptMessages(run.transcriptFile!, spec.childId)
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant'])
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'aborted' })
    expect(JSON.stringify(messages)).not.toContain('迟到的消息')
    expect(requests).toHaveLength(2)
  })

  it('中止：正在流式的请求被取消，转录保留首条消息，不再有模型请求', async () => {
    const blocked = gate()
    script.push({ text: '不会写完', gate: blocked.promise })
    const spec = makeSpec()
    const { run, activation } = await drive(spec)
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await run.abort()
    blocked.release()
    expect(await run.done).toEqual({ aborted: true, delivered: true, undelivered: [] })
    expect(activation.finish().stopReason).toBe('cancelled')
    const messages = transcriptMessages(run.transcriptFile!, spec.childId)
    expect(messages[0]).toMatchObject({ role: 'user' })
    for (const message of messages.slice(1)) expect(message).toMatchObject({ role: 'assistant', stopReason: 'aborted' })
    await vi.waitFor(() => expect(run.steer('x')).resolves.toBe(false))
    expect(requests).toHaveLength(1)
  })

  it('并发边界：steer 与 run 完成/中止交错时不丢不重（入队列只记在 undelivered，未入队列才拒收）', async () => {
    const final = gate()
    script.push({ calls: [readNote()] }, { text: '终止', gate: final.promise })
    const spec = makeSpec()
    const { run } = await drive(spec)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    const steerPromise = run.steer('并发投递')
    await run.abort()
    final.release()
    const [accepted, done] = await Promise.all([steerPromise, run.done])
    // 绝不出现「steer 报拒收(false) 同时 undelivered 又包含该消息」导致上层重复入收件箱
    expect(accepted).toBe(true)
    expect(done.undelivered).toEqual(['并发投递'])
  })

  it('跨模型继承思考档位：父模型开着 high、子定义切到非思考模型（未显式设 thoughtLevel）自动钳制到可用档', async () => {
    await parentPi.setModel(catalog.getModel(PROVIDER, REASONER)!)
    parentPi.setThinkingLevel('high')
    script.push({ text: '收到' })
    const { run } = await drive(makeSpec({ definition: { ...general, model: `${PROVIDER}/${MODEL}` } }))
    const done = await run.done
    expect(done).toMatchObject({ aborted: false, delivered: true })
    expect(done.error).toBeUndefined()
  })

  it('maxTurns：达限的那一轮还要调工具，Activation 中止运行，不再发模型请求', async () => {
    script.push({ calls: [readNote()] }, { calls: [readNote()] }, { text: '第三轮不该发生' })
    const { activation } = await drive(makeSpec({ limits: { maxTurns: 2, foreground: false } }))
    await vi.waitFor(() => expect(script).toHaveLength(1), { timeout: 10_000 })
    await vi.waitUntil(() => activation.running === false, { timeout: 10_000 })
    expect(requests).toHaveLength(2)
    expect(activation.finish().stopReason).toBe('max_turns')
    expect(activation.finish().turns).toBe(2)
  })

  it('模型鉴权失败：激活没跑起来，delivered 为 false、首条消息不进转录', async () => {
    script.push({ text: '不会发生' })
    const spec = makeSpec({ definition: { ...general, model: `${NOKEY_PROVIDER}/${NOKEY_MODEL}` } })
    const { run, events, activation } = await drive(spec)
    const outcome = await run.done
    expect(outcome.delivered).toBe(false)
    expect(outcome.undelivered).toEqual([])
    expect(typeof outcome.error).toBe('string')
    expect(requests).toHaveLength(0)
    expect(transcriptRoles(run.transcriptFile!, spec.childId)).toEqual([])
    // 直播开了头就失败（runStart → settled）：过程页收到 run.started 与 run.failed(error)，没有输入气泡
    expect(eventTypes(events)).toEqual(['runStart', 'settled'])
    expect(activation.finish()).toMatchObject({ stopReason: 'error', turns: 0 })
  })
})

describe('SessionChildBridge · fork 与续聊', () => {
  it('fork：继承父转录最后一个完整回合之前的对话，在途回合不进子会话', async () => {
    script.push({ text: '之前的回答' })
    const parentPi = await context.ensurePiSession(parent)
    await parentPi.prompt('之前的问题', { expandPromptTemplates: false })
    // 父转录里的在途回合：助手声明了工具调用，还没有结果
    const template = parentPi.sessionManager.getBranch().find((entry) => entry.type === 'message' && entry.message.role === 'assistant')!
    if (template.type !== 'message' || template.message.role !== 'assistant') throw new Error('缺少真实助手夹具')
    parentPi.sessionManager.appendMessage({ ...template.message, content: [{ type: 'toolCall', id: 'dangling-1', name: 'read', arguments: { path: 'x' } }] })

    script.push({ text: '基于继承的上下文作答' })
    const spec = makeSpec({ fork: true, prompt: '[来自智能体 main 的消息]\n接着刚才的结论往下做' })
    const { run } = await drive(spec)
    expect((await run.done).delivered).toBe(true)
    expect(dialog(requests[1])).toEqual(['之前的问题', '之前的回答', spec.prompt])
    expect(JSON.stringify(requests[1])).not.toContain('dangling-1')
    expect(systemText(requests[1])).toContain('这个会话从启动你的会话分叉而来')
    expect(transcriptRoles(run.transcriptFile!, spec.childId)).toEqual(['user', 'assistant', 'user', 'assistant'])
  })

  it('没有完整回合时不 fork：全新上下文', async () => {
    script.push({ text: '答' })
    const spec = makeSpec({ fork: true })
    const { run } = await drive(spec)
    await run.done
    expect(dialog(requests[0])).toEqual([spec.prompt])
    expect(systemText(requests[0])).not.toContain('从启动你的会话分叉而来')
  })

  it('续聊：第二次激活打开同一转录并带着上一轮对话；fork 标记被忽略', async () => {
    script.push({ text: '第一次的答复' }, { text: '续答' })
    const spec = makeSpec()
    const first = await drive(spec)
    await first.run.done
    const second = await drive(makeSpec({ childId: spec.childId, prompt: '[来自智能体 main 的消息]\n再补充一点', fork: true, origin: { ...spec.origin, activationSeq: 2 } }))
    await second.run.done
    expect(second.run.transcriptFile).toBe(first.run.transcriptFile)
    expect(dialog(requests[1])).toEqual([spec.prompt, '第一次的答复', '[来自智能体 main 的消息]\n再补充一点'])
    expect(readdirSync(dirname(first.run.transcriptFile!))).toHaveLength(1)
  })
})

describe('SessionChildBridge · 审批与提问上浮', () => {
  it('工具调用上浮父会话裁决，带来源与本次生效档位；父会话中途调严即时生效', async () => {
    decideApproval.mockImplementationOnce(() => {
      // 第一次裁决之后，用户把父会话从 auto 调严到 ask
      parent.summary.permissionMode = 'ask'
      return Promise.resolve({ block: true, reason: '用户拒绝了这次执行' })
    })
    script.push(
      { calls: [{ name: 'bash', args: { command: 'echo hi' } }] },
      { calls: [{ name: 'bash', args: { command: 'echo again' } }] },
      { text: '完成' }
    )
    parent.summary.permissionMode = 'auto'
    const spec = makeSpec()
    const { events, run } = await drive(spec)
    await run.done

    expect(decideApproval).toHaveBeenCalledTimes(2)
    const [first, second] = decideApproval.mock.calls
    expect(first[0]).toBe(parent)
    expect(first.slice(1, 4)).toEqual(['bash', 'call-0', { command: 'echo hi' }])
    expect(first[5]).toEqual({ origin: spec.origin, mode: 'auto', planOnly: false, changeTurn: spec.changeTurn })
    expect(second[0]).toBe(parent)
    expect(second.slice(1, 4)).toEqual(['bash', 'call-1', { command: 'echo again' }])
    expect(second[5]).toEqual({ origin: spec.origin, mode: 'ask', planOnly: false, changeTurn: spec.changeTurn })
    // auto 档自动放行不算等待；挂到用户面板的那一次才有起止事件（bash 的流式输出是 toolProgress）
    expect(eventTypes(events, 'textDelta', 'toolStart', 'toolEnd', 'toolProgress', 'turnStart', 'turnEnd')).toEqual(['runStart', 'inputDelivered', 'interactionStart', 'interactionEnd', 'settled'])
    // 拒绝的原因进模型可见的工具结果，子会话据此调整
    expect(JSON.stringify(requests[1])).toContain('用户拒绝了这次执行')
    const ends = events.filter((event) => event.type === 'toolEnd')
    expect(ends[0]).toMatchObject({ name: 'bash', isError: true })
    expect(ends[1]).toMatchObject({ name: 'bash', isError: false })
  })

  it('定义声明的档位只能收紧：父会话 auto、定义 ask，裁决按 ask', async () => {
    parent.summary.permissionMode = 'auto'
    script.push({ calls: [{ name: 'bash', args: { command: 'echo hi' } }] }, { text: '完成' })
    const spec = makeSpec({ definition: { ...general, permissionMode: 'ask' } })
    const { run } = await drive(spec)
    await run.done
    expect(decideApproval.mock.calls[0][5]).toEqual({ origin: spec.origin, mode: 'ask', planOnly: false, changeTurn: spec.changeTurn })
  })

  it('ask_user 上浮父会话的提问面板，答案回到子会话的工具结果', async () => {
    askUser.mockResolvedValue({ answers: ['用方案 A'] })
    const questions = [{ question: '用方案 A 还是 B？', header: '方案', options: [{ label: '方案 A', description: '稳' }, { label: '方案 B', description: '快' }] }]
    script.push({ calls: [{ name: 'ask_user', args: { questions } }] }, { text: '按方案 A 执行' })
    const spec = makeSpec()
    const { events, run } = await drive(spec)
    await run.done
    expect(askUser).toHaveBeenCalledTimes(1)
    expect(askUser.mock.calls[0][0]).toBe(parent)
    expect(askUser.mock.calls[0][1]).toEqual(questions)
    expect(askUser.mock.calls[0][3]).toEqual(spec.origin)
    expect(JSON.stringify(requests[1])).toContain('用方案 A')
    expect(eventTypes(events, 'textDelta', 'toolStart', 'toolEnd', 'turnStart', 'turnEnd')).toEqual(['runStart', 'inputDelivered', 'interactionStart', 'interactionEnd', 'settled'])
  })
})

describe('SessionChildBridge · 对话内 HTML 可视化', () => {
  const PAGE = '<!doctype html><html lang="zh-CN"><body><h1>子会话的图</h1></body></html>'
  const publish = (): { name: string; args: object } => ({ name: HTML_RENDER_TOOL_NAME, args: { html: PAGE, title: '子会话的图' } })
  const toolEnd = (events: ChildEvent[]): Extract<ChildEvent, { type: 'toolEnd' }> => {
    const event = events.find((item) => item.type === 'toolEnd')
    if (event?.type !== 'toolEnd') throw new Error('缺少 toolEnd 事件')
    return event
  }
  /** hostRoot 下已发布的快照（以元数据文件计） */
  const snapshots = (): string[] => {
    const dir = join(hostRoot, 'html-renders')
    return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('metadata.json')) : []
  }
  /** 父会话的工具面里有两个可视化工具（产品里由桌面壳在位时的装配给出）：子会话的工具面据此求交 */
  const parentHtmlFace = (): void => {
    const names = parentPi.getActiveToolNames.bind(parentPi)
    vi.spyOn(parentPi, 'getActiveToolNames').mockImplementation(() => [...names(), HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME])
  }
  /** owner 的存储是真实的，只有桌面执行器是替身；holdMeasures 把测量请求扣住，等测试放行。 */
  const attachHtmlRenders = (options: { enabled?: boolean; holdMeasures?: boolean } = {}): { service: HtmlRenderService; pendingMeasures: () => number; releaseMeasures: () => void } => {
    const held: Array<() => void> = []
    const wired = new HtmlRenderBridge((method, value) => {
      if (method !== 'html.measure.request') return
      const { requestId } = value as { requestId: string }
      const answer = (): void => { wired.acceptMeasure({ requestId, heights: [[728, 430]] }) }
      if (options.holdMeasures === true) held.push(answer)
      else answer()
    }, options.enabled ?? true)
    const unused = (): Promise<never> => Promise.reject(new Error('本册不走文件来源'))
    const service = new HtmlRenderService({
      hostRoot, libraries: HtmlRenderLibraryCatalog.empty, bridge: wired,
      files: { registerSourcePath: unused, registerDependency: unused, readChunk: unused, release: () => {} },
      requireSession: () => {}, hasReference: () => true, idle: () => true
    })
    Object.assign(context, { htmlRenders: service })
    parentHtmlFace()
    return { service, pendingMeasures: () => held.length, releaseMeasures: () => { for (const answer of held.splice(0)) answer() } }
  }

  it('子会话用自己的工具实例发布：快照归父会话的树、生产者是子会话；引用在子转录提交之后才随 toolEnd 放出', async () => {
    const { service } = attachHtmlRenders()
    script.push({ calls: [publish()] }, { text: '图已发布' })
    const spec = makeSpec()
    // toolEnd 到达的那一刻，引用必须已经在子转录文件里
    const holder: { file?: string } = {}
    const committedBeforeToolEnd: boolean[] = []
    const { run, events } = await drive(spec, (event) => {
      if (event.type === 'toolEnd' && event.htmlRender !== undefined) {
        committedBeforeToolEnd.push(holder.file !== undefined && existsSync(holder.file) && readFileSync(holder.file, 'utf8').includes(event.htmlRender.renderId))
      }
    })
    holder.file = run.transcriptFile
    expect(await run.done).toEqual({ aborted: false, delivered: true, undelivered: [] })
    const transcript = readFileSync(run.transcriptFile!, 'utf8')
    // 父会话有的，通用子会话才有（html_preview 随之）
    expect(toolNames(requests[0])).toEqual(expect.arrayContaining([HTML_PREVIEW_TOOL_NAME, HTML_RENDER_TOOL_NAME]))
    expect(eventTypes(events, 'textDelta')).toEqual(['runStart', 'turnStart', 'inputDelivered', 'toolStart', 'toolEnd', 'turnEnd', 'turnStart', 'turnEnd', 'settled'])
    const end = toolEnd(events)
    expect(end).toMatchObject({ name: HTML_RENDER_TOOL_NAME, isError: false, htmlRender: { version: 1, title: '子会话的图', height: 430 } })
    expect(committedBeforeToolEnd).toEqual([true])
    // 快照归父会话的树，生产者是子会话；文件来源的身份是父会话加本次激活的改动回合
    const dir = join(hostRoot, 'html-renders', 'v1', 'sessions', parent.summary.id, spec.childId, end.htmlRender!.renderId)
    expect(snapshots()).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'))).toMatchObject({
      rootSessionId: parent.summary.id, producerSessionId: spec.childId, turnId: spec.changeTurn.turnId, title: '子会话的图', height: 430
    })
    expect(transcript).toContain(end.htmlRender!.renderId)
    // 提交已确认：按根会话身份可查看，页面对得上
    expect((await service.acquire({ windowId: 1, docGen: 0, sessionId: parent.summary.id, renderId: end.htmlRender!.renderId })).html).toContain('子会话的图')
  })

  it('工具面求交：只读的探索子智能体拿不到这两个工具，父会话有也不行', async () => {
    attachHtmlRenders()
    script.push({ text: '找到两处' })
    await drive(makeSpec({ definition: explore }))
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(toolNames(requests[0])).toEqual(['find', 'grep', 'ls', 'read'])
  })

  it('没有桌面执行器：父工具面里有名字也不给子会话——不让调用等待不存在的执行器', async () => {
    attachHtmlRenders({ enabled: false })
    script.push({ text: '收到' })
    await drive(makeSpec())
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(toolNames(requests[0])).not.toContain(HTML_RENDER_TOOL_NAME)
    expect(toolNames(requests[0])).not.toContain(HTML_PREVIEW_TOOL_NAME)
  })

  it('提交确认没过（子转录里的结果与发布内容不一致）：toolEnd 按未发布收口，不带引用', async () => {
    const reference = { version: 1 as const, renderId: randomUUID(), title: '对不上的图', sha256: 'a'.repeat(64), height: 480 }
    // owner 的替身：发布成功，但提交确认不过
    const fake = {
      available: true, libraries: HtmlRenderLibraryCatalog.empty,
      stage: () => Promise.resolve(), preview: () => Promise.reject(new Error('本例不预览')),
      settle: () => Promise.resolve({ content: [{ type: 'text' as const, text: '已发布' }], details: { htmlRender: reference } }),
      committed: () => false, finishRun: vi.fn(() => [])
    }
    Object.assign(context, { htmlRenders: fake })
    parentHtmlFace()
    script.push({ calls: [{ name: HTML_RENDER_TOOL_NAME, args: { html: PAGE, title: '对不上的图' } }] }, { text: '结束' })
    const spec = makeSpec()
    const { events, run } = await drive(spec)
    expect(await run.done).toEqual({ aborted: false, delivered: true, undelivered: [] })
    expect(toolEnd(events)).toMatchObject({ name: HTML_RENDER_TOOL_NAME, isError: true, summary: '可视化未发布：转录里的结果与发布内容不一致' })
    expect(toolEnd(events)).not.toHaveProperty('htmlRender')
    // 回合收尾仍按生产者身份清点一遍等提交的引用
    expect(fake.finishRun).toHaveBeenCalledWith(spec.childId)
  })

  it('发布途中被中止：不发布、字节回收，toolEnd 是真实的未发布原因', async () => {
    const { service, pendingMeasures, releaseMeasures } = attachHtmlRenders({ holdMeasures: true })
    script.push({ calls: [publish()] }, { text: '不该出现' })
    const { run, events } = await drive(makeSpec())
    await vi.waitFor(() => expect(pendingMeasures()).toBe(1))
    await run.abort()
    releaseMeasures()
    expect(await run.done).toEqual({ aborted: true, delivered: true, undelivered: [] })
    const end = toolEnd(events)
    expect(end).toMatchObject({ name: HTML_RENDER_TOOL_NAME, isError: true })
    expect(end.summary).toMatch(/^可视化未发布：/)
    expect(end).not.toHaveProperty('htmlRender')
    expect(snapshots()).toEqual([])
    await expect(service.acquire({ windowId: 1, docGen: 0, sessionId: parent.summary.id, renderId: randomUUID() })).rejects.toThrow()
  })
})

describe('SessionChildBridge · 启动前解析与拒绝', () => {
  it.each([
    ['父会话不存在', { parentSessionId: 'missing-parent' }, /父会话不存在/],
    ['定义点名的工具父会话没有', { definition: { ...general, tools: ['read', 'nope'] } }, /不可用：nope/],
    ['定义指定的模型不存在', { definition: { ...general, model: 'no-such-model' } }, /模型不存在：no-such-model/],
    ['模型 id 在多家目录里重名', { definition: { ...general, model: MODEL } }, /重名/],
    ['思考档模型不支持', { definition: { ...general, thoughtLevel: 'high' } }, /不支持思考档 high/]
  ])('%s：拒绝启动、不回落，也不留下子转录', async (_title, overrides, pattern) => {
    await expect(bridge.start(makeSpec(overrides), () => {})).rejects.toThrow(pattern)
    expect(subagentFiles()).toHaveLength(0)
  })

  it.each([
    ['定义写全 provider/id 时按限定名解析', `${PROVIDER}/${MODEL}`, MODEL],
    // 供应商 id 与模型 id 都自带斜杠：按已知供应商前缀切分，两边都不切错
    ['模型 id 自带斜杠时按供应商前缀切分', `${PROVIDER}/${SLASH_MODEL}`, SLASH_MODEL]
  ])('%s', async (_title, reference, expected) => {
    script.push({ text: '收到' })
    const { run } = await drive(makeSpec({ definition: { ...general, model: reference } }))
    await run.done
    expect(requests[0].model).toBe(expected)
  })
})

describe('SessionChildBridge · 工作区指令单源与多根', () => {
  it('主会话禁用 pi 上下文扫描，AGENTS.md 在真实请求里只注入一次', async () => {
    expect(parentPi.resourceLoader.getAgentsFiles().agentsFiles).toEqual([])
    script.push({ text: '主回复' })
    await parentPi.prompt('核对主会话系统提示词')
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const system = systemText(requests[0])
    expect(system.split(AGENTS_MARKER)).toHaveLength(2)
    expect(system).toContain('<workspace_instructions')
    expect(system).not.toContain('<project_context>')
  })

  it('多绑定根时按 injectAgentsMd 控制是否注入全部绑定根（非仅主根 cwd）的规则文件', async () => {
    const ws2 = join(root, 'ws2')
    mkdirSync(ws2)
    const secondMarker = '第二绑定根规则标记-WS2'
    writeFileSync(join(ws2, 'CLAUDE.md'), `# 次根规则\n${secondMarker}\n`, 'utf-8')
    parent.workspace = { cwd: ws, roots: [ws, ws2] }

    script.push({ text: '通用完成' }, { text: '探索完成' })
    const gen = await drive(makeSpec())
    await gen.run.done
    const exp = await drive(makeSpec({ definition: explore }))
    await exp.run.done

    const genSystem = systemText(requests[0])
    expect(genSystem.split(AGENTS_MARKER)).toHaveLength(2)
    expect(genSystem.split(secondMarker)).toHaveLength(2)
    expect(genSystem).toContain(`工作区指令（${ws} 的 AGENTS.md）`)
    expect(genSystem).toContain(`工作区指令（${ws2} 的 CLAUDE.md）`)
    expect(genSystem).not.toContain('<project_context>')

    const expSystem = systemText(requests[1])
    expect(expSystem).not.toContain(AGENTS_MARKER)
    expect(expSystem).not.toContain(secondMarker)
    expect(expSystem).not.toContain('<workspace_instructions')
    expect(expSystem).not.toContain('<project_context>')
  })
})
