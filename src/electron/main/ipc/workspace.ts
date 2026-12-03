/**
 * workspace 域 IPC：系统目录选择框（创建项目/工作区绑定的入口）+ 系统打开。
 * renderer 不碰文件系统（contextIsolation 纪律）——目录浏览这类必须进
 * OS 的能力由 main 用 dialog/shell 提供，选完只回一个字符串路径。
 */
import { checkCurrentCaller, handleTrusted } from './trusted'
import { dialog, shell } from 'electron'
import { IPC } from '../../../shared/ipc'
import type { IpcDeps } from './index'
import { stat } from 'node:fs/promises'
import { localRealpath } from '../../../node/local-path'
import { toUserFileError } from '../../../shared/file-errors'
import { storageRoot } from '../storage-root'

export function registerWorkspaceIpc({ getWindow, host }: IpcDeps): void {
  handleTrusted(IPC.workspacePickDirectory, async () => {
    // parent 可缺省（窗口尚未创建时也能选目录）：无窗即独立弹窗（两个重载口径）
    const window = getWindow()
    const options = {
      title: '选择项目文件夹',
      properties: ['openDirectory' as const]
    }
    const result = window && !window.isDestroyed()
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  // renderer 只传领域身份，真实根由 main/Host 求值；已选择的项目外目录另走附件 owner 能力。
  handleTrusted(IPC.shellOpenPath, async (_event, raw: unknown) => {
    const p = raw as { kind?: unknown; projectId?: unknown; rootIndex?: unknown } | null
    if (!p || (p.kind !== 'storage' && p.kind !== 'project')) throw new Error('打开目录需要存储根或项目身份')
    if (p.kind === 'project' && (typeof p.projectId !== 'string' || typeof p.rootIndex !== 'number' || !Number.isSafeInteger(p.rootIndex) || p.rootIndex < 0)) throw new Error('项目目录身份不合法')
    const generation = host.getGeneration()
    try {
      const path = p.kind === 'storage' ? storageRoot() :
        (await host.requestAtGeneration('project.list', {}, generation)).find(project => project.id === p.projectId)?.cwds[p.rootIndex as number]
      if (path === undefined) return '项目目录不存在或已移除'
      const real = await localRealpath(path)
      if (!(await stat(real)).isDirectory()) return '该入口仅支持打开普通目录'
      checkCurrentCaller()
      if (host.getGeneration() !== generation) return 'Host 已重启，请重新打开目录'
      const error = await shell.openPath(real)
      return error === '' ? null : error
    } catch (error) { return toUserFileError(error, 'directory').message }
  })
}
