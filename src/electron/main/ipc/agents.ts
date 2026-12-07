/**
 * 子智能体座桌面特权 IPC（docs/模块/子会话座.md）：
 * - agents:reveal：先经 Host `agents.revealTarget` 核验定义目录（用户目录，或某项目的 .cogent/agents）的
 *   真实路径，再 `shell.openPath` 打开系统文件管理器（不让 renderer 传任意本机路径，只收 cwd）。
 */
import { shell } from 'electron'
import { IPC } from '../../../shared/ipc'
import { checkCurrentCaller, handleTrusted } from './trusted'
import { requireFileWindow } from './files'
import type { IpcDeps } from './context'

export function registerAgentsIpc(deps: IpcDeps): void {
  handleTrusted(IPC.agentsReveal, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const cwd = (raw as { cwd?: unknown } | undefined)?.cwd
    if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length === 0)) throw new Error('打开定义目录的 cwd 必须是非空 string')
    const { dir } = await deps.host.request('agents.revealTarget', cwd === undefined ? {} : { cwd })
    checkCurrentCaller()
    const error = await shell.openPath(dir)
    if (error !== '') throw new Error(error)
    return { ok: true as const }
  })
}
