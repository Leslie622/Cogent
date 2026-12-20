/** 输入受理时冻结页面身份。相同地址或标题的重建页没有原实例的授权。 */
import { randomBytes } from 'node:crypto'
import type { WebContents } from 'electron'
import type { AgentSubmitParams, BrowserCommand, WebReferenceSource, WorkspaceStatus } from '../../../../protocol'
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

export class BrowserTargets {
  private readonly targets = new Map<string, Target>()
  private sharing: boolean
  private readonly links: string[] = []
  readonly initial?: Tab
  constructor(private readonly runtime: BrowserTabRuntime, readonly owner: WebContents, readonly input: AgentSubmitParams, snapshot?: WorkspaceStatus) {
    this.sharing = snapshot !== undefined && snapshot.status !== 'disabled'
    if (snapshot) this.addWorkspacePage(snapshot)
    for (const match of (typeof input.text === 'string' ? input.text : '').matchAll(/https?:\/\/[^\s<>"'）】，；。]+/giu)) {
      const raw = match[0].replace(/[),.;!?]+$/u, '')
      if (this.links.length === 16) break
      if (raw.length > 4096) continue
      try {
        const url = new URL(raw)
        if (runtime.controlUrl(url.href) && !this.links.includes(url.href)) this.links.push(url.href)
      } catch { /* 忽略无法解析的地址 */ }
    }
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
    if (this.runtime.controlTab(this.owner, this.input.sessionId, tab.state.tabId) !== tab ||
        siteOf(tab) !== target.site) throw new ControlError('原网页已关闭、重建或更换站点，请重新选择')
    return target
  }
}

export function describe(command: BrowserCommand, target: Target) {
  const label = command.kind === 'act' && command.action === 'batch' ? '填写表单，可能自动保存'
    : command.kind === 'act' && command.action === 'download' ? '下载文件并由用户选择保存位置'
    : command.kind === 'act' && command.action === 'upload' ? '选择文件，网页可能立即上传'
      : command.kind === 'act' && command.action === 'follow' ? '跟随链接'
      : command.kind === 'act' && command.action === 'back' ? '返回上一页'
        : command.kind === 'act' && command.action === 'forward' ? '前进一页'
    : command.kind === 'act' && command.action === 'click' ? '点击控件，可能提交'
      : command.kind === 'act' && command.action === 'scroll' ? '滚动页面'
        : command.kind === 'observe' ? '读取可见内容和样式' + (command.picture ? '及局部图' : '') + (command.diagnostics ? '及错误摘要' : '')
    : command.kind === 'verify' ? '核对实际样式' : command.action === 'display' ? '展示网页'
      : command.action === 'reveal' ? '滚动至引用位置' : '刷新网页'
  const source = command.target.startsWith('ref:') ? '引用 ' + command.target.slice(4) + ' · ' : ''
  return label + ' · ' + source + target.site + ' · ' + publicText(target.tab.state.title, 64)
}
