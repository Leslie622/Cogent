/**
 * 对话内 HTML 可视化的完整链路（docs/计划/对话内HTML可视化实现.md §10「完整链路」）：真构建 Host + pi 工具循环，
 * 只在两处造假——模型端点（OpenAI chat.completions 流）与桌面执行器（Host 经 stdio 发出的预览/测量请求）。
 * - 主会话：预览的截图真的进了模型的下一次请求 → 发布 → 引用随 tool.completed 到达、写进转录 → 查看只认归属；
 *   文件来源走真实的来源授权；Host 重启后引用仍在、可查看，启动对账回收孤儿目录与没有转录引用的快照，
 *   迟到的执行器回执不认；
 * - 压缩：发布回合被摘要后只剩在转录里，历史仍带着引用，重启对账不回收；
 * - 子会话：子会话用自己的工具实例发布，引用经过程直播到达，快照归根会话的树、按根会话身份可查看，
 *   别的会话树拿同一个引用来申请被拒；
 * - 删除：删父会话连带整棵树的页面回收，迟到的查看不复活。
 */
import { createServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ChatMessage, HtmlRenderLease, HtmlRenderReference, SessionSummary, SubagentState } from '../../src/protocol'
import { chunk, closeLoopback, initEngine, makeTempDir, removeDir, sleep, sse, startEngine, type EngineEventFrame, type EngineHandle } from './_support/harness'

interface WireMessage {
  role?: string
  content?: unknown
  tool_calls?: Array<{ function?: { name?: string } }>
}
interface WireRequest {
  messages?: WireMessage[]
  tools?: Array<{ function: { name: string } }>
}
type PreviewRequest = { requestId: string; html: string; width?: number }

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '')).join('')
      : ''
const USAGE = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
/** 一像素 PNG：预览执行器回给 Host 的截图 */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PAGE = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><h1>季度销量</h1><p>一季度 120</p></body></html>'
const CHILD_PAGE = '<!doctype html><html lang="zh-CN"><body><h2>子会话图表</h2></body></html>'
/** 垫料回合的字符数（两轮约五万 token：从尾累计跨过保留窗口，切点落在它们之前） */
const FILL_CHARS = 100_000
const calls = (name: string, args: object): { name: string; args: object } => ({ name, args })

