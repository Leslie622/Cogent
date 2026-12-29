import { showOpenDialog } from '../application/dialogs'
/**
 * 插件座桌面特权 IPC（docs/计划/插件座实现.md §4.5；机制见 docs/模块/插件座.md）：
 * - plugins:install：主进程弹出目录/.zip 选择框后直调 Host `plugins.install`（不让 renderer 传任意本机路径）；
 * - plugins:reveal：先经 Host `plugins.revealTarget` 核验插件真实根，再 `shell.openPath` 打开系统文件管理器。
 * 两条都经 handleTrusted 注册（角色 + 当前文档 + 顶层 frame 校验），与 skills:import 纪律一致。
 */
import { shell } from 'electron'
import { IPC } from '../../../shared/ipc'
import { checkCurrentCaller, handleTrusted } from './trusted'
import { requireFileWindow } from './files'
import type { IpcDeps } from './context'
import { nativeWindow } from './context'

interface InstallRequest {
  kind: 'directory' | 'zip'
}

interface RevealRequest {
  pluginId: string
  cwd?: string
}

function parseInstallRequest(raw: unknown): InstallRequest {
  if (raw === null || typeof raw !== 'object') throw new Error('插件安装参数必须是对象')
  const p = raw as Partial<InstallRequest>
  if (p.kind !== 'directory' && p.kind !== 'zip') throw new Error('插件安装需要 kind: directory|zip')
  return { kind: p.kind }
}

function parseRevealRequest(raw: unknown): RevealRequest {
  if (raw === null || typeof raw !== 'object') throw new Error('插件操作参数必须是对象')
  const p = raw as Partial<RevealRequest>
  if (typeof p.pluginId !== 'string' || p.pluginId.length === 0) throw new Error('插件操作需要 pluginId: string')
  if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) throw new Error('插件操作的 cwd 必须是非空 string')
  return { pluginId: p.pluginId, ...(p.cwd !== undefined && { cwd: p.cwd }) }
}

export function registerPluginsIpc(deps: IpcDeps): void {
  handleTrusted(IPC.pluginsInstall, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const req = parseInstallRequest(raw)
    const win = nativeWindow(deps)
    const options: Electron.OpenDialogOptions = {
      title: req.kind === 'zip' ? '选择插件压缩包（.zip）' : '选择插件目录',
      properties: req.kind === 'zip' ? ['openFile'] : ['openDirectory'],
      ...(req.kind === 'zip' && { filters: [{ name: '插件压缩包', extensions: ['zip'] }] })
    }
    const picked = await (win && !win.isDestroyed() ? showOpenDialog(win, options) : showOpenDialog(options))
    checkCurrentCaller()
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true as const, pluginId: '', storageKey: '', skills: [], mcpServers: [], diagnostics: [] }
    }
    const result = await deps.host.request('plugins.install', { sourcePath: picked.filePaths[0] })
    checkCurrentCaller()
    return { canceled: false as const, ...result }
  })

  handleTrusted(IPC.pluginsReveal, async (event, raw: unknown) => {
    requireFileWindow(event, deps)
    const req = parseRevealRequest(raw)
    const { dir } = await deps.host.request('plugins.revealTarget', { pluginId: req.pluginId, ...(req.cwd !== undefined && { cwd: req.cwd }) })
    checkCurrentCaller()
    const error = await shell.openPath(dir)
    if (error !== '') throw new Error(error)
    return { ok: true as const }
  })
}
