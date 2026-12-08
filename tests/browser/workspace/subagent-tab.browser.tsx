/**
 * 子会话过程页真渲染夹具（子会话座）：独立内存，不连接用户 Host。内容经真实的直播转译
 * （consumeSubagentStream）落进子会话自己的会话桶，覆盖直播中、终态、失败与回查种子四种相位；
 * 面板宽度与主题由验收脚本驱动（scripts/probes/check-subagent-tab-electron.mjs）。
 * jsdom 不提供实际裁切、槽宽或换行证据——正文列宽按容器单位算，面板挂在主页容器之外时
 * 列宽按视口解析、比面板还宽，这种溢出只能在这里验。
 */
import { createRoot } from 'react-dom/client'
import { SubagentTab } from '@/features/workspace/SubagentTab'
import { consumeSubagentStream } from '@/stores/chat/subagent-stream'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'
import type { ChatMessage, EngineEvent, SubagentState } from '@/env.d'
import '@/globals.css'

const PARENT = 'parent-layout'
const CHILD = 'child-layout'
/** 本次激活的改动回合 id：直播的 runId 与输入气泡的 messageId 都从它派生 */
const RUN = 'sub-child-layout-2'
const now = Date.now()
const cwd = 'D:\\Desktop\\Cogent-subagent-complete'
const fileContext = (userEntryId: string): ChatMessage['fileContext'] => ({ version: 1, turnId: `turn-${userEntryId}`, userEntryId, cwd, roots: [cwd], platform: 'win32' })

type StreamEvent = Extract<EngineEvent, { method: 'subagents.stream' }>['params']['event']
type Phase = 'live' | 'done' | 'failed' | 'seeded'

const TASK = '[来自智能体 main 的消息]\n梳理 src/host/runtime/subagents 下的事件流：service.ts 的 onChildEvent 收到哪些 ChildEvent，各自改了哪些账本。给出文件与行号。'
const STEER = '[来自智能体 main 的消息]\n再对一下 tests/host/runtime/subagents/service.test.ts 的用例清单：每种 ChildEvent 都有断言吗？缺的补上。'
const REPORT = [
  '## 事件流与账本',
  '',
  '`onChildEvent` 是唯一漏斗（`src/host/runtime/subagents/service.ts`），按事件分三本账：',
  '',
  '- **运行账**：`runStart` 置运行位、发 `run.started`，`turnEnd` 推进轮次计数；',
  '- **活动账**：`toolStart` / `toolProgress` / `toolEnd` 写入实时镜像 `subagents.activity`，`thinkingDelta` 与正文增量喂前台看门狗；',
  '- **结算账**：`settled` 触发 `settle()`，发终态并附权威转录。',
  '',
  '| 事件 | 落的账 | 出口 |',
  '| --- | --- | --- |',
  '| `runStart` | 运行账 | `subagents.stream` → `run.started` |',
  '| `toolEnd` | 活动账、改动集 | `subagents.activity` |',
  '| `settled` | 结算账 | `run.completed` / `run.failed` |',
].join('\n')
const FINAL_REPORT = [
  '## 用例与账本的对应',
  '',
  '对得上，直播新增的三个信号各有断言：',
  '',
  '| 直播信号 | service.test.ts | service-e2e.test.ts | child-bridge.test.ts |',
  '| --- | --- | --- | --- |',
  '| `runStart` → `run.started` | 事件顺序、历史快照 | 经会话管理器逐事件出门 | `prompt()` 之前先发 |',
  '| `inputDelivered` → `input.delivered` | steer 投递成泡 | — | `message_end(user)` 折叠 |',
  '| `thinkingDelta` → `message.delta` | 看门狗与 textTail | 真 SSE 的 `reasoning_content` | 同左 |',
  '',
  '补的一条（`tests/host/runtime/subagents/service.test.ts`）：',
  '',
  '```ts',
  "it('终态以权威转录整段替换', async () => {",
  "  await run.emit({ type: 'settled', outcome: 'completed' })",
  '  // messages 缺省 = 转录读不出来：只封段，不替换',
  "  expect(log.stream.at(-1)?.event.method).toBe('run.completed')",
  '})',
  '```',
  '',
  '结论：`src/host/runtime/session/child-bridge.ts` 是唯一碰 pi 的文件，Host 侧不再有第二处折叠正文。',
].join('\n')
/** 直播中随后吐出的正文（stream() 逐句送进桶） */
const LIVE_TEXT = [
  '用例清单跑完了，31 条全过。缺的是「终态事件先于目录快照到」这一条：渲染层先收到 `run.completed` 时，页头的停止钮要靠桶里的运行位收回去，不能等目录。我补在 `service.test.ts` 的「过程直播」一册里。',
  '',
  '接着核对 `activation.ts` 的看门狗：思考增量计入活动，但不进 `textTail`——浮窗里的正文尾部不该被思考刷屏。',
].join('\n')

