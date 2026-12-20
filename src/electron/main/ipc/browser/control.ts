/** 浏览器控制的用户裁决与回合外未决核销 IPC，与 P1 工作区查询路由解耦。 */
import { createHash } from 'node:crypto'
import type { WebContents } from 'electron'
import { isWorkspaceId } from '../../../../protocol'
import { IPC } from '../../../../shared/ipc'
import { siteOf } from '../../browser/control/targets'
import { currentBrowserRuntime } from '../../browser/runtime'
import type { IpcDeps } from '../context'
import { handleTrusted } from '../trusted'

export function registerBrowserControlIpc(
  deps: IpcDeps,
  onResponse: (sender: WebContents, generation: number, answer: { key: string; action: 'settle' | 'ready' | 'take' | 'resume' | 'stop' | 'hidden' }) => void
): void {
  const { host } = deps
  handleTrusted(IPC.browserControlResponse, (event, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('key' in raw) || !isWorkspaceId(raw.key) || !('action' in raw)) return
    const action = raw.action
    if (action !== 'settle' && action !== 'ready' && action !== 'take' && action !== 'resume' && action !== 'stop' && action !== 'hidden') return
    onResponse(event.sender, host.getGeneration(), { key: raw.key, action })
  })
  const objectForTab = (sender: WebContents, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('sessionId' in raw) || !('lease' in raw) ||
        !isWorkspaceId(raw.sessionId) || !isWorkspaceId(raw.lease)) return undefined
    const runtime = host.getStatus().browserControlVersion === 1 ? currentBrowserRuntime() : undefined
    const tab = runtime?.controlTabByLease(sender, raw.sessionId, raw.lease)
    if (!tab) return undefined
    try { return { sessionId: raw.sessionId, object: createHash('sha256').update(siteOf(tab)).digest('hex') } }
    catch { return undefined }
  }
  handleTrusted(IPC.browserControlPending, async (event, raw: unknown) => {
    const resolved = objectForTab(event.sender, raw)
    if (!resolved) return null
    try {
      const reply = await host.requestAtGeneration('browser.control.pending', resolved, host.getGeneration())
      return reply.pending
    } catch { return null }
  })
  handleTrusted(IPC.browserControlSettle, async (event, raw: unknown) => {
    const resolved = objectForTab(event.sender, raw)
    if (!resolved || !raw || typeof raw !== 'object' || !('action' in raw) || !isWorkspaceId(raw.action)) return { settled: false }
    try {
      return await host.requestAtGeneration('browser.control.settle', { ...resolved, action: raw.action }, host.getGeneration())
    } catch { return { settled: false } }
  })
}
