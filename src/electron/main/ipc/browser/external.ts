/** P6 外部浏览器受信设置 IPC（仅管理连接、别名、独立资料与回环端点；严禁向渲染层暴露原始 CDP）。 */
import { shell } from 'electron'
import { z } from 'zod'
import { IPC, type ExternalBrowserStatusWire } from '../../../../shared/ipc'
import type { ExternalBrowserManager } from '../../browser/external/manager'
import { sharedBrowserSettings } from '../../browser/settings'
import { handleTrusted } from '../trusted'

const brandSchema = z.enum(['chrome', 'edge'])
const shortId = z.string().min(1).max(128)

export function registerExternalBrowserIpc(manager: ExternalBrowserManager): void {
  const settings = sharedBrowserSettings()
  const getStatus = (): ExternalBrowserStatusWire => manager.status()

  handleTrusted(IPC.externalBrowserStatus, () => getStatus())

  handleTrusted(IPC.externalBrowserConnect, async (_event, raw: unknown) => {
    z.object({ browser: brandSchema }).strict().parse(raw)
    if (!settings.aiControl()) {
      throw new Error('请先开启「允许 AI 操作浏览器」总开关')
    }
    manager.syncExtensionFiles()
    await manager.ensureBridgeStarted()
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserDisconnect, async (_event, raw: unknown) => {
    const parsed = z.object({ installId: shortId, revoke: z.boolean().optional() }).strict().parse(raw)
    await manager.bridge.disconnect(parsed.installId, { revoke: Boolean(parsed.revoke) })
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserSetAlias, (_event, raw: unknown) => {
    const parsed = z.object({ installId: shortId, alias: z.string().max(64) }).strict().parse(raw)
    manager.store.setAlias(parsed.installId, parsed.alias)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserSelectProfile, (_event, raw: unknown) => {
    const parsed = z.object({ browser: brandSchema, installId: shortId.optional() }).strict().parse(raw)
    manager.store.selectProfile(parsed.browser, parsed.installId)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserAddEndpoint, async (_event, raw: unknown) => {
    const parsed = z.object({ label: z.string().max(64), url: z.string().min(1).max(512) }).strict().parse(raw)
    if (!settings.aiControl()) throw new Error('请先开启「允许 AI 操作浏览器」总开关')
    await manager.connectDirectEndpoint(parsed.label, parsed.url)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserRemoveEndpoint, async (_event, raw: unknown) => {
    const parsed = z.object({ id: shortId }).strict().parse(raw)
    await manager.removeDirectEndpoint(parsed.id)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserAddIsolated, (_event, raw: unknown) => {
    const parsed = z.object({ label: z.string().min(1).max(64), browser: brandSchema }).strict().parse(raw)
    manager.store.addIsolatedProfile(parsed.label, parsed.browser)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserLaunchIsolated, async (_event, raw: unknown) => {
    const parsed = z.object({ id: shortId }).strict().parse(raw)
    if (!settings.aiControl()) throw new Error('请先开启「允许 AI 操作浏览器」总开关')
    const record = manager.store.listIsolatedProfiles().find(item => item.id === parsed.id)
    if (!record) throw new Error('未找到对应的隔离资料')
    await manager.openBlankInIsolated(record.browser, record.id)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserRemoveIsolated, async (_event, raw: unknown) => {
    const parsed = z.object({ id: shortId }).strict().parse(raw)
    await manager.removeIsolatedProfile(parsed.id)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserSetCustomPath, (_event, raw: unknown) => {
    const parsed = z.object({ browser: brandSchema, path: z.string().max(1024).optional() }).strict().parse(raw)
    manager.store.setCustomPath(parsed.browser, parsed.path)
    return getStatus()
  })

  handleTrusted(IPC.externalBrowserOpenExtDir, async () => {
    const dir = manager.syncExtensionFiles()
    if (!dir) return { ok: false, dir: null }
    await shell.openPath(dir)
    return { ok: true, dir }
  })
}
