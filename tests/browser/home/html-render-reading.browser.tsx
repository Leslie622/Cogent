/**
 * 对话内可视化块的真壳阅读检查页（对话内 HTML 可视化）：真实的滚动壳、对话流与块组件，装在还原的外壳
 * （皮肤渐变、工作区主面）里。页面字节与展示授权来自 Electron 驱动里的 Host 替身，展示协议、IPC 与 preload
 * 都是真的；驱动经 window.htmlRenderReading 驱动并取样（scripts/probes/electron/check-html-render-reading.mjs）。
 * 全部数据只留此页内存，不接真实 Host，不写真实会话。
 * 性能对照（实施方案 §10）也在这一页里做：去掉全部可视化块就是无本功能的基线，帧间隔、长任务与内存由驱动记录。
 */
import { createRoot } from 'react-dom/client'
import { MessageScrollerProvider, useMessageScrollerFollowing } from '@/components/agent/message-scroller'
import { ConversationStream } from '@/features/home/ConversationStream'
import { bindAppearanceDom } from '@/lib/appearance-dom'
import { htmlRenderBridge } from '@/lib/html-render/client'
import { emptyBucket, useChatStore } from '@/stores/chat'
import type { ChatMessage } from '@/env.d'
import type { MessageItem, ToolItem } from '@/stores/chat'
import { useAppearanceStore } from '@/stores/appearance'
import '@/globals.css'

type Probe = { id: string; [key: string]: unknown }
type Block = { id: string; left: number; top: number; bottom: number; width: number; height: number; mounted: boolean; visible: boolean }
type Metrics = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** 聊天是否跟随在末尾（滚动壳自己的状态） */
  following: boolean
  /** 对话视口里看得见的页面数 */
  visible: number
  iframes: number
  longTasks: number
  longestTask: number
}
declare global {
  interface Window { htmlRenderReading?: { stage: string; run: (step: string, arg?: unknown) => Promise<unknown> } }
}

/** 驱动按同一规则准备页面：序号 → 引用 ID */
export const renderId = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
const session = 'reading-fixture'
const PARAGRAPH = '这是一段较长的正文，用来把对话撑出视口，好检查滚动与吸底。正文里的文字与页面无关，只是占位。'
/** 块该有的帧高：贴合内容，超过上限转帧内滚动（上限见 shared/html-render/reference.ts） */
const FRAME_CAP = 20_000

const messages: MessageItem[] = []
let clock = 1_000
const add = (item: MessageItem): void => { messages.push(item); clock += 10 }
const user = (id: string, content: string): ChatMessage => ({ id, role: 'user', content, timestamp: clock })
const answer = (id: string, paragraphs: number): ChatMessage => ({ id, role: 'assistant', content: Array.from({ length: paragraphs }, (_, index) => `第 ${index + 1} 段。${PARAGRAPH}`).join('\n\n'), timestamp: clock })
const published = (index: number, title: string): ToolItem => ({
  id: `call-${index}`, type: 'tool', name: 'html_render', toolKind: 'read', summary: `html_render(${title})`, status: 'ok', resultSummary: '已发布',
  htmlRender: { version: 1, renderId: renderId(index), title, sha256: index.toString(16).padStart(64, '0'), height: 480, heights: [[320, 560], [728, 460]] }
})

// 第一回合：图表页（可展开）+ 长答复；第二回合：带图片的页与一张普通页；其后 22 个回合各一张历史页。
// 标题与驱动一致（scripts/probes/electron/html-render-reading.app.mjs 的 titleOf）
add(user('u1', '画一张季度销量的图'))
add(published(1, '季度销量'))
add(answer('a1', 8))
add(user('u2', '再看利润构成'))
add(published(2, '利润构成'))
add(published(3, '区域对比'))
add(answer('a2', 3))
for (let index = 4; index <= 25; index++) {
  add(user(`u${index}`, `历史问题 ${index}`))
  add(published(index, index === 25 ? '最新页面' : `历史页面 ${index}`))
  add(answer(`a${index}`, 1))
}

