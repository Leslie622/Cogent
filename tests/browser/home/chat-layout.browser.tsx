/** 浏览器几何回归：真实滚动壳与消息组件；jsdom 不提供实际裁切、槽宽或换行证据。
 *  同时按应用的真实状态启动滚动渐隐管理器：输入卡停靠时视口不能挂遮罩，这一条只有在
 *  遮罩真的会被写上的环境里才测得出；末尾再由驱动截帧做像素级采样（2026-12-06 卡面只透明
 *  不模糊的漏检：样式值全对，只有像素不对）。 */
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { HomeChat } from '@/features/home/HomeChat'
import { HomeSidebar } from '@/features/home/HomeSidebar'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { useHomeStore } from '@/stores/home'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import { useScrollbarAutoHide } from '@/hooks/use-scrollbar-auto-hide'
import { startScrollFadeEdges } from '@/lib/scroll-fade'
import '@/globals.css'

type GlassEdge = { max: number; mean: number }
type GlassMetric = { blurred: GlassEdge; unfiltered: GlassEdge }
declare global {
  interface Window {
    chatLayoutResult?: { passed: boolean; results?: unknown[]; error?: string }
    /** 采样区（CSS 像素，相对窗口内容区）连同显示缩放，交给驱动截图；驱动算完边缘强度经 done 回填
     *  （页面读不到合成后的像素）。 */
    chatLayoutGlassRect?: { left: number; top: number; right: number; bottom: number; scale: number; cssWidth: number }
    chatLayoutGlassDone?: (metric: GlassMetric) => void
  }
}

// 走时检查需要秒级回合；纪元起点会落入省略秒的小时档，短等待不能观察到文本变化。
const fixtureTime = Date.now()
const messages = [
  { id: 'u1', role: 'user' as const, timestamp: fixtureTime - 4000, content: '先写一首关于秋天的短诗，写完后读一下 package.json，告诉我版本号。'.repeat(3) },
  { id: 'a1', role: 'assistant' as const, timestamp: fixtureTime - 3000, content: '## 窄面板换行\n\n' + '这是一段较长的正文，检查缩窄后末字是否完整可见。'.repeat(40) },
  { id: 'u2', role: 'user' as const, timestamp: fixtureTime - 2000, content: '你好' },
  { id: 'a2', role: 'assistant' as const, timestamp: fixtureTime - 1000, content: '你好！继续之前的节奏（写诗 + 读取 package.json）也行，或者聊点正事——比如 Cogent / Themd 项目里的活儿，随时说。' },
]

// 全部数据只驻留此页面内存；不挂 App 的桥接加载，不读写真实会话或密钥。
window.cogent = { onEngineEvent: () => () => {} } as unknown as typeof window.cogent
const sessionId = 'layout-fixture'
useHomeStore.setState({ session: { kind: 'chat', chatId: sessionId } })
useChatStore.setState({
  activeSessionId: sessionId,
  sessions: [{ id: sessionId, title: '窄面板回归', createdAt: 0, updatedAt: 0, planEnabled: true, selectionRevision: 1,
    selection: { model: { provider: 'deepseek', id: 'deepseek-model-with-a-long-name-for-layout-testing' }, thinkingLevel: 'off' } }],
  bySession: { [sessionId]: { ...emptyBucket(), runtime: { ...emptyBucket().runtime, appliedSelection: {
    selection: { model: { provider: 'deepseek', id: 'deepseek-model-with-a-long-name-for-layout-testing' }, thinkingLevel: 'off' },
    contextWindow: 128000, compactionThresholdRatio: 0.872 } }, messages: messages.map((message) => message.id === 'a2'
    ? { ...message, usage: { input: 40_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 40_100 } }
    : message) } },
})
useEngineStore.setState({
  loaded: true,
  models: [{ id: 'deepseek-model-with-a-long-name-for-layout-testing', name: '测试模型', provider: 'deepseek', reasoning: false, thinkingLevels: ['off'], contextWindow: 128_000, maxTokens: 8192 }],
  keyConfigured: { deepseek: true }, defaultProviderId: 'deepseek', defaultModelId: 'deepseek-model-with-a-long-name-for-layout-testing',
})

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
// 下一次 rAF 仍在本帧布局/RO 之前；跨两帧再检查观察者更新后的真实定位。
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
/** 等状态条件成立或超时：滚动管理器、库的吸底判定都要再走几帧，帧率高的窗口里两帧不一定够。 */
async function until(condition: () => boolean, message: string): Promise<void> {
  const started = performance.now()
  while (!condition()) {
    if (performance.now() - started > 3000) throw new Error(message)
    await frame()
  }
}
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