/** 第一次激活留下的历史：任务、一轮工具调用、带表格的报告 */
const HISTORY: ChatMessage[] = [
  { id: 'u1', role: 'user', content: TASK, timestamp: now - 240_000, fileContext: fileContext('u1') },
  {
    id: 'a1', role: 'assistant', content: '', timestamp: now - 239_400, toolCalls: [
      { callId: 'call-1', name: 'read', kind: 'read', summary: 'read(service.ts)', status: 'ok', fileRefs: [{ path: 'src/host/runtime/subagents/service.ts' }], startedAt: now - 239_400, endedAt: now - 239_350 },
      { callId: 'call-2', name: 'grep', kind: 'read', summary: 'grep(onChildEvent)', status: 'ok', resultSummary: '3 处匹配', startedAt: now - 239_300, endedAt: now - 239_280 },
    ],
  },
  {
    id: 'a2', role: 'assistant', content: REPORT, timestamp: now - 236_000,
    thinking: '先读 service.ts 找 onChildEvent 的分支，再对 activation.ts 的看门狗。',
    usage: { input: 9_120, output: 640, cacheRead: 2_048, cacheWrite: 0, totalTokens: 11_808 }, durationMs: 4200, model: 'custom/gateway/glm-5.3',
  },
]
/** 本次激活结束后子转录的权威全量（与 session.subagentMessages 同一投影） */
const FINAL: ChatMessage[] = [
  ...HISTORY,
  { id: `${RUN}:1`, role: 'user', content: STEER, timestamp: now - 62_000, fileContext: fileContext(`${RUN}:1`) },
  {
    id: 'a3', role: 'assistant', content: '先把用例清单拉出来，再和账本逐条对。', timestamp: now - 61_000,
    thinking: 'vitest list 先看有哪些册；缺的断言补在「过程直播」一册。',
    toolCalls: [
      { callId: 'call-9', name: 'bash', kind: 'exec', summary: 'bash(npx vitest list tests/host/runtime/subagents)', status: 'ok', resultSummary: '7 个文件 · 78 条用例', startedAt: now - 61_000, endedAt: now - 59_800 },
      {
        callId: 'call-10', name: 'edit', kind: 'edit', summary: 'edit(service.test.ts)', status: 'ok', fileRefs: [{ path: 'tests/host/runtime/subagents/service.test.ts' }],
        startedAt: now - 59_600, endedAt: now - 59_590,
        diff: ['@@ -412,6 +412,14 @@', "   it('目录快照先到、终态后到', async () => {", '     await run.emit({ type: \'settled\', outcome: \'completed\' })', '   })', "+  it('终态先于目录快照到', async () => {", "+    await run.emit({ type: 'settled', outcome: 'completed' })", "+   expect(log.stream.at(-1)?.event.method).toBe('run.completed')", '+  })'].join('\n'),
      },
    ],
  },
  {
    id: 'a4', role: 'assistant', content: FINAL_REPORT, timestamp: now - 58_000,
    usage: { input: 14_330, output: 1_210, cacheRead: 8_192, cacheWrite: 1_024, totalTokens: 24_756 }, durationMs: 9_600, model: 'custom/gateway/glm-5.3',
  },
]

