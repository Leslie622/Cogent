/** 工具链壳通道：选择归档和导出路径由 Main 原生窗口产生；HTTP 与通用 renderer 代理均不开放。 */
import { dialog } from 'electron'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { IPC } from '../../../shared/ipc'
import { handleTrusted, checkCurrentCaller } from './trusted'
import { requireFileWindow } from './files'
import type { IpcDeps } from './index'
import type { RuntimeToolchainManager } from '../runtime-toolchain'
export function registerRuntimeToolchainIpc(deps: IpcDeps, manager: RuntimeToolchainManager): void {
  let busy = false
  const exclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (busy) throw new Error('另一个工具链操作正在执行')
    busy = true
    try { return await operation() } finally { busy = false }
  }
  handleTrusted(IPC.runtimeToolchainStatus, event => { requireFileWindow(event, deps); return manager.status() })
  handleTrusted(IPC.runtimeToolchainImport, event => exclusive(async () => {
    requireFileWindow(event, deps)
    const window = deps.getWindow()!
    const selected = await dialog.showOpenDialog(window, { title: '导入 Cogent 离线工具链', properties: ['openFile'], filters: [{ name: 'Cogent 工具链', extensions: ['zip'] }] })
    checkCurrentCaller()
    if (selected.canceled) return { canceled: true as const }
    const file = selected.filePaths[0]
    if ((await stat(file)).size > 512 * 1024 * 1024) throw new Error('工具链归档超限')
    const bytes = await readFile(file); checkCurrentCaller()
    return { canceled: false as const, status: await manager.installArchive(bytes) }
  }))
  handleTrusted(IPC.runtimeToolchainExport, event => exclusive(async () => {
    requireFileWindow(event, deps)
    const window = deps.getWindow()!
    const selected = await dialog.showSaveDialog(window, { title: '导出 Cogent 离线工具链', defaultPath: 'cogent-runtime.zip', filters: [{ name: 'Cogent 工具链', extensions: ['zip'] }] })
    checkCurrentCaller()
    if (selected.canceled) return { canceled: true as const }
    const bytes = manager.exportArchive(); checkCurrentCaller(); await writeFile(selected.filePath, bytes)
    return { canceled: false as const }
  }))
  handleTrusted(IPC.runtimeToolchainDownload, (event, raw: unknown) => exclusive(async () => {
    requireFileWindow(event, deps)
    const params = raw as { url?: unknown; sha256?: unknown } | null
    if (typeof params?.url !== 'string' || typeof params.sha256 !== 'string') throw new Error('镜像下载需要 URL 和 SHA-256')
    return manager.download(params.url, params.sha256)
  }))
}
