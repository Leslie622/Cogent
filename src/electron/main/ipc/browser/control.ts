/** 浏览器控制的用户裁决 IPC，与 P1 工作区查询路由解耦。 */
import type { WebContents } from 'electron'
import { isWorkspaceId } from '../../../../protocol'
import { IPC } from '../../../../shared/ipc'
import type { IpcDeps } from '../context'
import { handleTrusted } from '../trusted'

export function registerBrowserControlIpc(
  deps: IpcDeps,
  onResponse: (sender: WebContents, generation: number, answer: { key: string; action: 'ready' | 'stop' | 'hidden' }) => void
): void {
  const { host } = deps
  handleTrusted(IPC.browserControlResponse, (event, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('key' in raw) || !isWorkspaceId(raw.key) || !('action' in raw)) return
    const action = raw.action
    if (action !== 'ready' && action !== 'stop' && action !== 'hidden') return
    onResponse(event.sender, host.getGeneration(), { key: raw.key, action })
  })
}