const catalog = (status: SubagentState['status']): SubagentState => ({
  id: CHILD, parentSessionId: PARENT, name: 'reviewer', type: 'general', description: '梳理子会话座的事件流与账本', color: 'purple',
  status, depth: 1, fork: false, background: true, activations: 2, createdAt: now - 300_000,
  ...(status === 'queued' ? {} : { startedAt: now - 62_000 }),
  ...(status === 'running' || status === 'queued' ? { lastActivityAt: now } : { endedAt: now - 58_000 }),
  ...(status === 'failed' ? { stopReason: 'error' } : {}),
})
const ACTIVITY = { [CHILD]: { turn: 2, tool: { name: 'bash', summary: 'bash(npx vitest list tests/host/runtime/subagents)' } } }

const stream = (event: StreamEvent): void => { consumeSubagentStream({ sessionId: PARENT, subagentId: CHILD, event }) }
const text = (delta: string): StreamEvent => ({ method: 'message.delta', params: { messageId: RUN, delta, kind: 'text' } })
const thinking = (delta: string): StreamEvent => ({ method: 'message.delta', params: { messageId: RUN, delta, kind: 'thinking' } })

const RUN_STARTED: StreamEvent = { method: 'run.started', params: { runId: RUN, messages: HISTORY } }
const INPUT: StreamEvent = { method: 'input.delivered', params: { messageId: `${RUN}:1`, text: STEER, timestamp: now - 62_000 } }
/** 开页之前已经开播的部分：输入、思考、一段正文、一张运行中的工具卡 */
const LIVE_OPENED: StreamEvent[] = [INPUT, thinking('先把用例列出来，再逐个事件对账本。'), thinking('settled 之后的终态事件要看 streamOpen……'), text('用例清单拿到了，先对账本：'),
  { method: 'tool.started', params: { callId: 'call-9', name: 'bash', kind: 'exec', summary: 'bash(npx vitest list tests/host/runtime/subagents)' } },
  { method: 'tool.progress', params: { callId: 'call-9', text: '✓ tests/host/runtime/subagents/activation.test.ts (14)\n✓ tests/host/runtime/subagents/child-bridge.test.ts (11)\n' } },
  { method: 'tool.progress', params: { callId: 'call-9', text: '✓ tests/host/runtime/subagents/activation.test.ts (14)\n✓ tests/host/runtime/subagents/child-bridge.test.ts (11)\n✓ tests/host/runtime/subagents/service.test.ts (31)\n' } },
]
const TOOL_CLOSED: StreamEvent = { method: 'tool.completed', params: { callId: 'call-9', isError: false, summary: '7 个文件 · 78 条用例' } }
const DONE: StreamEvent[] = [RUN_STARTED, ...LIVE_OPENED, TOOL_CLOSED, { method: 'run.completed', params: { runId: RUN, messages: FINAL } }]
const FAILED: StreamEvent[] = [RUN_STARTED, ...LIVE_OPENED, { method: 'run.failed', params: { runId: RUN, reason: 'error', message: '子会话进程在工具执行途中退出（code 1）：EPIPE 写入已关闭的管道', messages: FINAL } }]

