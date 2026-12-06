/**
 * 子智能体座桌面特权 IPC（docs/模块/子会话座.md）：
 * - agents:reveal：先经 Host `agents.revealTarget` 核验用户定义目录的真实路径，再 `shell.openPath`
 *   打开系统文件管理器（不让 renderer 传任意本机路径）。
 */
import { shell } from 'electron'
import { IPC } from '../../../shared/ipc'
import { checkCurrentCaller, handleTrusted } from './trusted'
import { requireFileWindow } from './files'
import type { IpcDeps } from './context'

export function registerAgentsIpc(deps: IpcDeps): void {
  handleTrusted(IPC.agentsReveal, async (event) => {
    requireFileWindow(event, deps)
    const { dir } = await deps.host.request('agents.revealTarget', {})
    checkCurrentCaller()
    const error = await shell.openPath(dir)
    if (error !== '') throw new Error(error)
    return { ok: true as const }
  })
}
