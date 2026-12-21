/** 输入受理时记录页面身份。同标签正常导航同步更新 site，不误杀已有句柄。 */
import { randomBytes } from 'node:crypto'
import type { WebContents } from 'electron'
import type { AgentSubmitParams, BrowserCommand, WebReferenceSource, WorkspaceStatus } from '../../../../protocol'
import { normalizeBrowserOpenUrl } from '../../../../shared/browser'
import { publicText } from '../inspection/identity'
import type { BrowserTabRuntime } from '../runtime'
import type { Tab } from '../state'

export class ControlError extends Error {}
export interface Target {
  page: string
  tab: Tab
  source?: WebReferenceSource
  explicit: boolean
  site: string
}
export const token = () => randomBytes(6).toString('hex')
export function siteOf(tab: Tab) {
  const url = new URL(tab.guest!.getURL())
  if (!['https:', 'http:', 'cogent-preview:'].includes(url.protocol) || url.username || url.password)
    throw new ControlError('当前页面来源不可用')
  return url.protocol === 'cogent-preview:' ? '本地预览' : url.origin
}

function extractMessageLinks(text: string, runtime: BrowserTabRuntime): string[] {
  const links: string[] = []
  const add = (candidate: string) => {
    if (links.length >= 16 || candidate.length > 2048) return
    try {
      const normalized = normalizeBrowserOpenUrl(candidate)
      if (runtime.controlUrl(normalized) && !links.includes(normalized)) links.push(normalized)
    } catch { /* 忽略无法解析的片段 */ }
  }
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'）】，；。]+/giu)) {
    add(match[0].replace(/[),.;!?]+$/u, ''))
  }
  // 补抓裸域名（含 www. 与 localhost:<port>），避免误抓普通文件名和小数。
  for (const match of text.matchAll(/(?<![/@\w.-])(?:www\.[a-z\d-]+(?:\.[a-z\d-]+)+|localhost:\d{2,5}|127(?:\.\d{1,3}){3}:\d{2,5})(?:\/[^\s<>"'）】，；。]*)?/giu)) {
    add(match[0].replace(/[),.;!?]+$/u, ''))
  }
  return links
}

export class BrowserTargets {
  private readonly targets = new Map<string, Target>()
  private sharing: boolean
  private readonly links: string[]
  readonly initial?: Tab
  constructor(private readonly runtime: BrowserTabRuntime, readonly owner: WebContents, readonly input: AgentSubmitParams, snapshot?: WorkspaceStatus) {
    this.sharing = snapshot !== undefined && snapshot.status !== 'disabled'
    if (snapshot) this.addWorkspacePage(snapshot)
    this.links = extractMessageLinks(typeof input.text === 'string' ? input.text : '', runtime)
    if (snapshot?.status === 'ok') {
      if (snapshot.visibleTabId) this.initial = this.register('visible', snapshot.visibleTabId)?.tab
      if (snapshot.selectedTabId) this.register('selected', snapshot.selectedTabId)
    }
    for (const [i, { source }] of input.references?.items.entries() ?? []) {
      if (source.kind === 'web') this.register('ref:' + (i + 1), source.tabId, source)
    }
  }
  addWorkspacePage(snapshot: WorkspaceStatus) {
    if (!this.sharing || snapshot.status !== 'ok') return
    for (const tab of snapshot.tabs) {
      if (tab.kind === 'browser' && !this.targets.has('tab:' + tab.id)) this.register('tab:' + tab.id, tab.id)
    }
  }
  get available() { return this.targets.size > 0 || this.links.length > 0 }
  link(name: string) {
    const url = this.links.at(Number(name.slice(5)) - 1)
    if (!url || !this.runtime.controlUrl(url)) throw new ControlError('本条消息里没有这个可打开的链接')
    return url
  }
  resolveUrl(raw: string) {
    let normalized: string
    try { normalized = normalizeBrowserOpenUrl(raw) }
    catch (error) { throw new ControlError(error instanceof Error ? error.message : '网址格式无效') }
    if (!this.runtime.controlUrl(normalized)) throw new ControlError('此地址协议或受保护端口不允许打开')
    return normalized
  }
  opened(tab: Tab) {
    const target = { page: 'page:' + token(), tab, explicit: true, site: siteOf(tab) }
    this.targets.set(target.page, target)
    return target
  }
  private register(name: string, tabId: string, source?: WebReferenceSource) {
    const tab = this.runtime.controlTab(this.owner, this.input.sessionId, tabId)
    if (!tab || (source && tab.state.referenceView !== source.viewId)) return
    let site
    try { site = siteOf(tab) } catch { return }
    const target: Target = { page: 'page:' + token(), tab, source, explicit: !!source, site }
    this.targets.set(name, target)
    this.targets.set(target.page, target)
    return target
  }
  restrict() {
    this.sharing = false
    for (const [name, target] of this.targets) if (!target.explicit) this.targets.delete(name)
  }
  get(name: string) {
    const target = this.targets.get(name)
    if (!target || !target.explicit && !this.sharing) throw new ControlError('没有可用的原网页，请重新选择或引用网页')
    const { tab } = target
    if (this.runtime.controlTab(this.owner, this.input.sessionId, tab.state.tabId) !== tab)
      throw new ControlError('原网页已关闭或重建，请重新选择')
    // 允许正常跨域跳转与重定向，实时同步目标站点用于展示。
    target.site = siteOf(tab)
    return target
  }
}

export function describe(command: BrowserCommand, target: Target) {
  let label: string
  if (command.kind === 'observe') {
    label = '查看网页' + (command.picture ? '及截图' : '') + (command.diagnostics ? '及诊断' : '')
  } else if (command.kind === 'verify') {
    label = '核对网页'
  } else {
    switch (command.action) {
      case 'batch': label = `执行 ${command.steps.length} 步操作`; break
      case 'fill': label = '输入文字'; break
      case 'select': label = '选择选项'; break
      case 'check': label = command.checked ? '勾选控件' : '取消勾选'; break
      case 'click': label = '点击' + (command.doubleClick ? '（双击）' : ''); break
      case 'press': label = '按键 ' + command.key; break
      case 'hover': label = '悬停'; break
      case 'drag': label = '拖拽'; break
      case 'scroll': label = '滚动页面'; break
      case 'wait': label = '等待网页状态'; break
      case 'dialog': label = command.decision === 'accept' ? '确认弹窗' : '取消弹窗'; break
      case 'resize': label = command.mode === 'fill' ? '恢复视口自适应' : `调整视口 ${command.width}×${command.height}`; break
      case 'colorScheme': label = '切换外观为 ' + command.scheme; break
      case 'open': label = '打开网址'; break
      case 'navigate': label = '跳转网址'; break
      case 'download': label = '下载文件'; break
      case 'upload': label = '选择上传文件'; break
      case 'follow': label = '跟随链接'; break
      case 'back': label = '返回上一页'; break
      case 'forward': label = '前进一页'; break
      case 'display': label = '展示网页'; break
      case 'reveal': label = '滚动至引用位置'; break
      case 'reload': label = '刷新网页'; break
    }
  }
  const source = command.target.startsWith('ref:') ? '引用 ' + command.target.slice(4) + ' · ' : ''
  return label + ' · ' + source + target.site + ' · ' + publicText(target.tab.state.title, 64)
}