/** 对话的两种给法：带可视化块（产品实况）与去掉块（同一段对话、同样的正文，量无本功能时的基线） */
const isRender = (item: MessageItem): boolean => item.type === 'tool' && item.name === 'html_render'
async function show(blocks: boolean): Promise<number> {
  const kept = messages.filter((item) => blocks || !isRender(item))
  useChatStore.setState({ bySession: { [session]: { ...emptyBucket(), messages: kept } } })
  await frame()
  await frame()
  return kept.length
}

useChatStore.setState({
  activeSessionId: session,
  sessions: [{ id: session, title: '可视化阅读检查', createdAt: 0, updatedAt: 0, planEnabled: true, selectionRevision: 1,
    selection: { model: { provider: 'deepseek', id: 'reading-fixture-model' }, thinkingLevel: 'off' } }],
  bySession: { [session]: { ...emptyBucket(), messages } },
})
bindAppearanceDom()

/** 页面每次回报的几何与主题，按引用 ID 留最后一份 */
const facts = new Map<string, { at: number; wall: number; value: Probe }>()
window.addEventListener('message', (event) => {
  const data: unknown = event.data
  if (typeof data !== 'object' || data === null) return
  const probe = (data as { htmlRenderProbe?: Probe }).htmlRenderProbe
  if (probe !== undefined && typeof probe.id === 'string') facts.set(probe.id, { at: performance.now(), wall: Date.now(), value: probe })
})
/** 各块页面入文档的时刻（相对时间原点）：首次可见耗时 = 申请并挂上 + 页面装载到回报 */
const mountedAt = new Map<string, number>()
/** 此刻挂着的页面数：滚动扫掠按它的变化找出装卸落在哪一帧 */
let mountCount = 0
new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (!(node instanceof HTMLIFrameElement)) continue
      const id = node.closest('[data-html-render]')?.getAttribute('data-html-render')
      if (id === undefined || id === null) continue
      mountedAt.set(id, Date.now())
      // 移除时节点已经离开文档，回溯不到块：把序号记在节点上
      node.dataset.mountedProbe = id
      mountCount++
    }
    for (const node of record.removedNodes) {
      if (node instanceof HTMLIFrameElement && node.dataset.mountedProbe !== undefined) mountCount--
    }
  }
}).observe(document.body, { childList: true, subtree: true })
/** Main 通知的 frame 丢失（与各块自己的订阅并行）。浏览器里没有桌面桥（入口矩阵、手动打开）时只缺这份通知 */
const lost: string[] = []
const bridge = htmlRenderBridge()
bridge?.onLost((event) => { lost.push(`${Math.round(performance.now())} ${event.leaseId.slice(0, 4)}`) })
/** 滚动壳的跟随状态（组件树里读，驱动按步骤取） */
const state = { following: true }
function FollowingProbe() {
  state.following = useMessageScrollerFollowing()
  return null
}

/** 主线程长任务（一次占用超过 50ms）的时长与起点；各步骤按起点取自己那一段 */
const tasks: number[] = []
const taskTimes: number[] = []
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    tasks.push(entry.duration)
    taskTimes.push(entry.startTime)
  }
}).observe({ entryTypes: ['longtask'] })
const taskStats = (since: number) => ({ longTasks: tasks.length - since, longestTask: Math.round(Math.max(0, ...tasks.slice(since))) })
/** 帧间隔采样：采样期间每个动画帧记一次，交互前后由驱动开关 */
const sampled: number[] = []
let sampling = false
let lastFrame = 0
let sampledFrom = 0
function sampleFrames(): void {
  if (!sampling) return
  const now = performance.now()
  if (lastFrame > 0) sampled.push(now - lastFrame)
  lastFrame = now
  requestAnimationFrame(sampleFrames)
}
function frameStats(deltas: number[]): { frames: number; p50: number; p95: number; max: number; janky: number } {
  const sorted = [...deltas].sort((left, right) => left - right)
  const at = (quantile: number): number => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))] ?? 0)
  return {
    frames: deltas.length,
    p50: at(0.5),
    p95: at(0.95),
    max: Math.round(sorted[sorted.length - 1] ?? 0),
    /** 明显卡顿的帧：间隔超过 50ms */
    janky: deltas.filter((delta) => delta > 50).length,
  }
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
async function until(condition: () => boolean, message: string, timeout = 8000): Promise<void> {
  const started = performance.now()
  while (!condition()) {
    if (performance.now() - started > timeout) throw new Error(`${message}（已等 ${Math.round(performance.now() - started)}ms）`)
    await frame()
  }
}