/** 视口里伸出内容盒右缘的节点，报错时点名用；只看几何，不区分是否被内层滚动容器裁切。 */
function overflowing(viewport: HTMLElement): string {
  const right = viewport.getBoundingClientRect().left + viewport.clientLeft + viewport.clientWidth
  return [...viewport.querySelectorAll<HTMLElement>('*')]
    .filter((node) => node.getClientRects().length > 0 && node.getBoundingClientRect().right > right + .5)
    .slice(0, 6)
    .map((node) => `${node.tagName.toLowerCase()}"${node.textContent.slice(0, 12)}"+${(node.getBoundingClientRect().right - right).toFixed(1)}`)
    .join(' | ')
}

// 像素采样（?pixels）要有 test:chat-layout-browser 的驱动截帧配合；入口矩阵（?driver）只验自检出口。
const pixels = new URLSearchParams(location.search).has('pixels')

function SidebarFixture() {
  useScrollbarAutoHide()
  return <HomeSidebar />
}

async function checkSidebarGutter() {
  const sessions = useChatStore.getState().sessions
  const projectState = useProjectStore.getState()
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;top:0;left:0;height:320px'
  document.body.append(host)
  const sidebarRoot = createRoot(host)
  const results = []
  // 导航只消费内存夹具，项目初载不接真实 Host。
  useProjectStore.setState({ projects: [], load: async () => {} })
  try {
    sidebarRoot.render(<SidebarFixture />)
    for (const width of [240, 360]) {
      host.style.width = `${width}px`
      for (const count of [0, 1, 40, 1]) {
        useChatStore.setState({ sessions: Array.from({ length: count }, (_, index) => ({
          id: `sidebar-${index}`, title: `布局回归会话 ${index}`, createdAt: index, updatedAt: index,
        })) })
        await frame()
        const list = host.querySelector<HTMLElement>('.overflow-y-auto')!
        const overflowing = list.scrollHeight > list.clientHeight
        const gutter = list.offsetWidth - list.clientWidth
        assert(overflowing === (count === 40), `${width}px / ${count}项：列表溢出状态错误`)
        assert(overflowing ? gutter > 0 : gutter === 0, `${width}px / ${count}项：滚动条占位 ${gutter}px`)
        const nativeColor = getComputedStyle(list).scrollbarColor
        if (overflowing) {
          assert(!list.matches(':hover'), '常显回归必须在鼠标位于列表外时执行')
          assert(getComputedStyle(list).scrollbarWidth === 'thin' && nativeColor !== 'auto',
            `${width}px：原生细滚动条未生效`)
        }
        list.scrollTop = list.scrollHeight
        assert(overflowing ? list.scrollTop > 0 : list.scrollTop === 0, `${width}px / ${count}项：列表滚动异常`)
        if (overflowing) {
          // 显式派发只验证捕获接线，避免后台窗口的原生 scroll 派发时机影响计时起点。
          list.dispatchEvent(new Event('scroll'))
          assert(list.hasAttribute('data-scrolling'), `${width}px：滚动未接入全局显隐计时器`)
          // 等过实际的 600ms 隐藏阈值，验证滑块不依赖滚动标记保持可见。
          await delay(700)
          assert(!list.hasAttribute('data-scrolling'), '静默后滚动标记未释放')
          assert(getComputedStyle(list).scrollbarColor === nativeColor,
            `${width}px：停止滚动后原生滚动条颜色改变`)
        }
        results.push({ sidebarWidth: width, sessions: count, gutter })
      }
    }
    return results
  } finally {
    sidebarRoot.unmount()
    host.remove()
    useChatStore.setState({ sessions })
    useProjectStore.setState(projectState, true)
  }
}

