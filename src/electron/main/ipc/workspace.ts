import { showOpenDialog } from '../application/dialogs'
/**
 * workspace 域 IPC：系统目录选择框（创建项目/工作区绑定的入口）+ 系统打开。
 * renderer 不碰文件系统（contextIsolation 纪律）——目录浏览这类必须进
 * OS 的能力由 main 用 dialog/shell 提供，选择登记绑定当前文档与 Host。
 */
import { captureCaller, checkCurrentCaller, handleTrusted } from './trusted'
import { shell } from 'electron'
import { IPC } from '../../../shared/ipc'
import type { IpcDeps } from './context'
import { nativeWindow } from './context'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { localRealpath } from '../../../node/local-path'
import { toUserFileError } from '../../../shared/file-errors'
import { storageRoot } from '../storage-root'
import { workspaceSelections } from './workspace-selections'

export function registerWorkspaceIpc(deps: IpcDeps): void {
  const { host } = deps
  handleTrusted(IPC.workspacePickDirectory, async event => {
    const check = captureCaller(event, ['main']), generation = host.getGeneration()
    // parent 可缺省（窗口尚未创建时也能选目录）：无窗即独立弹窗（两个重载口径）
    const window = nativeWindow(deps)
    const options = {
      title: '选择项目文件夹',
      properties: ['openDirectory' as const]
    }
    const result = window && !window.isDestroyed()
      ? await showOpenDialog(window, options)
      : await showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    check()
    if (generation !== host.getGeneration()) throw new Error('Host 已重启，请重新选择项目目录')
    return workspaceSelections(host).issue(event, result.filePaths[0])
  })

  // renderer 只传领域身份，真实根由 main/Host 求值；已选择的项目外目录另走附件 owner 能力。
  handleTrusted(IPC.shellOpenPath, async (_event, raw: unknown) => {
    const p = raw as { kind?: unknown; projectId?: unknown; rootIndex?: unknown } | null
    if (!p || (p.kind !== 'storage' && p.kind !== 'inspect' && p.kind !== 'project')) throw new Error('打开目录需要存储根、观测目录或项目身份')
    if (p.kind === 'project' && (typeof p.projectId !== 'string' || typeof p.rootIndex !== 'number' || !Number.isSafeInteger(p.rootIndex) || p.rootIndex < 0)) throw new Error('项目目录身份不合法')
    const generation = host.getGeneration()
    try {
      const path = p.kind === 'storage' ? storageRoot() :
        p.kind === 'inspect' ? join(storageRoot(), 'inspect') :
        await host.requestAtGeneration('project.directoryTarget', { projectId: p.projectId as string, rootIndex: p.rootIndex as number }, generation)
      // 观测目录由 Host 懒建；用户先点「打开记录目录」时先把空目录建出来，
      // 不让 realpath/stat 因目录尚不存在判成失败
      if (p.kind === 'inspect') await mkdir(path, { recursive: true })
      const real = await localRealpath(path)
      if (!(await stat(real)).isDirectory()) return '该入口仅支持打开普通目录'
      checkCurrentCaller()
      if (host.getGeneration() !== generation) return 'Host 已重启，请重新打开目录'
      const error = await shell.openPath(real)
      return error === '' ? null : error
    } catch (error) { return toUserFileError(error, 'directory').message }
  })
}
