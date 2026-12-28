/**
 * webview 附加硬化（决定 30，借鉴 zcode pluginSandbox/guestPolicy.ts:24-58）：
 * renderer 传来的 webPreferences 与 params 一律视为不可信输入 —— 在
 * will-attach-webview 钩子里推倒重建：强制沙箱/contextIsolation/webSecurity、
 * 删除全部 Node 口子、preload 只认 Cogent 的 guest preload、src 只认
 * 白名单页面。renderer 写了 preload/src 也会被覆盖，配置失误不可能把
 * 未硬化页面放出去。
 */
import { app, session, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { appDocument, documentGeneration, isAppDocument, isTrustedContents, registerTrustedContents } from './ipc/trusted'
import { configureBrowserAttachment } from './browser/runtime'
import { desktopInstance, inDesktopInstance, instanceDisposer } from './application/context'

/** guest preload 唯一允许的路径（构建产物 out/preload/guest.cjs） */
export function guestPreloadPath(): string {
  return join(import.meta.dirname, '../preload/guest.cjs')
}

/** 3a 页面白名单：demo 页（与宿主同源的静态页）。真实第三方页面接入时扩表 */
const trustedGuests = new WeakSet<WebContents>()
export function isTrustedAppGuest(guest: WebContents): boolean { return trustedGuests.has(guest) && isTrustedContents(guest, ['guest']) }

export function hardenWebviewAttachment(): void {
  const instance = desktopInstance()
  const attachedCleanups = new Set<() => void>()
  const attach = (_event: Electron.Event, contents: WebContents): void => {
    if (instance && contents.session !== instance.uiSession) return
    const pending = new Map<Session, { generation: number; timer: NodeJS.Timeout }>()
    const onWillAttach = (event: Electron.Event, webPreferences: Electron.WebPreferences, params: Record<string, string>): void => {
      if (!isTrustedContents(contents, ['main', 'embedded'])) { event.preventDefault(); return }
      const browser = inDesktopInstance(instance, () => configureBrowserAttachment(contents, webPreferences, params))
      if (browser !== undefined) { if (!browser) event.preventDefault(); return }
      if (!inDesktopInstance(instance, () => isAppDocument(params.src, 'demo.html'))) { event.preventDefault(); return }
      if (pending.size >= 16) { event.preventDefault(); return }
      // webPreferences 推倒重建：只留硬化的最小集 + 我们的 guest preload
      delete webPreferences.nodeIntegration
      delete webPreferences.nodeIntegrationInWorker
      delete webPreferences.nodeIntegrationInSubFrames
      delete webPreferences.webviewTag
      delete webPreferences.enableBlinkFeatures
      delete webPreferences.experimentalFeatures
      webPreferences.sandbox = true
      webPreferences.contextIsolation = true
      webPreferences.webSecurity = true
      webPreferences.preload = guestPreloadPath()
      // 复用浏览器域的原生 Session 身份方式；随机内存分区由 main 生成，renderer 不能自报认领。
      // 取消的 will-attach 没有 did-attach，限时回收登记；每个 guest 独立拒绝原生权限。
      const partition = `cogent-demo-${randomUUID()}`
      const guestSession = session.fromPartition(partition, { cache: false })
      guestSession.setPermissionCheckHandler(() => false)
      guestSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      guestSession.setDevicePermissionHandler(() => false)
      delete webPreferences.session
      webPreferences.partition = partition
      const timer = setTimeout(() => pending.delete(guestSession), 15000)
      timer.unref()
      pending.set(guestSession, { generation: documentGeneration(contents), timer })
    }
    const onDidAttach = (_event: Electron.Event, guest: WebContents): void => {
      // 实际 Session 对应本次 will-attach；取消或交错附加不会消费别人的槽位。
      const binding = pending.get(guest.session)
      if (binding === undefined) return
      clearTimeout(binding.timer)
      pending.delete(guest.session)
      if (isTrustedContents(contents, ['main', 'embedded']) && guest.hostWebContents === contents &&
          binding.generation === documentGeneration(contents)) {
        trustedGuests.add(guest)
        inDesktopInstance(instance, () => registerTrustedContents(guest, 'guest', appDocument('demo.html'), contents))
      }
    }
    const detach = (): void => {
      for (const binding of pending.values()) clearTimeout(binding.timer)
      pending.clear()
      attachedCleanups.delete(detach)
      if (!contents.isDestroyed()) {
        contents.removeListener('will-attach-webview', onWillAttach)
        contents.removeListener('did-attach-webview', onDidAttach)
        contents.removeListener('destroyed', detach)
      }
    }
    attachedCleanups.add(detach)
    contents.once('destroyed', detach)
    contents.on('will-attach-webview', onWillAttach)
    contents.on('did-attach-webview', onDidAttach)
  }
  app.on('web-contents-created', attach)
  if (instance) for (const contents of instance.contents) attach({} as Electron.Event, contents)
  instanceDisposer(() => {
    app.removeListener('web-contents-created', attach)
    for (const detach of [...attachedCleanups]) detach()
  })
}