let transcriptCalls = 0
Object.defineProperty(window, 'cogent', { value: {
  engineRequest: (method: string) => {
    if (method !== 'session.subagentMessages') return Promise.resolve({ ok: true })
    transcriptCalls += 1
    return Promise.resolve({ messages: FINAL })
  },
  onEngineEvent: () => () => {}
} })
useWorkspaceStore.setState({ activeScopeId: 'scope-1', scopes: { 'scope-1': { ...EMPTY_WORKSPACE } } })
const root = createRoot(document.getElementById('root')!)
const TAB = { id: `tab-${CHILD}`, scopeId: 'scope-1', createdAt: 1, kind: 'subagent', sessionId: PARENT, subagentId: CHILD, title: 'reviewer' } as const

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// 下一次 rAF 仍在本帧布局/RO 之前；跨两帧再检查观察者更新后的真实定位。
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
async function ready(selector: string) {
  for (let attempt = 0; attempt < 240 && document.querySelector(selector) === null; attempt++) await frame()
  if (document.querySelector(selector) === null) throw new Error(`未找到 ${selector}`)
}
/** 增量批处理 30ms 一拍；逐字浮现最迟 250ms 起跳 + 300ms 淡入，等它走完再量 */
async function settle() {
  await delay(80)
  await frame()
  await document.fonts.ready
  await delay(700)
  await frame()
}

/** 工作区面板挂在主页的容器之外：这里同样把标签直接放在固定尺寸的面板里，外面没有 .home-chat */
function Fixture({ width, height }: { width: number; height: number }) {
  return (
    <main className="bg-background text-foreground" style={{ position: 'fixed', top: 0, left: 0, width, height }}>
      <SubagentTab tab={{ ...TAB }} active />
    </main>
  )
}

/** 页内正文与页头的总字数（stream() 前后比较，证明增量真的到了 DOM） */
const chars = (): number => [...document.querySelectorAll<HTMLElement>('[data-subagent-tab] .md-body p')].reduce((sum, node) => sum + node.textContent.length, 0)

function measure() {
  const tab = document.querySelector<HTMLElement>('[data-subagent-tab]')!
  const header = tab.querySelector<HTMLElement>('header')!
  const viewport = tab.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')!
  const body = tab.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')!
  const t = tab.getBoundingClientRect(), b = body.getBoundingClientRect(), v = viewport.getBoundingClientRect()
  const label = `${Math.round(t.width)}px`
  if (b.left - t.left < 27.9 || t.right - b.right < 27.9) throw new Error(`${label} 正文留白不足：${JSON.stringify({ tab: [t.left, t.right], body: [b.left, b.right] })}`)
  if (viewport.scrollWidth > viewport.clientWidth + 1) throw new Error(`${label} 滚动视口横向溢出：${viewport.scrollWidth} > ${viewport.clientWidth}`)
  if (b.left < v.left + viewport.clientLeft + 14 || b.right > v.left + viewport.clientLeft + viewport.clientWidth - 14) throw new Error(`${label} 正文贴到滚动槽`)
  if (document.documentElement.scrollWidth > innerWidth + 1) throw new Error(`${label} 页面横向溢出`)
  const name = (node: HTMLElement) => `<${node.tagName.toLowerCase()}${node.dataset.slot === undefined ? '' : `[${node.dataset.slot}]`}> ${node.textContent.slice(0, 30)}`
  for (const node of tab.querySelectorAll<HTMLElement>('[data-slot=bubble-content], .md-body p, [data-slot=message-footer]')) {
    const r = node.getBoundingClientRect()
    if (r.width === 0) continue
    if (r.left < t.left - 0.1 || r.right > t.right + 0.1) throw new Error(`${label} 越出面板：${name(node)}`)
    if (node.scrollWidth > node.clientWidth + 1) throw new Error(`${label} 内部横向溢出：${name(node)}`)
  }
  // 页头的描述与状态本就允许截断（truncate）：只查是否越出面板，截掉多少记进报告
  let clipped = 0
  for (const node of header.querySelectorAll<HTMLElement>(':scope > *')) {
    const r = node.getBoundingClientRect()
    if (r.width === 0) continue
    if (r.left < t.left - 0.1 || r.right > t.right + 0.1) throw new Error(`${label} 页头越出面板：${name(node)}`)
    clipped += Math.max(0, node.scrollWidth - node.clientWidth)
  }
  if (tab.querySelector('textarea, [contenteditable="true"], [role="textbox"]') !== null) throw new Error('过程页出现输入框')
  return {
    width: Math.round(t.width), column: Math.round(b.width), viewport: viewport.clientWidth, contentHeight: body.scrollHeight, headerClipped: clipped,
    face: tab.querySelector<HTMLElement>('[data-agent-face]')?.dataset.agentFace ?? '',
    stop: [...header.querySelectorAll('button')].some((button) => button.textContent === '停止'),
    alerts: tab.querySelectorAll('[role="alert"]').length, transcriptCalls
  }
}

