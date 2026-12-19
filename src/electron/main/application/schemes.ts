import { protocol } from 'electron'
import { HTML_RENDER_SCHEME, MCP_APPS_SANDBOX_SCHEME } from '../../../protocol'
import { BROWSER_PREVIEW_SCHEME } from '../browser/local-preview'
import { DOCUMENT_SCHEME } from '../document-protocol'
import { SOUND_SCHEME } from '../notifications'
import { STATIC_PRINT_SCHEME } from '../office/static-print'

/** Chromium 子进程从启动参数取得协议权限，所有声明须在 app ready 前一起提交。 */
export function registerApplicationSchemes(): void {
  const fetchable = { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  protocol.registerSchemesAsPrivileged([
    { scheme: SOUND_SCHEME, privileges: { stream: true, supportFetchAPI: true } },
    { scheme: BROWSER_PREVIEW_SCHEME, privileges: fetchable },
    { scheme: MCP_APPS_SANDBOX_SCHEME, privileges: fetchable },
    { scheme: HTML_RENDER_SCHEME, privileges: fetchable },
    { scheme: DOCUMENT_SCHEME, privileges: fetchable },
    { scheme: STATIC_PRINT_SCHEME, privileges: { standard: true, secure: true } }
  ])
}
