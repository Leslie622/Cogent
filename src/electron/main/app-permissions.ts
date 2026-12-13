/** 默认 Session 由应用窗口与沙箱共用；权限判定绑定当前可信主窗口文档及请求 frame。 */
import type { Session, WebContents } from 'electron'
import { isAppDocument, isTrustedContents } from './ipc/trusted'
import { desktopInstance, inDesktopInstance, instanceDisposer } from './application/context'

type PermissionSession = Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler' | 'setDevicePermissionHandler'>
interface PermissionDetails { isMainFrame: boolean; requestingUrl?: string }
const MAIN_DOCUMENT_PERMISSIONS = new Set(['local-fonts', 'clipboard-sanitized-write'])

export function installApplicationPermissionHandlers(session: PermissionSession, getMainContents: () => WebContents | null): void {
  const instance = desktopInstance()
  const allowed = (permission: string, contents: WebContents | null, details: PermissionDetails, useCurrentUrl = false): boolean => {
    if (!MAIN_DOCUMENT_PERMISSIONS.has(permission) || !details.isMainFrame || contents === null ||
        contents !== getMainContents() || !isTrustedContents(contents, ['main'])) return false
    try {
      const url = details.requestingUrl ?? (useCurrentUrl ? contents.getURL() : undefined)
      return url !== undefined && inDesktopInstance(instance, () => isAppDocument(url))
    } catch { return false } // 原生 WebContents 已失效时不能从缺少的 URL 推断许可。
  }

  // check 的 requestingUrl 可缺，且跨源子 frame 不提供；只有已核实的主 frame 才能回退当前文档。
  // request 的 PermissionRequest 则有 requestingUrl，不能把其缺失形态当主窗口请求放行。
  session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    allowed(permission, contents, details, true))
  session.setPermissionRequestHandler((contents, permission, callback, details) => callback(allowed(permission, contents, details)))
  session.setDevicePermissionHandler(() => false)
  // 持久分区比账号实例活得久；归还后仍拒绝权限，且不再引用已关闭的主页面。
  if (instance) instanceDisposer(() => {
    session.setPermissionCheckHandler(() => false)
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  })
}