/** top = 滚回顶部（默认停在底部，即直播时用户看到的那一屏） */
async function show(width: number, height: number, dark: boolean, phase: Phase, top = false) {
  document.documentElement.classList.toggle('dark', dark)
  // 整页重挂：上一场景的观看登记随卸载注销，桶与迟到的增量一并回收
  root.render(null)
  await frame()
  transcriptCalls = 0
  useChatStore.setState({ activeSessionId: null, bySession: { [PARENT]: { ...emptyBucket(), subagents: [catalog(phase === 'live' ? 'running' : phase === 'failed' ? 'failed' : 'completed')], subagentActivity: phase === 'live' ? ACTIVITY : {} } } })
  const events = phase === 'done' ? DONE : phase === 'failed' ? FAILED : []
  // 直播相位：先开播再开页（中途点开）——有桶就不回查转录
  if (phase === 'live') { stream(RUN_STARTED); stream(LIVE_OPENED[0]) }
  root.render(<Fixture width={width} height={height} />)
  await ready('[data-subagent-tab]')
  for (const event of phase === 'live' ? LIVE_OPENED.slice(1) : events) stream(event)
  await settle()
  const result = measure()
  const expectStop = phase === 'live'
  if (result.stop !== expectStop) throw new Error(`${phase}：停止钮${expectStop ? '缺失' : '没收起'}`)
  if (phase === 'live' && (result.face !== 'running' || result.transcriptCalls !== 0)) throw new Error(`直播相位：脸谱 ${result.face}，回查 ${result.transcriptCalls} 次`)
  if (phase === 'seeded' && result.transcriptCalls !== 1) throw new Error(`回查种子：回查 ${result.transcriptCalls} 次`)
  if (phase === 'failed' && (result.face !== 'failed' || result.alerts !== 1)) throw new Error(`失败相位：脸谱 ${result.face}，告警 ${result.alerts} 条`)
  if ((phase === 'done' || phase === 'seeded') && result.face !== 'completed') throw new Error(`${phase}：脸谱 ${result.face}`)
  if (top) {
    document.querySelector<HTMLElement>('[data-subagent-tab] [data-slot="message-scroller-viewport"]')!.scrollTop = 0
    await frame()
  }
  return result
}

/** 直播继续：工具卡收口，随后正文逐句吐出（约 30ms 一拍的增量节流）。 */
async function streamOn() {
  const before = chars()
  stream(TOOL_CLOSED)
  await delay(60)
  for (const piece of LIVE_TEXT.match(/[\s\S]{1,6}/g) ?? []) {
    stream(text(piece))
    await delay(45)
  }
  const after = chars()
  await settle()
  // 正文按 Markdown 渲染：行内代码的反引号与段间空行不进 DOM，期望增量按去掉它们算
  const visible = LIVE_TEXT.replace(/`|\n/g, '').length
  if (after - before < visible) throw new Error(`直播没有到达 DOM：${before} → ${after}（应增不少于 ${visible}）`)
  return { ...measure(), before, after }
}

declare global { interface Window { subagentTabHarness: { show: typeof show; stream: typeof streamOn } } }
window.subagentTabHarness = { show, stream: streamOn }