/** 垫料回合不报用量（传 null）：报了数，上下文估算会锚在它上面 */
function reply(res: ServerResponse, content: string, usage: typeof USAGE | null = USAGE): void {
  if (res.destroyed) return
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(sse(chunk({ role: 'assistant', content })))
  res.write(sse(chunk({}, 'stop', usage === null ? {} : { usage })))
  res.end('data: [DONE]\n\n')
}
let callSeq = 0
function toolCalls(res: ServerResponse, list: Array<{ name: string; args: object }>): void {
  if (res.destroyed) return
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(sse(chunk({
    role: 'assistant',
    tool_calls: list.map((call, index) => ({ index, id: `call-${++callSeq}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }))
  })))
  res.write(sse(chunk({}, 'tool_calls', { usage: USAGE })))
  res.end('data: [DONE]\n\n')
}

/** 每一次模型请求的原文：按原文核「截图真的送到了模型」 */
const requests: string[] = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (part: Buffer) => { raw += part.toString() })
  req.on('end', () => {
    const request = JSON.parse(raw) as WireRequest
    const messages = request.messages ?? []
    requests.push(raw)
    const system = messages.filter((message) => message.role === 'system').map((message) => textOf(message.content)).join('\n')
    // 已经走过的工具轮数：同一会话的请求序 = 步序，串行驱动确定
    const rounds = messages.filter((message) => message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0).length
    // 本轮用户说的话：同一会话里的垫料与追问靠它分流（压缩之后 rounds 归零，不能只看轮数）
    const lastUser = textOf([...messages].reverse().find((message) => message.role === 'user')?.content)
    // pi 的摘要请求（手动压缩起）：末条 user 带它的固定指令文本
    if (lastUser.includes('conversation to summarize') || lastUser.includes('NEW conversation messages')) { reply(res, 'SUMMARY-MARK 已摘要'); return }
    // 子会话的系统提示写明「你由智能体 main 委派」（buildChildSystemPrompt）：它用自己的工具实例发布一个页面
    if (system.includes('你由智能体 main 委派')) {
      if (rounds === 0) { toolCalls(res, [calls('html_render', { html: CHILD_PAGE, title: '子会话图表' })]); return }
      reply(res, 'CHILD-DONE')
      return
    }
    // 辅助请求（标题一类）不带工具，也不吃脚本
    if (request.tools === undefined) { reply(res, 'ok'); return }
    const firstUser = textOf(messages.find((message) => message.role === 'user')?.content)
    if (firstUser.includes('CASE-MAIN')) {
      if (rounds === 0) { toolCalls(res, [calls('html_preview', { html: PAGE })]); return }
      if (rounds === 1) { toolCalls(res, [calls('html_render', { html: PAGE, title: '季度销量' })]); return }
      reply(res, '已经发布')
      return
    }
    // CASE-PATH：文件来源。工作区里的文件发布得成，工作区外的那份按来源授权被拒
    if (firstUser.includes('CASE-PATH')) {
      if (rounds === 0) { toolCalls(res, [calls('html_render', { path: 'chart.html', title: '文件页面' })]); return }
      if (rounds === 1) { toolCalls(res, [calls('html_render', { path: join(OUTSIDE, 'secret.html'), title: '界外页面' })]); return }
      reply(res, '文件来源试完了')
      return
    }
    // CASE-COMPACT：先发布一个页面，再垫两大轮把它推出保留窗口；手动压缩后它只剩在转录里
    if (firstUser.includes('CASE-COMPACT')) {
      if (lastUser.startsWith('CASE-COMPACT') && rounds === 0) { toolCalls(res, [calls('html_render', { html: PAGE, title: '压缩前的页面' })]); return }
      reply(res, lastUser.startsWith('FILL') ? 'f'.repeat(FILL_CHARS) : '好的', lastUser.startsWith('FILL') ? null : USAGE)
      return
    }
    if (firstUser.includes('CASE-CHILD')) {
      // 派出一个子会话，父回合先结束；结算起的合成回合另有一次请求
      if (rounds === 0) { toolCalls(res, [calls('subagent', { description: '让子会话出一张图', prompt: 'PUBLISH-CHILD 画一张图', name: 'publisher' })]); return }
      reply(res, textOf(messages.at(-1)?.content).startsWith('[cogent:subagent]') ? '子会话的图已收到' : '已经派出')
      return
    }
    reply(res, '只说一句话')
  })
})

// ———— 假执行器：Host 经 stdio 发来预览/测量请求，这里按 Host 冻结的页面回执 ————

const previews: PreviewRequest[] = []
const measures: string[] = []
const answered = new Set<EngineEventFrame>()
let poller: ReturnType<typeof setInterval> | undefined
function serveExecutor(): void {
  for (const event of engine.events) {
    if (answered.has(event)) continue
    if (event.method === 'html.preview.request') {
      answered.add(event)
      const request = event.params as PreviewRequest
      previews.push(request)
      void engine.send('html.preview.result', { requestId: request.requestId, pngBase64: PNG, width: request.width ?? 728, contentHeight: 640, capturedTop: 0, capturedHeight: 640, console: [] }).catch(() => {})
      return
    }
    if (event.method === 'html.measure.request') {
      answered.add(event)
      const { requestId } = event.params as { requestId: string }
      measures.push(requestId)
      void engine.send('html.measure.result', { requestId, heights: [[320, 912], [375, 880], [728, 640], [1024, 620]] }).catch(() => {})
      return
    }
  }
}

// ———— 引擎驱动 ————

const home = makeTempDir('cogent-html-render-home-')
/** 桌面用户数据目录：它在位 Host 才声明两个可视化工具（同产品：只有桌面壳带执行器） */
const desktop = makeTempDir('cogent-html-render-desktop-')
const ws = makeTempDir('cogent-html-render-ws-')
const OUTSIDE = makeTempDir('cogent-html-render-outside-')
const DESKTOP = { COGENT_DESKTOP_USER_DATA: desktop }
let engine: EngineHandle
let port = 0

async function setup(): Promise<void> {
  await initEngine(engine, { client: 'html-render-test', providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: [], modelDefs: [{ id: 'mock', reasoning: false, input: ['text', 'image'], contextWindow: 128000, maxTokens: 32768 }] }] })
}
async function create(): Promise<string> {
  const { result } = await engine.send<SessionSummary>('session.create', { cwd: ws, permissionMode: 'auto' })
  return result!.id
}
async function restart(): Promise<void> {
  await engine.stop()
  engine = startEngine(home, DESKTOP)
  await setup()
}
async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等到超时：${what}`)
    await sleep(50)
  }
}
/** 一个会话树里已发布的快照（以元数据文件计） */
function snapshotsOf(rootSessionId: string): string[] {
  const tree = join(home, 'html-renders', 'v1', 'sessions', rootSessionId)
  if (!existsSync(tree)) return []
  return readdirSync(tree, { recursive: true }).filter((name) => String(name).endsWith('metadata.json')).map(String)
}
/**
 * 发布后、转录提交前崩溃留下的快照：元数据完好、字节齐全，但没有任何转录提到它。
 * 复制这棵树里主会话自己那份真快照，只换成新的 ID。
 */
function plantUncommitted(sid: string): string {
  const tree = join(home, 'html-renders', 'v1', 'sessions', sid, sid)
  const source = existsSync(tree) ? readdirSync(tree, { recursive: true }).find((name) => String(name).endsWith('metadata.json')) : undefined
  if (source === undefined) throw new Error('这棵树里没有可复制的快照')
  const from = join(tree, String(source))
  const dir = join(tree, randomUUID())
  mkdirSync(dir, { recursive: true })
  const meta = JSON.parse(readFileSync(from, 'utf8')) as { renderId: string }
  writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ ...meta, renderId: basename(dir) }))
  copyFileSync(join(dirname(from), 'document.html'), join(dir, 'document.html'))
  return dir
}
/**
 * 重启并等启动对账跑完。对账跑完没有对外信号：同树里先放一份上面那种快照，它被回收说明引用集合已经算完；
 * 再留一拍让扫描收尾——仍被引用的那份这时候没有任何租约护着，只凭转录活着。
 */
async function restartSettled(sid: string): Promise<void> {
  const stray = plantUncommitted(sid)
  await restart()
  await until(() => !existsSync(stray), '启动对账回收没有转录引用的快照')
  await sleep(1_000)
}
/** 最后一次带工具的模型请求：标题一类的辅助请求不带工具，会把真正的回合请求挤出末位 */
function lastToolRequest(): string {
  for (let index = requests.length - 1; index >= 0; index--) {
    const raw = requests[index]
    if ((JSON.parse(raw) as WireRequest).tools !== undefined) return raw
  }
  throw new Error('还没有带工具的模型请求')
}
const htmlRenderOf = (params: unknown): HtmlRenderReference | undefined => (params as { htmlRender?: HtmlRenderReference }).htmlRender
/** 结算回合的来源挂在 run.started 上（run.completed 的帧本身不带 origin，同 tests/integration/subagents.test.ts） */
const originOf = (params: unknown): unknown => (params as { origin?: unknown }).origin
const acquire = (sessionId: string, renderId: string) => engine.send<HtmlRenderLease>('htmlRenders.acquire', { windowId: 1, docGen: 0, sessionId, renderId })

async function rewindToFirstInput(sessionId: string): Promise<void> {
  const history = await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId })
  const entryId = history.result?.messages.find((message) => message.role === 'user')?.sources?.[0]?.id
  expect(entryId).toBeTypeOf('string')
  expect((await engine.send('session.rewind', { sessionId, entryId })).error).toBeUndefined()
}

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  port = (server.address() as { port: number }).port
  writeFileSync(join(ws, 'chart.html'), PAGE)
  writeFileSync(join(OUTSIDE, 'secret.html'), '<!doctype html><html><body><h1>工作区之外</h1></body></html>')
  engine = startEngine(home, DESKTOP)
  await setup()
  poller = setInterval(serveExecutor, 15)
})
afterAll(async () => {
  if (poller !== undefined) clearInterval(poller)
  await engine.stop()
  await closeLoopback(server)
  for (const dir of [home, desktop, ws, OUTSIDE]) removeDir(dir)
})

