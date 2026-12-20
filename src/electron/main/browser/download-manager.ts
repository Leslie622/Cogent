/** DownloadManager 拥有本域资源与顺序，通过窄端口消费标签和窗口能力。 */
import { shell, type DownloadItem, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { type BrowserDownload, type BrowserEvent } from '../../../shared/browser'
import type { Download, Profile, Tab } from './state'
import { desktopInstance } from '../application/context'
interface Context {
  readonly ownerForGuest: (guest: WebContents) => Tab | undefined
  readonly send: (tab: Tab, event: BrowserEvent) => void
  readonly destroy: (tab: Tab) => void
  readonly tab: (owner: WebContents, lease: string) => Tab
}
export class DownloadManager {
  constructor(private readonly context: Context) { }

  readonly downloads = new Map<string, Download>()


  trackDownload(profile: Profile, item: DownloadItem, guest: WebContents): void {
    const tab = this.context.ownerForGuest(guest)
    if (!tab) { item.cancel(); return }
    // 原生对话框支持仅传文件名；系统下载目录可能被删除或在隔离用户资料下不可用。
    // 让对话框选择初始目录，避免路径查询异常从 Session 事件逃逸到主进程。
    item.setSaveDialogOptions({ title: '保存下载文件', defaultPath: item.getFilename(), properties: ['showOverwriteConfirmation', 'createDirectory'] })
    const instance = desktopInstance()
    if (instance) {
      // Electron owns this native save dialog. Its first progress/done event is
      // the observable end of choosing a path; do not hold the modal guard for
      // the whole network transfer.
      void instance.withModal(tab.owner, () => new Promise<void>(resolve => {
        const release = (): void => {
          item.removeListener('updated', release); item.removeListener('done', release)
          instance.signal.removeEventListener('abort', release); resolve()
        }
        item.once('updated', release); item.once('done', release)
        instance.signal.addEventListener('abort', release, { once: true })
      })).catch(error => console.error('下载保存交互已失效:', error))
    }
    const state: BrowserDownload = { id: randomUUID(), tabId: tab.state.tabId, name: item.getFilename(), received: 0, total: item.getTotalBytes(), state: 'progressing', paused: false, path: '' }
    const effects = tab.controlEffects?.source === guest ? tab.controlEffects : undefined
    const download: Download = { profile, tab, item, state, done: false, browserActionId: effects?.actionId }
    this.downloads.set(state.id, download)
    const publish = () => {
      state.received = item.getReceivedBytes(); state.total = item.getTotalBytes(); state.paused = item.isPaused(); state.path = item.getSavePath()
      if (tab.controlEffects === effects) effects?.publish({ kind: 'download', item: { ...state } })
      this.context.send(tab, { type: 'download', scopeId: tab.state.scopeId, tabId: tab.state.tabId, download: { ...state } })
    }
    const updated = (_event: Electron.Event, status: string): void => { if (status === 'interrupted') state.state = 'interrupted'; publish() }
    item.on('updated', updated)
    item.once('done', (_event, status) => {
      download.done = true; state.state = status; publish()
      item.removeListener('updated', updated)
      delete download.tab
      if (tab.state.held && !this.activeDownloads(tab).length) this.context.destroy(tab)
      const completed = [...this.downloads.values()].filter(value => value.done)
      for (const value of completed.slice(0, Math.max(0, completed.length - 100))) this.downloads.delete(value.state.id)
    })
    publish()
  }

  activeDownloads(tab: Tab): Download[] { return [...this.downloads.values()].filter(download => download.tab === tab && !download.done) }

  listDownloads(owner: WebContents, lease: string): BrowserDownload[] {
    const tab = this.context.tab(owner, lease)
    return [...this.downloads.values()].filter(value => value.profile === tab.profile).map(value => ({ ...value.state }))
  }

  async download(owner: WebContents, lease: string, id: string, action: 'cancel' | 'pause' | 'resume' | 'open' | 'reveal'): Promise<void> {
    const tab = this.context.tab(owner, lease), value = this.downloads.get(id)
    if (!value || value.profile !== tab.profile) throw new Error('下载任务不属于当前浏览组')
    if (action === 'cancel' && !value.done) value.item.cancel()
    if (action === 'pause' && !value.done) value.item.pause()
    if (action === 'resume' && !value.done) value.item.resume()
    if (action === 'open' || action === 'reveal') {
      if (value.state.state !== 'completed') throw new Error('下载尚未完成')
      if (action === 'reveal') shell.showItemInFolder(value.state.path)
      else { const message = await shell.openPath(value.state.path); if (message) throw new Error(message) }
    }
  }
}
