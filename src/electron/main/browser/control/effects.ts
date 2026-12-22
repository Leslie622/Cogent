/** 只接收本步实际发起网页产生的浏览器事件。事后打开的同名下载不归这一步。 */
import type { BrowserDownload } from '../../../../shared/browser'
import type { WebContents } from 'electron'
import type { PageEffect, PageOpening, Tab } from '../state'
import { safeLabel } from './observe'

export function watchPageEffects(tab: Tab, source: WebContents, actionId: string, startPaused = false) {
  const downloads = new Map<string, BrowserDownload>()
  const openings: PageOpening[] = []
  const document = tab.document
  let changed: (() => void) | undefined
  const observer = { source, actionId, publish(effect: PageEffect) {
    if (tab.document !== document) return
    if (effect.kind === 'download') {
      if (downloads.has(effect.item.id) || downloads.size < 8) downloads.set(effect.item.id, effect.item)
    } else if (openings.length < 8) openings.push(effect)
    changed?.()
  } }
  const arm = () => { tab.controlEffects = observer }
  if (!startPaused) arm()
  return {
    arm,
    read: () => ({
      windows: openings.map(effect => effect.kind),
      openings: openings.slice(),
      downloads: [...downloads.values()].map(item => ({
        id: item.id, name: safeLabel(item.name, 100), state: item.state, received: item.received, total: item.total,
        choosingPath: item.state === 'progressing' && !item.path
      }))
    }),
    wait: (signal: AbortSignal, timeout = 80) => new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        source.removeListener('did-start-navigation', navigation)
        changed = undefined
        resolve()
      }
      const navigation = (_event: Electron.Event, _url: string, _inPage: boolean, mainFrame: boolean) => { if (mainFrame) finish() }
      const timer = setTimeout(finish, timeout)
      changed = finish
      source.on('did-start-navigation', navigation)
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted || openings.length || downloads.size) finish()
    }),
    close: () => { if (tab.controlEffects === observer) delete tab.controlEffects; changed?.() }
  }
}
