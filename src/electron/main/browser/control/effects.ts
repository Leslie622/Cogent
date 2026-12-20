/** 只接收本步实际发起网页产生的浏览器事件。事后打开的同名下载不归这一步。 */
import type { BrowserDownload } from '../../../../shared/browser'
import type { WebContents } from 'electron'
import type { PageEffect, Tab } from '../state'
import { safeLabel } from './observe'

export function watchPageEffects(tab: Tab, source: WebContents, actionId: string) {
  const downloads = new Map<string, BrowserDownload>()
  const windows: Array<'tab' | 'popup'> = []
  const observer = { source, actionId, publish(effect: PageEffect) {
    if (effect.kind === 'download') {
      if (downloads.has(effect.item.id) || downloads.size < 8) downloads.set(effect.item.id, effect.item)
    } else if (windows.length < 8) windows.push(effect.kind)
  } }
  tab.controlEffects = observer
  return {
    read: () => ({
      windows: windows.slice(),
      downloads: [...downloads.values()].map(item => ({
        id: item.id, name: safeLabel(item.name, 100), state: item.state, received: item.received, total: item.total,
        choosingPath: item.state === 'progressing' && !item.path
      }))
    }),
    close: () => { if (tab.controlEffects === observer) delete tab.controlEffects }
  }
}