const viewport = (): HTMLElement => document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')!
const column = (): HTMLElement => document.querySelector<HTMLElement>('[role="log"]')!
const blockNodes = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('[data-html-render]'))
function blockOf(id: string): HTMLElement {
  const node = blockNodes().find((candidate) => candidate.dataset.htmlRender === id)
  if (node === undefined) throw new Error(`没有这个可视化块：${id}`)
  return node
}
function blocks(): Block[] {
  const bounds = viewport().getBoundingClientRect()
  return blockNodes().map((node) => {
    const box = node.getBoundingClientRect()
    return {
      id: node.dataset.htmlRender!, left: box.left, top: box.top, bottom: box.bottom, width: box.width, height: box.height,
      mounted: node.querySelector('iframe') !== null,
      visible: box.bottom > bounds.top && box.top < bounds.bottom
    }
  })
}
function metrics(): Metrics {
  const node = viewport()
  return {
    scrollTop: Math.round(node.scrollTop), scrollHeight: node.scrollHeight, clientHeight: node.clientHeight,
    following: state.following,
    visible: blocks().filter((block) => block.mounted && block.visible).length,
    iframes: document.querySelectorAll('iframe').length,
    ...taskStats(0)
  }
}
/** 等每个挂载着的块都贴合页面此刻的内容高度 */
async function settleHeights(): Promise<void> {
  const frameHeightOf = (block: Block): number => Math.min(Number(facts.get(block.id)?.value.content), FRAME_CAP)
  const unsettled = (): Block[] => blocks().filter((block) => block.mounted && Math.abs(frameHeightOf(block) - block.height) > 1)
  for (let round = 0; round < 10; round++) {
    // 页面只在装载、换主题和收到指令时回报：先向每个挂载着的页面要一份此刻的几何
    const started = performance.now()
    const mounted = blocks().filter((block) => block.mounted)
    for (const block of mounted) command(block.id, 'facts')
    try {
      await until(() => mounted.every((block) => (facts.get(block.id)?.at ?? 0) >= started), '页面没有回报', 4000)
    } catch {
      // 这一轮没回报完：下面按没贴合报出
    }
    if (unsettled().length === 0 && blocks().filter((block) => block.mounted).length === mounted.length) return
  }
  throw new Error(`块高没有贴合页面报出的高度：${unsettled().map((block) => {
    const probe = facts.get(block.id)!.value
    return `${block.id.slice(-2)} 块 ${Math.round(block.width)}×${Math.round(block.height)} 页 ${String(probe.innerWidth)}×${String(probe.content)}`
  }).join('；')}`)
}
function command(id: string, name: string, arg?: unknown): void {
  const target = blockOf(id).querySelector('iframe')
  if (target === null) throw new Error(`这个块此刻没有挂载页面：${id}`)
  target.contentWindow?.postMessage({ htmlRenderProbeCommand: { name, arg } }, '*')
}
async function waitFacts(id: string, freshAfter = 0): Promise<Probe> {
  await until(() => (facts.get(id)?.at ?? 0) >= freshAfter, `页面没有回报：${id}`)
  await frame()
  return facts.get(id)!.value
}
/** 正文（.md-body）此刻的计算文字外观：页面的基础文字要与它一致 */
function proseStyle(): { color: string; font: string; size: string } {
  const body = document.querySelector<HTMLElement>('.chat-column .md-body')
  if (body === null) throw new Error('对话里没有正文可对照')
  const style = getComputedStyle(body)
  return { color: style.color, font: style.fontFamily, size: style.fontSize }
}
const dialog = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-slot="dialog-content"]')
function button(scope: HTMLElement, label: unknown): HTMLButtonElement {
  const node = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((candidate) => candidate.getAttribute('aria-label') === label)
  if (node === undefined) throw new Error(`找不到按钮：${String(label)}`)
  return node
}

