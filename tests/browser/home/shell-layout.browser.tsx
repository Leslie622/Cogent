/** iframe 提供真实窗口宽度；覆盖两侧自动折叠、手动意图恢复及 400px 工具栏。 */
import { createRoot } from 'react-dom/client'
import { AppShell } from '@/features/shell/AppShell'
import { emptyBucket, useChatStore } from '@/stores/chat'
import { useHomeStore } from '@/stores/home'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'
import { useWorkspaceStore } from '@/stores/workspace'
import { chatDraftId, EMPTY_DRAFT, useAttachmentStore } from '@/stores/attachments'
import '@/globals.css'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

async function run() {
  if (new URLSearchParams(location.search).has('frame')) {
    window.cogent = { onWindowState: () => () => {}, onEngineEvent: () => () => {}, onBrowserEvent: () => () => {} } as unknown as typeof window.cogent
    useProjectStore.setState({ load: async () => {}, loaded: true })
    useWorkspaceStore.getState().setScope('shell-fixture')
    // 验证用户明确选择的宽度保留，不把历史默认380px当成当前默认值。
    useWorkspaceStore.getState().setLayout({ width: 380, collapsed: true })
    useHomeStore.setState({ session: { kind: 'chat', chatId: 'shell-fixture' } })
    useAttachmentStore.setState({ drafts: { [chatDraftId('shell-fixture')]: { ...EMPTY_DRAFT, loaded: true } } })
    useChatStore.setState({ activeSessionId: 'shell-fixture', sessions: [{ id: 'shell-fixture', title: '缩窗后保留对话', createdAt: 0, updatedAt: 0, planEnabled: true,
      selectionRevision: 1, selection: { model: { provider: 'deepseek', id: 'deepseek-flash' }, thinkingLevel: 'off' } }], bySession: {
      'shell-fixture': { ...emptyBucket(), runtime: { ...emptyBucket().runtime, appliedSelection: {
        selection: { model: { provider: 'deepseek', id: 'deepseek-flash' }, thinkingLevel: 'off' }, contextWindow: 128000, compactionThresholdRatio: 0.872 } }, messages: [
        { id: 'u1', role: 'user', content: '你好', timestamp: 0 },
        { id: 'a1', role: 'assistant', content: '窗口缩小到 400px 后，对话和输入区仍然可用。', timestamp: 1, usage: { input: 40_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 40_100 } },
      ] },
    } })
    useEngineStore.setState({
      loaded: true,
      models: [{ id: 'deepseek-flash', name: 'DeepSeek', provider: 'deepseek', reasoning: false, thinkingLevels: ['off'], contextWindow: 128_000, maxTokens: 8192 }],
      keyConfigured: { deepseek: true }, defaultProviderId: 'deepseek', defaultModelId: 'deepseek-flash',
    })
    createRoot(document.getElementById('root')!).render(<AppShell />)
    return
  }

  const report = document.createElement('pre')
  report.id = 'shell-layout-report'
  report.style.cssText = 'height:140px;overflow:auto'
  report.textContent = '正在验证真实 AppShell 缩窗…'
  const iframe = document.createElement('iframe')
  iframe.style.cssText = 'width:1240px;height:600px;border:0;display:block'
  iframe.src = `${location.pathname}?frame`
  document.getElementById('root')!.append(report, iframe)
  await new Promise<void>((resolve) => iframe.addEventListener('load', () => resolve(), { once: true }))
  const doc = iframe.contentDocument!
  const button = (label: string) => doc.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const rect = (selector: string) => doc.querySelector<HTMLElement>(selector)!.getBoundingClientRect()
  const workspaceClosed = () => {
    const panel = doc.querySelector<HTMLElement>('[data-home-tabs]')
    // 分数DPR下零内容宽仍有一个设备像素边框；必须同时不可见且不可交互。
    return panel !== null && panel.getBoundingClientRect().width <= 1 && panel.inert && iframe.contentWindow!.getComputedStyle(panel).visibility === 'hidden'
  }
  const rows = []
  const settleLayout = async () => {
    await new Promise<void>((resolve) => iframe.contentWindow!.requestAnimationFrame(() => resolve()))
    await Promise.allSettled(doc.getAnimations().filter((animation) => animation.constructor.name === 'CSSTransition').map((animation) => animation.finished))
    await new Promise<void>((resolve) => iframe.contentWindow!.requestAnimationFrame(() => resolve()))
  }
  const waitForLayout = async (ready: () => boolean) => {
    const started = performance.now()
    while (!ready()) {
      assert(performance.now() - started < 8000, '等待分栏布局超时')
      await delay(50)
    }
  }
  try {
    await waitForLayout(() => doc.querySelector('button[aria-label="展开标签页区"]') !== null)
    button('展开标签页区').click()
    await waitForLayout(() => doc.querySelector('[data-home-tabs]') !== null)
    await waitForLayout(() => Math.abs(rect('[data-home-tabs]').width - 380) < 1)
    await settleLayout()
    assert(rect('[data-home-tabs]').width >= 280, '宽窗未展开右侧标签页区')
    const style = (selector: string) => iframe.contentWindow!.getComputedStyle(doc.querySelector(selector)!)
    for (const size of [11, 14, 16]) {
      doc.documentElement.style.setProperty('--ui-font-size', `${size}px`)
      await settleLayout()
      const controls = doc.querySelectorAll<HTMLButtonElement>('.app-header-menus button')
      assert(Array.from(controls, control => control.textContent).join('/') === '视图/帮助', '头部文字菜单缺失')
      for (const control of controls) {
        const computed = iframe.contentWindow!.getComputedStyle(control)
        assert(parseFloat(computed.fontSize) === size, `头部 ${control.textContent} 没有使用正文阶`)
        assert(control.clientHeight - parseFloat(computed.paddingTop) - parseFloat(computed.paddingBottom) + 1 >= parseFloat(computed.lineHeight), '头部文字被固定高度裁切')
      }
    }
    doc.documentElement.style.removeProperty('--ui-font-size')
    await settleLayout()
    assert(style('main').borderTopLeftRadius === '14px', '内容主体未使用项目 radius-xl')
    const radiusProbe = doc.createElement('div')
    radiusProbe.style.cssText = 'position:absolute;visibility:hidden;border-radius:var(--radius-2xl)'
    doc.body.append(radiusProbe)
    const composerRadius = iframe.contentWindow!.getComputedStyle(radiusProbe).borderTopLeftRadius
    radiusProbe.remove()
    assert(style('[data-slot=input-group][data-variant=composer]').borderTopLeftRadius === composerRadius, '输入框未使用已约定的 composer 圆角')
    assert(style('button[aria-label="发送"]').borderTopLeftRadius === '8px', '发送按钮未使用 icon-sm 原生圆角')
    const draft = doc.querySelector<HTMLElement>('[data-chat-session] [contenteditable="true"]')!
    draft.focus()
    doc.execCommand('insertText', false, '缩窗时保留的草稿')
    await settleLayout()
    assert(draft.textContent === '缩窗时保留的草稿', '真实编辑器未接收草稿')
    for (const width of [1100, 760, 400, 1240]) {
      iframe.style.width = `${width}px`
      await waitForLayout(() => (width <= 760 ? rect('[data-sidebar-clip]').width === 0 : rect('[data-sidebar-clip]').width > 0)
        && (width <= 760 ? workspaceClosed() : Math.abs(rect('[data-home-tabs]').width - 380) < 1))
      await settleLayout()
      const sidebar = rect('[data-sidebar-clip]').width
      const tabs = rect('[data-home-tabs]').width
      const chat = rect('.home-chat').width
      assert(width <= 760 ? sidebar === 0 : sidebar > 0, `${width}px 会话侧栏显隐错误`)
      assert(width <= 760 ? workspaceClosed() : Math.abs(tabs - 380) < 1, `${width}px 标签页区显隐/原宽恢复错误`)
      assert(doc.documentElement.scrollWidth <= width + 1, `${width}px 应用横向溢出`)
      assert(doc.querySelector('[data-chat-session] [contenteditable="true"]') === draft && draft.textContent === '缩窗时保留的草稿', `${width}px 草稿或输入框身份丢失`)
      const close = button('关闭').getBoundingClientRect()
      assert(close.right <= width && close.left >= 0, `${width}px 窗口控制被挤出`)
      if (width === 400) {
        const context = button('上下文窗口用量：31.33%')
        assert(context.getBoundingClientRect().width > 0, '400px 上下文入口丢失')
        assert(iframe.contentWindow!.getComputedStyle(context.querySelector('.context-ring')!).display !== 'none', '400px 未使用上下文圆环')
        const input = rect('.chat-composer-column')
        for (const control of doc.querySelectorAll<HTMLButtonElement>('.composer-toolbar button')) {
          const box = control.getBoundingClientRect()
          assert(box.right <= input.right && box.left >= input.left, `400px 输入按钮越界：${control.ariaLabel}`)
          assert(box.bottom <= 600, `400×600px 输入按钮超出窗口下缘：${control.ariaLabel}`)
        }
        assert(button('展开侧边栏').disabled && !button('展开标签页区').disabled, '窄窗应收起左栏，并保留用户主动打开工作区的入口')
      }
      rows.push({ width, sidebar, tabs, chat })
    }
    // 手动收起后，跨断点不能把用户有意关闭的栏重新打开。
    button('折叠侧边栏').click()
    button('收起工作区').click()
    await waitForLayout(() => rect('[data-sidebar-clip]').width === 0 && workspaceClosed())
    await settleLayout()
    iframe.style.width = '400px'
    await delay(350)
    iframe.style.width = '1240px'
    await settleLayout()
    assert(rect('[data-sidebar-clip]').width === 0 && workspaceClosed(), '手动收起的栏被放宽窗口误恢复')
    report.textContent = `全部通过：头部文字11/14/16px正文阶 / 自动折叠 / 放宽恢复 / 手动收起保留 / 400px 头部与上下文\n${JSON.stringify(rows, null, 2)}`
    iframe.style.width = '400px'
  } catch (error) {
    const panel = doc.querySelector<HTMLElement>('[data-home-tabs]')
    report.textContent = `${String(error)}\n${JSON.stringify({ rows, viewport: doc.documentElement.clientWidth, narrow: iframe.contentWindow!.matchMedia('(max-width: 760px)').matches, sidebar: doc.querySelector('[data-sidebar-clip]')?.getBoundingClientRect().width, panel: panel && { width: panel.getBoundingClientRect().width, inert: panel.inert, visibility: iframe.contentWindow!.getComputedStyle(panel).visibility } }, null, 2)}`
  }
}
void run()