function App() {
  const root = useRef<HTMLDivElement>(null)
  const [report, setReport] = useState('正在测量…')
  useEffect(() => {
    // 与应用一致：全局管理器按滚动位置给视口写 data-scroll-*，渐隐遮罩由此才会真的出现。
    const stopFade = startScrollFadeEdges()
    let cancelled = false
    const run = async () => {
      const chat = root.current!
      const viewport = chat.querySelector<HTMLElement>('[data-slot=message-scroller-viewport]')!
      // 正文列 = 滚动流里的 log 层；输入卡与它同在常规流里（库只量这一层），不在这条列里。
      const body = chat.querySelector<HTMLElement>('[data-slot=chat-stack] > [role=log]')!
      const input = chat.querySelector<HTMLElement>('.chat-composer-column')!
      const index = chat.querySelector<HTMLElement>('.conversation-index')!
      const dock = chat.querySelector<HTMLElement>('[data-slot=chat-dock]')!
      const card = chat.querySelector<HTMLElement>('[data-slot=input-group][data-variant=composer]')!
      const scroller = chat.querySelector<HTMLElement>('[data-slot=message-scroller]')!
      const results = []
      // 重复缩窄/放宽，覆盖已有长消息重新换行，不只检查空容器首次布局。
      for (const width of [1100, 761, 760, 641, 640, 480, 340, 280, 240, 896, 340]) {
        document.documentElement.dataset.chatLayoutStage = `静态布局 ${width}px`
        chat.style.width = `${width}px`
        await frame()
        await delay(240)
        await Promise.allSettled(index.getAnimations().map((animation) => animation.finished))
        await frame()
        if (cancelled) return
        const c = chat.getBoundingClientRect(), b = body.getBoundingClientRect(), i = input.getBoundingClientRect()
        assert(b.left - c.left >= 27.9 && c.right - b.right >= 27.9, `${width}px 正文留白不足`)
        assert(i.left - c.left >= 21.9 && c.right - i.right >= 21.9, `${width}px 输入框留白不足`)
        const outset = b.left - i.left
        assert(outset >= 5.9 && outset <= 20.1 && Math.abs(i.right - b.right - outset) < .1, `${width}px 外扩不对称`)
        if (width >= 640) assert(Math.abs(outset - 20) < .1, `${width}px 宽屏未外扩20px`)
        assert(viewport.scrollWidth <= viewport.clientWidth + 1, `${width}px 视口横向溢出(${viewport.scrollWidth}/${viewport.clientWidth})：${overflowing(viewport)}`)
        const v = viewport.getBoundingClientRect()
        assert(b.left >= v.left + viewport.clientLeft + 14, `${width}px 正文贴近左槽`)
        assert(b.right <= v.left + viewport.clientLeft + viewport.clientWidth - 14, `${width}px 正文贴近右槽`)
        for (const node of chat.querySelectorAll<HTMLElement>('[data-slot=bubble-content], .md-body p, [data-slot=message-footer]')) {
          const rect = node.getBoundingClientRect()
          assert(rect.left >= b.left - .1 && rect.right <= b.right + .1, `${width}px 消息右缘越界`)
          assert(node.scrollWidth <= node.clientWidth + 1, `${width}px 消息内部横向溢出`)
        }
        assert(parseFloat(getComputedStyle(index).width) === (width > 760 ? 24 : 0), `${width}px 索引边界错误`)
        const toolbar = chat.querySelector<HTMLElement>('.composer-toolbar')!
        assert(toolbar.scrollWidth <= toolbar.clientWidth + 1, `${width}px 工具行横向溢出`)
        const controls = [...toolbar.querySelectorAll<HTMLButtonElement>('button')].filter((button) => button.getClientRects().length > 0)
        for (const button of controls) {
          const rect = button.getBoundingClientRect()
          assert(rect.left >= i.left && rect.right <= i.right, `${width}px 按钮越出输入框：${button.ariaLabel}`)
        }
        const visible = (node: Element) => getComputedStyle(node).display !== 'none'
        assert(visible(toolbar.querySelector('.composer-context-trigger')!), `${width}px 上下文按钮不可见`)
        assert(visible(toolbar.querySelector('.context-ring')!), `${width}px 上下文圆环不可见`)
        for (const label of toolbar.querySelectorAll('.composer-label,.composer-chevron')) {
          assert(visible(label) === (width > 640), `${width}px 文字/箭头切换错误`)
        }
        // 输入卡停靠：在滚动视口内、下沿与视口下沿重合，视口下方固定留 16px。
        // 视口处于可上滚状态（管理器已写 data-scroll-top）却不能挂遮罩：遮罩会让卡片的
        // backdrop-filter 采不到后面的消息，卡面只透明不模糊。顶部渐隐改由滚动根的叠层承担。
        const k = card.getBoundingClientRect()
        assert(viewport.contains(dock) && dock.contains(input) && viewport.hasAttribute('data-chat-dock'), `${width}px 输入卡未停进滚动视口`)
        // 库按内容槽的直接子节点量滚动范围：除库自己的 spacer 外只能有滚动流一层，
        // sticky 卡片不能直接挂在内容槽下。
        const measured = [...(chat.querySelector('[data-slot=message-scroller-content]')!.children)]
          .filter((node) => !node.hasAttribute('data-message-scroller-spacer'))
        assert(measured.length === 1 && measured[0].contains(dock), `${width}px 内容槽下出现了滚动流以外的直接子节点`)
        assert(dock.contains(chat.querySelector('[data-slot=message-scroller-button]')), `${width}px 回底圆钮未随停靠层`)
        assert(Math.abs(k.bottom - v.bottom) < .5, `${width}px 输入卡下沿未贴视口下沿：${k.bottom - v.bottom}`)
        assert(Math.abs(c.bottom - v.bottom - 16) < .5, `${width}px 视口下方留白不是 16px：${c.bottom - v.bottom}`)
        assert(viewport.hasAttribute('data-scroll-top'), `${width}px 贴底长内容没有进入可上滚状态`)
        assert(getComputedStyle(viewport).maskImage === 'none', `${width}px 停靠后视口仍挂着渐隐遮罩`)
        assert(getComputedStyle(scroller, '::before').opacity === '1', `${width}px 顶部渐隐叠层没有随离顶状态显示`)
        results.push({ width, bodyMargin: b.left - c.left, inputMargin: i.left - c.left, outset, toolbarWidth: toolbar.clientWidth })
      }
      // 停靠的两种位置：离底时 sticky 贴视口下沿，正文从卡片后面滚过；到底后回到内容末位，
      // 末条消息连同呼吸垫完整停在卡片上方。玻璃面的样式值随「浮层毛玻璃」变量。
      document.documentElement.dataset.chatLayoutStage = '输入卡停靠'
      chat.style.width = '896px'
      await frame()
      await delay(240)
      await frame()
      const log = body
      const cardBox = () => card.getBoundingClientRect()
      const view = () => viewport.getBoundingClientRect()
      assert(viewport.scrollHeight > viewport.clientHeight, '停靠回归需要可滚动内容')
      viewport.scrollTop = 0
      await until(() => !viewport.hasAttribute('data-scroll-top'), '到顶后视口没有退出可上滚状态')
      assert(Math.abs(cardBox().bottom - view().bottom) < .5, '离底时输入卡没有贴在视口下沿')
      assert(log.getBoundingClientRect().bottom > view().bottom + 40, '离底时正文没有伸到输入卡后面')
      assert(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 200, '离底位移不足')
      // 顶部叠层与原遮罩同条件：到顶不渐隐，离顶才渐隐。
      const fade = () => getComputedStyle(scroller, '::before').opacity
      assert(fade() === '0', '到顶时顶部渐隐叠层仍然显示')
      viewport.scrollTop = 200
      await until(() => viewport.hasAttribute('data-scroll-top'), '离顶后视口没有进入可上滚状态')
      assert(fade() === '1', '离顶后顶部渐隐叠层没有显示')
      assert(getComputedStyle(viewport).maskImage === 'none', '离顶后停靠视口又挂上了遮罩')
      // 回底圆钮挂在停靠层上沿之外。入场动画走 transition：先关过渡再量终态几何。
      const returnButton = chat.querySelector<HTMLButtonElement>('[data-slot=message-scroller-button]')!
      await until(() => !returnButton.inert, '离底后回底按钮未就绪')
      const noTransition = document.createElement('style')
      noTransition.textContent = '*{transition:none!important}'
      document.head.append(noTransition)
      await frame()
      const rb = returnButton.getBoundingClientRect()
      assert(rb.height > 0 && Math.abs(rb.bottom - (cardBox().top - 16)) < 1, `回底圆钮没有停在输入卡上方 16px：${JSON.stringify({ button: { top: rb.top, bottom: rb.bottom, height: rb.height }, card: { top: cardBox().top } })}`)
      noTransition.remove()
      // 用户回底：显式回底恢复跟随，后面的工作行用例继续建立在跟随态上。
      returnButton.click()
      await until(() => Math.abs(log.getBoundingClientRect().bottom - cardBox().top) < 1, '到底后输入卡没有回到内容末位')
      // 回底圆钮只看离底距离：卡片钉在视口下沿不能把"还能向下滚"的判定撑出一个卡高的死区。
      await until(() => returnButton.inert, '到底后回底按钮没有收起')
      viewport.scrollTop -= 40
      await until(() => !returnButton.inert, '离底 40px 时回底按钮未出现：死区被卡高撑大')
      returnButton.click()
      await until(() => returnButton.inert && Math.abs(log.getBoundingClientRect().bottom - cardBox().top) < 1, '再次回底后输入卡没有回到内容末位')
      // 呼吸垫（正文列 pb-6）在卡片上方完整露出：最后一回合连同用量行不压在卡片后面。
      const lastTurnBottom = log.lastElementChild!.getBoundingClientRect().bottom
      assert(Math.abs(lastTurnBottom - (cardBox().top - 24)) < 1, `末回合到卡片上沿不是 24px：${lastTurnBottom - cardBox().top}`)
      // 玻璃面跟随「浮层毛玻璃」：变量由外观投影写在 html 上，这里直接投影同一组值。
      // 卡面底色走 transition-colors（150ms）：等过渡播完再读终值。
      const doc = document.documentElement
      const opaque = getComputedStyle(card).backgroundColor
      doc.style.setProperty('--popover-glass', 'oklch(1 0 0 / 0.62)')
      doc.style.setProperty('--popover-glass-blur', '10px')
      doc.style.setProperty('--popover-glass-saturate', '1.4')
      doc.toggleAttribute('data-popover-glass', true)
      await delay(300)
      await frame()
      const glass = getComputedStyle(card)
      assert(glass.backdropFilter === 'blur(10px) saturate(1.4)', `输入卡未应用毛玻璃：${glass.backdropFilter}`)
      const glassColor = glass.backgroundColor
      assert(glassColor !== opaque && glassColor.includes('0.62'), `输入卡底色未透光：${glassColor}`)
      doc.toggleAttribute('data-popover-glass', false)
      doc.style.removeProperty('--popover-glass')
      doc.style.removeProperty('--popover-glass-blur')
      doc.style.removeProperty('--popover-glass-saturate')
      await delay(300)
      await frame()
      const restored = getComputedStyle(card)
      assert(restored.backgroundColor === opaque && restored.backdropFilter === 'none', '关闭毛玻璃后输入卡未回落实色')
      results.push({ composerDock: '离底贴底、末回合露出、玻璃随浮层设置', glass: glassColor, opaque })
      const updateRuntime = (running: boolean, stopping = false) => useChatStore.setState((state) => ({
        bySession: { ...state.bySession, [sessionId]: {
          ...state.bySession[sessionId]!, runtime: { ...emptyBucket().runtime, running, stopping },
        } },
      }))
      const workingRow = () => chat.querySelector<HTMLElement>('[data-slot=message-scroller-pinned-row]')
      const assertVisible = (row: HTMLElement, stage: string) => {
        const r = row.getBoundingClientRect(), v = viewport.getBoundingClientRect()
        assert(r.height > 0 && r.top >= v.top && r.bottom <= v.bottom && r.left >= v.left && r.right <= v.right,
          `工作行越出真实视口：${JSON.stringify({ stage, row: { top: r.top, bottom: r.bottom, left: r.left, right: r.right }, viewport: { top: v.top, bottom: v.bottom, left: v.left, right: v.right }, style: row.getAttribute('style') })}`)
        assert(row.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)), '工作行虽在视口内却被裁切或遮挡')
      }
      updateRuntime(true)
      // 不同面板起点同时覆盖顶部工具栏、左侧栏和分数 CSS 像素；仅在原点检查会漏掉 fixed 坐标系错配。
      for (const [width, left, top] of [[896, 180, 40], [640, 50.5, 16.5], [340, 220, 0], [280, 24, 24]]) {
        document.documentElement.dataset.chatLayoutStage = `工作行 ${width}px`
        chat.style.width = `${width}px`
        chat.style.marginLeft = `${left}px`
        chat.style.marginTop = `${top}px`
        await delay(120)
        await frame()
        const row = workingRow()!
        assert(row.style.position === 'fixed', `${width}px 长内容没有进入跟随定位`)
        assertVisible(row, `${width}px 初始`)
        const beforeClock = row.textContent
        // 分秒档只到整秒：读数至多 1s 才变一次（本页走到这里常已过一分钟），等变化而不是等固定 180ms。
        for (let waited = 0; waited < 1_500 && row.textContent === beforeClock; waited += 50) await delay(50)
        assert(row.textContent !== beforeClock, '可见工作行的计时器未更新')
        useChatStore.setState((state) => ({ bySession: { ...state.bySession, [sessionId]: {
          ...state.bySession[sessionId]!, messages: state.bySession[sessionId]!.messages.map((message) =>
            message.type === undefined && message.id === 'a2' ? { ...message, content: message.content + '\n\n继续增长的正文。'.repeat(8) } : message),
        } } }))
        await delay(120)
        assert(workingRow() === row, '内容增长重挂工作行')
        assertVisible(row, `${width}px 增长`)
        viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        assert(row.style.position === '', '阅读意图没有同步归流')
        // 合成 wheel 不执行原生滚动，补上真实位移才能验证离底后的回底按钮。
        viewport.scrollTop -= 100
        viewport.dispatchEvent(new Event('scroll'))
        // 库按钮仅在 active 提交后接收点击；同栈点尚为 inert 的按钮不代表用户回底。
        const returnButton = chat.querySelector<HTMLButtonElement>('[data-slot=message-scroller-button]')!
        await until(() => !returnButton.inert, '离底后回底按钮未就绪')
        returnButton.click()
        await until(() => workingRow() === row && row.style.position === 'fixed', '显式回底时工作行丢失或重挂')
        assertVisible(row, `${width}px 回底`)
        results.push({ width, left, top, workingLine: '可见、走时、增长与阅读切换通过' })
      }
      updateRuntime(true, true)
      document.documentElement.dataset.chatLayoutStage = '停止与短回复'
      await frame()
      assert(workingRow()!.textContent.includes('正在停止'), '停止在途未显示工作状态')
      updateRuntime(false)
      await frame()
      assert(workingRow() === null, '终态残留工作行')
      chat.style.width = '896px'
      chat.style.height = '650px'
      useChatStore.setState((state) => ({ bySession: { ...state.bySession, [sessionId]: {
        ...emptyBucket(), messages: [messages[2], { ...messages[3], content: '短回复' }],
        runtime: { ...emptyBucket().runtime, running: true },
      } } }))
      await delay(120)
      const shortRow = workingRow()!
      assert(shortRow.style.position === '', '短内容不应固定到底部')
      assertVisible(shortRow, '短内容')
      results.push({ workingLine: '短内容随正文、停止在途与终态清理通过' })
      // 面板占位：输入卡卸载后视口退出停靠，渐隐遮罩回来、顶部叠层收起。
      document.documentElement.dataset.chatLayoutStage = '面板占位恢复遮罩'
      useChatStore.setState((state) => ({ bySession: { ...state.bySession, [sessionId]: {
        ...emptyBucket(), messages,
        pendingQuestions: [{ requestId: 'question', questions: [{ question: '继续吗', options: [{ label: '继续' }] }] }],
      } } }))
      await delay(240)
      await frame()
      assert(chat.querySelector('[data-slot=chat-dock]') === null && !viewport.hasAttribute('data-chat-dock'), '面板占位时输入卡仍在停靠')
      // 无停靠时内容换长不会自动贴底，显式下滚一段让视口离顶。
      assert(viewport.scrollHeight > viewport.clientHeight, '面板占位回归需要可滚动内容')
      viewport.scrollTop = 200
      await until(() => viewport.hasAttribute('data-scroll-top'), '面板占位下滚后视口没有进入可上滚状态')
      const restoredMask = getComputedStyle(viewport).maskImage
      assert(restoredMask.startsWith('linear-gradient'), `面板占位后视口没有恢复渐隐遮罩：${restoredMask}`)
      assert(getComputedStyle(scroller, '::before').opacity === '0', '面板占位时顶部叠层没有收起')
      results.push({ composerPanel: '面板占位恢复遮罩、叠层收起' })
      document.documentElement.dataset.chatLayoutStage = '会话列表滚动条占位'
      results.push(...await checkSidebarGutter())
      if (pixels) {
        // 毛玻璃的像素采样：页面读不到合成后的像素，把采样区交给驱动截两帧，算横向亮度梯度。
        // 采样区取输入行右半（占位文案到不了这里），先把最长的一段正文挪到卡片后面并核对几何；
        // 一帧按设置的模糊，一帧关掉 backdrop-filter 作对照，对照必须清晰，否则采样本身无效。
        // 只查样式值不够：样式值全对而卡面不模糊，这次就是这么漏过去的。
        document.documentElement.dataset.chatLayoutStage = '输入卡毛玻璃'
        const glassDoc = document.documentElement
        glassDoc.style.setProperty('--popover-glass', 'oklch(1 0 0 / 0.62)')
        glassDoc.style.setProperty('--popover-glass-blur', '10px')
        glassDoc.style.setProperty('--popover-glass-saturate', '1.4')
        glassDoc.toggleAttribute('data-popover-glass', true)
        useChatStore.setState((state) => ({ bySession: { ...state.bySession, [sessionId]: { ...emptyBucket(), messages } } }))
        await delay(400)
        await frame()
        // 面板占位期间输入卡卸载过，重挂后是另一个节点。
        const glassCard = chat.querySelector<HTMLElement>('[data-slot=input-group][data-variant=composer]')!
        viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        const paragraph = [...viewport.querySelectorAll<HTMLElement>('.md-body p')].sort((a, b) => b.offsetHeight - a.offsetHeight)[0]
        const g = glassCard.getBoundingClientRect()
        viewport.scrollTop += paragraph.getBoundingClientRect().top - g.top + (paragraph.offsetHeight - g.height) / 2
        await delay(600)
        await frame()
        const glassBox = glassCard.getBoundingClientRect()
        const sample = { left: glassBox.left + glassBox.width * 0.56, top: glassBox.top + 18, right: glassBox.right - 28, bottom: glassBox.top + 46 }
        const p = paragraph.getBoundingClientRect()
        assert(p.left <= sample.left && p.right >= sample.right && p.top <= sample.top && p.bottom >= sample.bottom,
          `采样区没有压到正文：${JSON.stringify({ sample, paragraph: { left: p.left, top: p.top, right: p.right, bottom: p.bottom }, scrollTop: viewport.scrollTop })}`)
        const glassMetric = await new Promise<GlassMetric>((resolve) => {
          window.chatLayoutGlassRect = { ...sample, scale: window.devicePixelRatio, cssWidth: window.innerWidth }
          window.chatLayoutGlassDone = resolve
        })
        const sharp = glassMetric.unfiltered.max
        assert(sharp > 30, `对照帧没有采到文字，采样无效：${JSON.stringify(glassMetric)}`)
        assert(glassMetric.blurred.max < sharp / 4, `输入卡后面的正文没有被模糊：${JSON.stringify(glassMetric)}`)
        results.push({ composerGlass: glassMetric })
      }
      // 短内容 + 更高的视口（2026-12-08 用户实况：拉高窗口后输入卡下方留白）：
      // 内容槽显式撑满视口，停靠卡仍贴视口下沿。
      document.documentElement.dataset.chatLayoutStage = '短内容贴底'
      useChatStore.setState((state) => ({
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...state.bySession[sessionId]!,
            messages: [
              { id: 'short-u', role: 'user', timestamp: Date.now(), content: '你好' },
              { id: 'short-a', role: 'assistant', timestamp: Date.now() + 1, content: '你好！有什么可以帮你？' },
            ],
            runtime: { ...emptyBucket().runtime },
            turnOutcomes: {},
          },
        },
      }))
      root.current!.style.width = '896px'
      root.current!.style.height = '900px'
      chat.style.marginLeft = '0'
      await frame()
      await delay(240)
      await frame()
      const shortView = viewport.getBoundingClientRect()
      const shortCard = chat.querySelector<HTMLElement>('[data-slot=input-group][data-variant=composer]')!
      assert(shortView.height > 700, `短内容视口高度不足：${shortView.height}`)
      assert(Math.abs(shortCard.getBoundingClientRect().bottom - shortView.bottom) < .5,
        `短内容输入卡未贴视口下沿：${shortCard.getBoundingClientRect().bottom - shortView.bottom}`)
      results.push({ shortContentDock: '内容槽撑满、输入卡贴底' })
      window.chatLayoutResult = { passed: true, results }
      setReport(`全部通过：真实 HomeChat 缩放、工作行可见性${pixels ? '与输入卡毛玻璃像素采样' : ''}\n${JSON.stringify(results, null, 2)}`)
    }
    void run().catch((error: unknown) => {
      window.chatLayoutResult = { passed: false, error: String(error) }
      setReport(String(error))
    })
    return () => { cancelled = true; stopFade() }
  }, [])
  return <>
    <div className="flex gap-2">
      <button onClick={() => { root.current!.style.width = '1100px' }}>宽面板预览</button>
      <button onClick={() => useChatStore.setState((state) => ({ bySession: { ...state.bySession, [sessionId]: {
        ...state.bySession[sessionId]!, runtime: { ...emptyBucket().runtime, running: true },
      } } }))}>末轮生成中</button>
      <button onClick={() => useChatStore.setState((state) => ({ bySession: { ...state.bySession, [sessionId]: {
        ...state.bySession[sessionId]!, runtime: { ...emptyBucket().runtime }, turnOutcomes: { u2: 'completed' },
      } } }))}>末轮完成</button>
    </div>
    <pre id="layout-report" style={{ height: 180, overflow: 'auto' }}>{report}</pre>
    <div ref={root} style={{ width: 1100, height: 530 }}>
      {/* 会话头已挂到应用头部（ChatHeader / AppHeader），对话本体自测不再带头部 */}
      <HomeChat />
    </div>
  </>
}
createRoot(document.getElementById('root')!).render(<App />)