/**
 * 读者滚动：先像滚轮一样表明去哪，再落滚动位置。吸底只有一个 owner（滚动壳），它只认滚轮、按键、触控与滚动条；
 * 直接改 scrollTop 等于在跟随末尾时被下一个尺寸变化拉回末尾。合成的滚轮事件不带默认滚动，只登记意图。
 */
async function readerScroll(top: number): Promise<void> {
  viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: top >= viewport().scrollTop ? 100 : -100, bubbles: true, cancelable: true }))
  viewport().scrollTop = top
  await frame()
  await frame()
}

async function run(step: string, arg: unknown): Promise<unknown> {
  // 驱动不带参数时传来 null
  const value = (arg ?? {}) as Record<string, unknown>
  switch (step) {
    case 'blocks': return blocks()
    case 'metrics': return metrics()
    case 'prose': return proseStyle()
    /** 正文与展示块此刻的底色：块的外壳垫的是不是同一张纸 */
    case 'surfaces': {
      const body = document.querySelector<HTMLElement>('.chat-column .md-body')!
      const section = blockOf(String(value.id))
      const style = getComputedStyle(section)
      return {
        proseBg: getComputedStyle(body).backgroundColor,
        proseBgImage: getComputedStyle(body).backgroundImage,
        blockBg: style.backgroundColor,
        blockBgImage: style.backgroundImage,
        blockRadius: style.borderRadius,
      }
    }
    case 'facts': return facts.get(String(value.id))?.value ?? null
    case 'command': command(String(value.id), String(value.name), value.arg); return true
    /** 发指令并等页面为此回报的一份新状态 */
    case 'probe': {
      // 页面还在装载、或者块刚重挂时，指令会落进一个没有监听的文档：没等到答复就再发一次
      const started = performance.now()
      let last = 0
      while (performance.now() - started < 10_000) {
        if (performance.now() - last > 600) {
          command(String(value.id), String(value.name), value.arg)
          last = performance.now()
        }
        const entry = facts.get(String(value.id))
        // 页面重挂时它的装载回报也会落在这段时间里：只认这条指令的答复
        if (entry !== undefined && entry.at >= started && entry.value.reply === value.name) return entry.value
        await frame()
      }
      throw new Error(`页面没有回报：${String(value.id)}`)
    }
    case 'waitFacts': return waitFacts(String(value.id), Number(value.freshAfter ?? 0))
    case 'settle': await settleHeights(); return blocks()
    case 'appear': useAppearanceStore.setState({ colorMode: value.dark === true ? 'dark' : 'light' }); await frame(); return true
    case 'font': useAppearanceStore.setState({ contentFont: { latin: 'system-ui', cjk: 'system-ui' }, codeFont: { latin: 'system-ui', cjk: 'system-ui' } }); await frame(); return true
    case 'themeFont': useAppearanceStore.setState({ contentFont: { latin: 'theme', cjk: 'theme' }, codeFont: { latin: 'theme', cjk: 'theme' } }); await frame(); return true
    case 'width': {
      const main = document.querySelector<HTMLElement>('[data-workspace-host]')!
      main.style.width = value.px === null ? '' : `${Number(value.px)}px`
      main.style.flex = value.px === null ? '' : 'none'
      await frame(); await frame()
      return blocks()
    }
    // 在对话末尾垫一块空白：跟随末尾时视口贴底随之移动，没跟随时滚动位置不动
    case 'grow': {
      let filler = document.querySelector<HTMLElement>('[data-reading-filler]')
      if (filler === null) { filler = document.createElement('div'); filler.setAttribute('data-reading-filler', ''); column().append(filler) }
      filler.style.height = `${Number(value.px)}px`
      await frame(); await frame()
      return metrics()
    }
    case 'scroll': await readerScroll(Number(value.top)); return metrics()
    case 'scrollTop': await readerScroll(viewport().scrollHeight); return metrics()
    case 'scrollBlock': {
      // 读者把一个块滚进视口正中，量它从滚动到页面首次回报的耗时
      const id = String(value.id)
      const block = blockOf(id)
      const bounds = viewport().getBoundingClientRect()
      const started = performance.now()
      const startedWall = Date.now()
      mountedAt.delete(id)
      await readerScroll(viewport().scrollTop + block.getBoundingClientRect().top - bounds.top - (viewport().clientHeight - block.getBoundingClientRect().height) / 2)
      // 页面已经挂着时它不会再自己回报：向它要一份；刚挂上的等它的装载回报
      if (blockOf(id).querySelector('iframe') !== null) command(id, 'facts')
      await waitFacts(id, started)
      const first = facts.get(id)!
      const mounted = mountedAt.get(id)
      await settleHeights()
      return {
        /** 滚动到页面首次回报 */
        ms: Math.round(first.at - started),
        /** 这次滚动才挂上的页面：滚动 → 节点入文档（可见性判定、申请授权、提交）→ 页面脚本开始执行 → 对话收到回报 */
        ...(mounted === undefined ? {} : { mountMs: mounted - startedWall, loadMs: Number(first.value.boot) - mounted, reportMs: first.wall - Number(first.value.boot) }),
      }
    }
    /** 对话的两种给法；追加了回合之后用 trim 收回原长度 */
    case 'corpus': {
      const shown = await show(value.blocks === true)
      return { messages: shown, iframes: document.querySelectorAll('iframe').length }
    }
    case 'trim': messages.length = Number(value.count); await show(true); return messages.length
    /**
     * 滚动扫掠：读者每帧走 range/steps，去一趟再回一趟，共 2×steps 帧。不给 span 是全程（从顶到底），
     * 途中页面随视口装卸；给了 span 是在当前位置附近来回，挂着的页面不变，量的是稳定后的滚动成本。
     */
    case 'sweep': {
      const node = viewport()
      const steps = Number(value.steps ?? 160)
      const span = typeof value.span === 'number' ? value.span : null
      if (span === null) await readerScroll(0)
      await settleHeights().catch(() => undefined)
      const limit = node.scrollHeight - node.clientHeight - 24
      const range = span === null ? limit : span
      const origin = span === null ? 0 : Math.min(Math.max(node.scrollTop - span / 2, 0), limit - span)
      const startedWall = Date.now()
      const deltas: number[] = []
      /** 每一帧的时刻与装卸事件所在的帧序号：长任务按它分「事件附近」与「其余」 */
      const stamps: number[] = []
      const events: number[] = []
      let mountedNow = mountCount
      let last = performance.now()
      const since = tasks.length
      const tick = async (): Promise<void> => new Promise<void>((done) => requestAnimationFrame(() => {
        const now = performance.now()
        deltas.push(now - last)
        stamps.push(now)
        last = now
        if (mountCount !== mountedNow) {
          events.push(deltas.length - 1)
          mountedNow = mountCount
        }
        done()
      }))
      // 到底之前停住：贴到底会被滚动壳认作回到末尾，重新吸底
      for (let index = 1; index <= steps; index++) { node.scrollTop = origin + (range * index) / steps; await tick() }
      for (let index = steps - 1; index >= 0; index--) { node.scrollTop = origin + (range * index) / steps; await tick() }
      // 装卸事件之后的 6 帧算事件附近（帧掉在这里是装卸的账）；长任务按起点离事件帧多久来分
      const nearFrame = new Set(events.flatMap((at) => Array.from({ length: 6 }, (_, offset) => at + offset)))
      const nearTasks: number[] = []
      const farTasks: number[] = []
      for (let index = since; index < tasks.length; index++) {
        const at = taskTimes[index]
        if (events.some((frame) => at >= stamps[frame] - 17 && at <= stamps[frame] + 100)) nearTasks.push(tasks[index])
        else farTasks.push(tasks[index])
      }
      const longest = (list: number[]): number => Math.round(Math.max(0, ...list))
      return {
        ...frameStats(deltas),
        ...taskStats(since),
        scrollHeight: node.scrollHeight,
        mounted: blocks().filter((block) => block.mounted).length,
        mounts: [...mountedAt.values()].filter((at) => at >= startedWall).length,
        events: events.length,
        near: { ...frameStats(deltas.filter((_delta, index) => nearFrame.has(index))), longTasks: nearTasks.length, longestTask: longest(nearTasks) },
        far: { ...frameStats(deltas.filter((_delta, index) => !nearFrame.has(index))), longTasks: farTasks.length, longestTask: longest(farTasks) },
      }
    }
    /** 连续生成：在对话末尾追加一个带页面的回合，回报从追写到贴合的各段耗时与这段时间的长任务；plain 是同一回合不带页面 */
    case 'publish': {
      const index = Number(value.index)
      const id = renderId(index)
      const started = performance.now()
      const startedWall = Date.now()
      const since = tasks.length
      add(user(`live-u${index}`, `连续生成 ${index}`))
      add(published(index, String(value.title)))
      add(answer(`live-a${index}`, 1))
      mountedAt.delete(id)
      await show(value.plain !== true)
      if (value.plain === true) return { ...metrics(), settledMs: Math.round(performance.now() - started), ...taskStats(since) }
      await until(() => blockNodes().some((node) => node.dataset.htmlRender === id && node.querySelector('iframe') !== null), `刚发布的块没有挂上页面：${id}`)
      const mounted = mountedAt.get(id)
      await waitFacts(id, started)
      const reported = facts.get(id)!
      // 只等这一块贴合：全量的贴合确认会轮询所有挂着的页面，把它们回包的时间算到新块头上
      const fitsNow = async (): Promise<boolean> => {
        const fresh = performance.now()
        command(id, 'facts')
        await until(() => (facts.get(id)?.at ?? 0) >= fresh, `新发布的页面没有回报：${id}`, 4000)
        await frame()
        return Math.abs(Math.min(Number(facts.get(id)!.value.content), FRAME_CAP) - blockOf(id).getBoundingClientRect().height) <= 1
      }
      let fitted = false
      for (let round = 0; round < 10 && !fitted; round++) fitted = await fitsNow().catch(() => false)
      const now = metrics()
      return {
        settledMs: Math.round(performance.now() - started),
        /** 追写到页面第一次回报（装载完） */
        firstVisibleMs: reported.wall - startedWall,
        ...(mounted === undefined ? {} : { mountMs: mounted - startedWall, loadMs: Number(reported.value.boot) - mounted, reportMs: reported.wall - Number(reported.value.boot) }),
        ...taskStats(since),
        following: now.following,
        /** 视口仍贴着末尾：新块就在眼前 */
        atEnd: Math.abs(now.scrollHeight - now.clientHeight - now.scrollTop) <= 2,
      }
    }
    case 'framesStart': sampled.length = 0; lastFrame = 0; sampledFrom = tasks.length; sampling = true; requestAnimationFrame(sampleFrames); return true
    case 'framesStop': sampling = false; await frame(); return { ...frameStats(sampled), ...taskStats(sampledFrom) }
    case 'resetTasks': tasks.length = 0; taskTimes.length = 0; return true
    case 'click': button(value.dialog === true ? dialog()! : blockOf(String(value.id)), value.label).click(); await frame(); return true
    /** 按钮在窗口坐标里的中心：驱动往这里发真实的鼠标 */
    case 'buttonRect': {
      const box = button(value.dialog === true ? dialog()! : blockOf(String(value.id)), value.label).getBoundingClientRect()
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
    }
    /** 全屏里那个页面的位置（窗口坐标）：驱动往页面里发真实的点击 */
    case 'dialogPageRect': {
      const box = dialog()?.querySelector('iframe')?.getBoundingClientRect()
      return box === undefined ? null : { left: box.left, top: box.top, width: box.width, height: box.height }
    }
    case 'dialog': {
      const node = dialog()
      const image = node?.querySelector('img')
      return {
        open: node !== null,
        text: node?.textContent ?? '',
        zoom: Array.from(node?.querySelectorAll('button') ?? []).map((candidate) => candidate.getAttribute('aria-label') ?? '').find((label) => label.startsWith('缩放')) ?? null,
        iframes: node?.querySelectorAll('iframe').length ?? 0,
        /** 源码视图：只读编辑器在不在、排出了多少行 */
        editor: node?.querySelector('.cm-editor') !== null,
        lines: node?.querySelectorAll('.cm-line').length ?? 0,
        image: image === null || image === undefined ? null : { src: image.getAttribute('src'), width: image.naturalWidth, height: image.naturalHeight },
        focus: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? null
      }
    }
    case 'buttons': return Array.from(blockOf(String(value.id)).querySelectorAll('button')).map((candidate) => candidate.getAttribute('aria-label') ?? '')
    case 'closeDialog': {
      const node = dialog()
      if (node === null) return false
      Array.from(node.querySelectorAll('button')).find((candidate) => (candidate.getAttribute('aria-label') ?? '').startsWith('关闭'))?.click()
      await frame()
      return true
    }
    /** 窗口坐标 (x, y) 上是什么（驱动排查真实输入落在了哪里） */
    case 'hit': {
      const node = document.elementFromPoint(Number(value.x), Number(value.y))
      const box = node?.getBoundingClientRect()
      return {
        what: node === null ? null : `${node.tagName.toLowerCase()} ${node.getAttribute('aria-label') ?? ''} ${String(node.className).slice(0, 80)}`,
        box: box === undefined ? null : [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)],
        hover: Array.from(document.querySelectorAll(':hover')).slice(-3).map((node) => `${node.tagName.toLowerCase()} ${String(node.className).slice(0, 60)}`),
      }
    }
    case 'diag': return {
      bridge: typeof bridge,
      frames: Array.from(document.querySelectorAll('iframe')).map((node) => ({ src: node.getAttribute('src')?.slice(0, 60), width: Math.round(node.getBoundingClientRect().width), height: Math.round(node.getBoundingClientRect().height) })),
      alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((node) => node.textContent),
      lost: lost.splice(0),
      /** 有节点、没有页面的块：标题与提示文字 */
      bare: blockNodes().filter((node) => node.querySelector('iframe') === null).slice(0, 12).map((node) => `${node.dataset.htmlRender?.slice(-2)} ${String(node.textContent).slice(0, 30)}`),
    }
    default: throw new Error(`未知的步骤：${step}`)
  }
}

function Fixture() {
  return (
    <div className="shell-panes chrome-surface flex h-dvh flex-col text-sidebar-foreground">
      <div style={{ height: 48 }} />
      <div className="flex min-h-0 flex-1">
        <main data-workspace-host className="relative min-w-0 flex-1 overflow-hidden rounded-tl-(--shell-radius) border-t border-l border-(--shell-main-border) shadow-(--shell-main-shadow)">
          <div className="home-chat relative flex h-full min-w-0 flex-col">
            <MessageScrollerProvider defaultScrollPosition="end">
              <div className="relative flex min-h-0 flex-1 flex-col pb-4">
                <ConversationStream sessionId={session} running={false} stopping={false} lastRunOutcome={null} />
                <FollowingProbe />
              </div>
            </MessageScrollerProvider>
          </div>
        </main>
      </div>
    </div>
  )
}

useAppearanceStore.setState({ colorMode: 'light' })
window.htmlRenderReading = { stage: 'ready', run }
createRoot(document.getElementById('root')!).render(<Fixture />)
