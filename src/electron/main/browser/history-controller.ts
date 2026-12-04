/** HistoryController 拥有本域资源与顺序，通过窄端口消费标签和窗口能力。 */
import { type WebContents } from 'electron'
import { type BrowserHistoryEntry, type BrowserState } from '../../../shared/browser'
import type { Tab } from './state'
interface Context {
  readonly tab: (owner: WebContents, lease: string) => Tab
  readonly guest: (tab: Tab) => WebContents
  readonly publish: (tab: Tab) => BrowserState
  readonly requireUrl: (url: string) => void
  readonly navigate: (owner: WebContents, lease: string, value: string) => Promise<BrowserState>
  readonly tabs: Map<string, Tab>
}
export class HistoryController {
  constructor(private readonly context: Context) { }


  history(owner: WebContents, lease: string): { entries: BrowserHistoryEntry[]; index: number } {
    const tab = this.context.tab(owner, lease), history = this.context.guest(tab).navigationHistory
    // HTML 临时 capability URL 不进入客户端存储；私密页完全不导出历史。
    if (tab.profile.private) return { entries: [], index: -1 }
    if (tab.restored) return { entries: tab.restored.entries.map(entry => ({ ...entry })), index: tab.restored.index }
    const all = history.getAllEntries(), active = history.getActiveIndex()
    const entries = all.filter(item => /^https?:/i.test(item.url)).map(item => ({ url: item.url, title: item.title }))
    const index = all.slice(0, active + 1).filter(item => /^https?:/i.test(item.url)).length - 1
    return { entries, index }
  }

  goTo(owner: WebContents, lease: string, index: number): BrowserState {
    const tab = this.context.tab(owner, lease), history = this.context.guest(tab).navigationHistory
    if (tab.restored) {
      if (index < 0 || index >= tab.restored.entries.length) throw new Error('网页历史位置已失效')
      this.traverseRestored(tab, index)
      return this.context.publish(tab)
    }
    if (index < 0 || index >= history.length()) throw new Error('网页历史位置已失效')
    const entries = history.getAllEntries().map((entry, nativeIndex) => ({ entry, nativeIndex })).filter(value => /^https?:/i.test(value.entry.url))
    if (!entries[index]) throw new Error('网页历史位置已失效')
    history.goToIndex(entries[index].nativeIndex)
    return this.context.publish(tab)
  }

  async restore(owner: WebContents, lease: string, entries: BrowserHistoryEntry[], index: number): Promise<BrowserState> {
    const tab = this.context.tab(owner, lease)
    for (const entry of entries) { if (!/^https?:/i.test(entry.url)) throw new Error('历史记录包含不允许恢复的协议'); this.context.requireUrl(entry.url) }
    if (index < 0 || index >= entries.length) throw new Error('网页历史位置已失效')
    // webview 的 bootstrap 已提交，Electron native restore 此时必拒绝。只恢复公开栈，
    // 首次只加载选中 URL；工具条回访重新导航，不伪造 POST/JS history/表单的内存恢复。
    tab.restored = { entries: entries.map(entry => ({ url: entry.url, title: entry.title })), index, pending: index, nativeIndex: this.context.guest(tab).navigationHistory.getActiveIndex() }
    return this.context.navigate(owner, lease, entries[index].url)
  }

  traverseRestored(tab: Tab, index: number): void {
    const history = tab.restored!
    history.pending = index
    void this.context.navigate(tab.owner, tab.state.lease, history.entries[index].url).catch(error => { if (this.context.tabs.has(tab.state.lease)) { tab.state.error = String(error); this.context.publish(tab) } })
  }

  recordNavigation(tab: Tab, inPage: boolean): void {
    const history = tab.restored
    if (!history) return
    const guest = this.context.guest(tab), url = guest.getURL()
    if (!/^https?:/i.test(url)) return
    const entry = { url, title: guest.getTitle() }, nativeIndex = guest.navigationHistory.getActiveIndex()
    if (history.pending !== undefined) { history.index = history.pending; history.entries[history.index] = entry; history.pending = undefined }
    else if (url === history.entries[history.index].url || inPage && nativeIndex === history.nativeIndex) history.entries[history.index] = entry
    else { history.entries = [...history.entries.slice(0, history.index + 1), entry]; history.index++ }
    history.nativeIndex = nativeIndex
  }
}