describe('对话内 HTML 可视化完整链路', () => {
  it('带着桌面执行器的 Host 向模型声明这两个工具；没有桌面执行器时两个都不声明', async () => {
    // 正在跑的这一代带着桌面目录：模型面有这两个工具（与桌面产品一致）
    const sid = await create()
    const count = requests.length
    await engine.send('agent.submit', { sessionId: sid, text: '只说一句话', model: 'mock' })
    await engine.waitEvent('run.completed', (params) => params.sessionId === sid, 30_000)
    const tools = (JSON.parse(requests[count]) as WireRequest).tools?.map((tool) => tool.function.name) ?? []
    expect(tools).toEqual(expect.arrayContaining(['html_preview', 'html_render']))
    // 无壳 Host（MCP、HTTP 一类的外部客户端）：不让调用等待不存在的执行器
    await engine.stop()
    engine = startEngine(home)
    await setup()
    const bare = await create()
    const again = requests.length
    await engine.send('agent.submit', { sessionId: bare, text: '只说一句话', model: 'mock' })
    await engine.waitEvent('run.completed', (params) => params.sessionId === bare, 30_000)
    const shellLess = (JSON.parse(requests[again]) as WireRequest).tools?.map((tool) => tool.function.name) ?? []
    expect(shellLess).not.toContain('html_preview')
    expect(shellLess).not.toContain('html_render')
    await restart()
  })

  it('主会话：预览截图真的送到模型 → 发布 → 引用到达并写进转录 → 查看只认归属 → 重启对账只留仍被引用的，孤儿与无引用的回收', async () => {
    const sid = await create()
    const other = await create()
    const before = requests.length
    await engine.send('agent.submit', { sessionId: sid, text: 'CASE-MAIN 画一张销量图', model: 'mock' })
    const published = await engine.waitEvent('tool.completed', (params) => params.sessionId === sid && htmlRenderOf(params) !== undefined, 60_000)
    await engine.waitEvent('run.completed', (params) => params.sessionId === sid, 60_000)
    // 预览 → 发布 → 收尾：三次模型请求
    expect(requests.length - before).toBe(3)
    // 执行器收到的是冻结后的自包含页面（已注入主题样式表与桥接脚本），不是模型给的原文
    expect(previews).toHaveLength(1)
    expect(previews[0].html).toContain('id="cogent-theme"')
    expect(previews[0].width).toBe(728)
    // 截图真的进了模型的下一次请求：是 PNG 字节，不是只停在工具返回值里
    const afterPreview = requests[before + 1]
    expect(afterPreview).toContain('视口 728px')
    const dataUrl = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(afterPreview)
    expect(dataUrl).not.toBeNull()
    expect(Buffer.from(dataUrl![1], 'base64').subarray(0, 8)).toEqual(PNG_SIGNATURE)
    // 发布：引用随 tool.completed 到达，带着调用内多宽测量的结果
    const reference = htmlRenderOf(published.params)!
    expect(published.params.isError).toBe(false)
    expect(reference).toMatchObject({ version: 1, title: '季度销量', height: 640 })
    expect(reference.heights).toEqual([[320, 912], [375, 880], [728, 640], [1024, 620]])
    expect(reference.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(measures).toHaveLength(1)
    // 转录里有了它；回执不把页面回灌进模型上下文
    const history = await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId: sid })
    expect(JSON.stringify(history.result)).toContain(reference.renderId)
    expect(requests[before + 2]).not.toContain('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">')
    // 查看：只认归属。别的会话拿同一个引用来申请，被拒
    const lease = await acquire(sid, reference.renderId)
    expect(lease.error).toBeUndefined()
    expect(lease.result!.html).toContain('<h1>季度销量</h1>')
    expect(lease.result!).toMatchObject({ renderId: reference.renderId, title: '季度销量', sha256: reference.sha256, height: 640 })
    const stranger = await acquire(other, reference.renderId)
    expect(stranger.error?.message).toContain('该可视化不属于此会话')
    // 发布中途崩溃留下的孤儿目录（没有元数据，从来没有发出过引用）
    const orphan = join(home, 'html-renders', 'v1', 'sessions', sid, sid, randomUUID())
    mkdirSync(orphan, { recursive: true })
    writeFileSync(join(orphan, 'document.html'), '<p>half</p>')
    // 重启：内存态清空，凭持久引用对账。孤儿目录与没有转录引用的快照回收，真发布的那份只凭转录活着
    await restartSettled(sid)
    expect(existsSync(orphan)).toBe(false)
    expect(snapshotsOf(sid)).toHaveLength(1)
    const again = await acquire(sid, reference.renderId)
    expect(again.error).toBeUndefined()
    expect(again.result!.sha256).toBe(reference.sha256)
    const historyAgain = await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId: sid })
    expect(JSON.stringify(historyAgain.result)).toContain(reference.renderId)
    const strangerAgain = await acquire(other, reference.renderId)
    expect(strangerAgain.error?.message).toContain('该可视化不属于此会话')
    // 重启前的租约不属于这一代：迟到的释放不认，也不影响新的查看
    expect((await engine.send('htmlRenders.release', { leaseId: lease.result!.leaseId })).error).toBeUndefined()
    expect((await acquire(sid, reference.renderId)).error).toBeUndefined()
    // 迟到的执行器回执：请求早已结束，或压根没有这个请求——不认，也不算错误
    for (const [method, result] of [['html.preview.result', {}], ['html.measure.result', { heights: [] }]] as const) {
      const late = await engine.send<{ accepted: boolean }>(method, { requestId: randomUUID(), ...result })
      expect(late.error).toBeUndefined()
      expect(late.result?.accepted).toBe(false)
    }
    await rewindToFirstInput(sid)
    expect((await acquire(sid, reference.renderId)).error?.message).toContain('该可视化不属于此会话')
    expect(snapshotsOf(sid)).toHaveLength(1)
  })

  it('文件来源走真实的来源授权：工作区里的文件发布得成，工作区之外的按原文路径被拒且不发布', async () => {
    const sid = await create()
    await engine.send('agent.submit', { sessionId: sid, text: 'CASE-PATH 从文件发布', model: 'mock' })
    await engine.waitEvent('run.completed', (params) => params.sessionId === sid, 60_000)
    const completed = engine.events.filter((event) => event.method === 'tool.completed' && event.params.sessionId === sid)
    expect(completed).toHaveLength(2)
    const [inside, outside] = completed
    expect(inside.params.isError).toBe(false)
    expect(htmlRenderOf(inside.params)?.title).toBe('文件页面')
    expect(outside.params.isError).toBe(true)
    expect(htmlRenderOf(outside.params)).toBeUndefined()
    expect(outside.params.summary).toContain('secret.html')
    expect(snapshotsOf(sid)).toHaveLength(1)
  })

  it('子会话自己发布：引用经过程直播到达，按根会话身份可查看、别的会话被拒；删父会话连带整棵树的页面回收，迟到的查看不复活', async () => {
    const parent = await create()
    const other = await create()
    await engine.send('agent.submit', { sessionId: parent, text: 'CASE-CHILD 让子会话出一张图', model: 'mock' })
    // 父回合先结束（派出后交代）；子会话的完成经过程直播到达
    await engine.waitEvent('run.completed', (params) => params.sessionId === parent, 60_000)
    const stream = (params: unknown): { method: string; params?: { htmlRender?: HtmlRenderReference } } => (params as { event: { method: string; params?: { htmlRender?: HtmlRenderReference } } }).event
    const published = await engine.waitEvent('subagents.stream', (params) => params.sessionId === parent && stream(params).method === 'tool.completed' && stream(params).params?.htmlRender !== undefined, 90_000)
    const childId = (published.params as { subagentId: string }).subagentId
    const reference = stream(published.params).params!.htmlRender!
    expect(reference.title).toBe('子会话图表')
    // 子会话收尾后父会话起一个带 origin 的结算回合；等它跑完再去删，删除面对的是一棵静止的树
    const settled = await engine.waitEvent('run.started', (params) => params.sessionId === parent && originOf(params) !== undefined, 90_000)
    expect(settled.params.origin).toMatchObject({ kind: 'subagent', names: ['publisher'], status: 'completed' })
    await engine.waitEvent('run.completed', (params) => params.sessionId === parent, 30_000)
    const children = (await engine.send<{ subagents: SubagentState[] }>('session.subagents', { sessionId: parent })).result!.subagents
    expect(children.map((child) => [child.id, child.name, child.status])).toEqual([[childId, 'publisher', 'completed']])
    // 过程页的历史投影里也有它
    const childHistory = await engine.send<{ messages: ChatMessage[] }>('session.subagentMessages', { sessionId: parent, subagentId: childId })
    expect(JSON.stringify(childHistory.result)).toContain(reference.renderId)
    // 快照归父会话的树，按根会话身份查看（过程页的身份就是它：TurnGroup 拿的是 tab.sessionId）；
    // 子会话不是独立的查看身份，会话树之外的更不行
    const lease = await acquire(parent, reference.renderId)
    expect(lease.error).toBeUndefined()
    expect(lease.result!.html).toContain('子会话图表')
    expect((await acquire(childId, reference.renderId)).error?.message).toContain('会话不存在')
    expect((await acquire(other, reference.renderId)).error?.message).toContain('该可视化不属于此会话')
    expect(snapshotsOf(parent)).toHaveLength(1)
    expect(snapshotsOf(childId)).toHaveLength(0)
    // 回退移除子会话目录记录后，保留的诊断转录也不能签发新租约。
    await rewindToFirstInput(parent)
    expect((await acquire(parent, reference.renderId)).error?.message).toContain('该可视化不属于此会话')
    // 删父会话：子会话与它的页面一起回收；之后拿旧的引用来查看不复活
    const removed = await engine.send('session.delete', { sessionId: parent })
    expect(removed.error).toBeUndefined()
    await until(() => snapshotsOf(parent).length === 0, '删除会话后回收它的页面')
    expect((await acquire(childId, reference.renderId)).error).toBeDefined()
    expect((await acquire(parent, reference.renderId)).error).toBeDefined()
  })

  it('压缩不丢引用：发布回合被摘要后只剩在转录里，历史仍带着它，重启对账不回收，页面照常可看', async () => {
    const sid = await create()
    await engine.send('agent.submit', { sessionId: sid, text: 'CASE-COMPACT 先出一张图', model: 'mock' })
    const published = await engine.waitEvent('tool.completed', (params) => params.sessionId === sid && htmlRenderOf(params) !== undefined, 60_000)
    await engine.waitEvent('run.completed', (params) => params.sessionId === sid, 60_000)
    const reference = htmlRenderOf(published.params)!
    // 垫两大轮：从尾累计跨过保留窗口，切点落在发布回合之后，它整轮进被摘要区
    for (let round = 1; round <= 2; round++) {
      await engine.send('agent.submit', { sessionId: sid, text: `FILL ${round}`, model: 'mock' })
      await engine.waitEvent('run.completed', (params) => params.sessionId === sid, 60_000)
    }
    expect(lastToolRequest()).toContain('已发布，会显示在对话里')
    const compacted = await engine.send<{ tokensBefore: number; tokensAfter: number }>('session.compact', { sessionId: sid })
    expect(compacted.error).toBeUndefined()
    const done = await engine.waitEvent('compaction.completed', (params) => params.sessionId === sid, 30_000)
    expect(done.params).toMatchObject({ reason: 'manual' })
    // 再问一句：模型的上下文里，发布回合的工具结果已经换成了摘要
    await engine.send('agent.submit', { sessionId: sid, text: '压缩之后', model: 'mock' })
    await engine.waitEvent('run.completed', (params) => params.sessionId === sid, 60_000)
    const after = lastToolRequest()
    expect(after).toContain('SUMMARY-MARK')
    expect(after).not.toContain('已发布，会显示在对话里')
    // 引用只认转录全文：历史投影仍带着它（界面上的块不因压缩消失），页面照常可看
    const history = await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId: sid })
    expect(JSON.stringify(history.result)).toContain(reference.renderId)
    expect((await acquire(sid, reference.renderId)).error).toBeUndefined()
    // 重启对账按转录全文核引用：被摘要的条目还在文件里，页面不回收
    await restartSettled(sid)
    expect(snapshotsOf(sid)).toHaveLength(1)
    expect((await acquire(sid, reference.renderId)).error).toBeUndefined()
    const historyAgain = await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId: sid })
    expect(JSON.stringify(historyAgain.result)).toContain(reference.renderId)
  })
})
