import { showOpenDialog, showSaveDialog } from '../application/dialogs'
/** 文件视图 IPC：所有来源先验主窗口；主进程选择/项目事实生成授权，Host 复核每次读取。 */
import { checkCurrentCaller, handleTrusted } from './trusted'
import { shell } from 'electron'
import { copyFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'
import { FILE_VIEWS_CHANNEL, FILE_VIEW_FORWARD_METHODS, type FileViewOpenResult, type FileViewRoot } from '../../../shared/file-views'
import { toUserFileError } from '../../../shared/file-errors'
import { fileViewObject, fileViewString } from '../../../shared/file-views'
import { sharedFileViewGrants } from '../file-views/grants'
import { instanceDisposer } from '../application/context'
import { requireFileWindow } from './files'
import { readSettingsFile, writeSettingsFile } from './settings'
import type { IpcDeps } from './context'
import { nativeWindow } from './context'
import { assertSystemOpenAllowed } from '../../../node/local-path'
import { createFileOpenWithService } from '../file-open-with'
import { captureReferenceRect } from '../application/reference-capture'

export function registerFileViewsIpc(deps: IpcDeps, signal: AbortSignal): void {
  const grants = sharedFileViewGrants()
  // 一次注册共享一份服务：非 Windows 的图标缓存随之复用，不跨窗口持久化。
  const openWith = createFileOpenWithService()
  const registeredWindows = new Map<number, { epoch: number; closed: boolean; ready: Promise<void> }>()
  const listenerCleanups = new Set<() => void>()
  instanceDisposer(() => { for (const cleanup of [...listenerCleanups]) cleanup() })
  handleTrusted(FILE_VIEWS_CHANNEL, async (event, raw: unknown) => {
    const payload = fileViewObject(raw); const method = fileViewString(payload, 'method'); const params = fileViewObject(payload.params)
    if (signal.aborted && registeredWindows.has(event.sender.id) &&
      ['fileViews.closeContext', 'fileViews.release', 'fileViews.cancel'].includes(method)) return { ok: true }
    if (signal.aborted && registeredWindows.has(event.sender.id) && method === 'fileViews.openWithApps') return { apps: [] }
    requireFileWindow(event, deps)
    const win = deps.getWindow()!; const windowId = win.webContents.id
    let document = registeredWindows.get(windowId)
    if (document === undefined) {
      document = { epoch: 0, closed: false, ready: Promise.resolve() }
      registeredWindows.set(windowId, document)
      const owner = document
      const resetHostWindow = async (windowEpoch: number): Promise<void> => {
        await deps.host.request('fileViews.resetWindow', { windowId, windowEpoch })
      }
      const reset = () => {
        if (owner.closed) return
        owner.ready = resetHostWindow(++owner.epoch)
        void owner.ready.catch(() => {}) // 错误由下一次页面调用可见地返回，避免事件回调未处理拒绝。
      }
      const release = async (): Promise<void> => {
        owner.closed = true
        registeredWindows.delete(windowId)
        await deps.host.request('fileViews.releaseWindow', { windowId })
      }
      const onStartNavigation = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) reset() }
      const onDestroyed = () => { cleanupListeners(); void release().catch(() => {}) }
      const cleanupListeners = () => {
        listenerCleanups.delete(cleanupListeners)
        if (typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed()) return
        win.webContents.removeListener('render-process-gone', reset)
        win.webContents.removeListener('did-start-navigation', onStartNavigation)
        win.webContents.removeListener('destroyed', onDestroyed)
      }
      listenerCleanups.add(cleanupListeners)
      win.webContents.on('render-process-gone', reset)
      win.webContents.on('did-start-navigation', onStartNavigation)
      win.webContents.once('destroyed', onDestroyed)
    }
    const windowEpoch = document.epoch
    const assertActive = () => {
      if (document.closed || document.epoch !== windowEpoch || deps.getWindow()?.webContents !== win.webContents) throw new Error('文件页面已重载或关闭，旧操作已失效')
    }
    const active = async <T>(promise: Promise<T>): Promise<T> => { const result = await promise; assertActive(); return result }
    await active(document.ready)
    if (method === 'fileViews.openContext') {
      const scopeId = fileViewString(params, 'scopeId')
      if (params.grantIds !== undefined && (!Array.isArray(params.grantIds) || params.grantIds.length > 64 || params.grantIds.some((value) => typeof value !== 'string'))) throw new Error('文件授权列表不合法')
      const grantIds = [...(params.grantIds as string[] | undefined ?? [])]
      const roots: FileViewRoot[] = []
      if (params.draftId !== undefined) {
        const draftId = fileViewString(params, 'draftId')
        if (scopeId !== `draft:${draftId}` || params.sessionId !== undefined) throw new Error('草稿目录不属于当前文件工作区')
        // 目录身份由 Host 准备，renderer 只提交稳定草稿 ID；选择项目时不额外创建默认目录。
        if (params.projectId === undefined) {
          const draft = await active(deps.host.request('session.prepareDraft', { draftId }))
          roots.push({ id: `draft:${draftId}`, path: draft.cwd, name: basename(draft.cwd) || draft.cwd, kind: 'directory' })
        }
      }
      if (params.sessionId !== undefined) {
        const sessionId = fileViewString(params, 'sessionId')
        if (sessionId !== scopeId) throw new Error('会话目录不属于当前文件工作区')
        const activeSessions = await active(deps.host.request('session.list', {}))
        const session = activeSessions.find(session => session.id === sessionId)
          ?? (await active(deps.host.request('session.listArchived', {}))).find(session => session.id === sessionId)
        if (session === undefined) throw new Error('会话不存在或已移除')
        if (session.cwd !== undefined) roots.push({ id: `session:${session.id}`, path: session.cwd, name: basename(session.cwd) || session.cwd, kind: 'directory' })
      }
      if (params.projectId !== undefined) {
        const projectId = fileViewString(params, 'projectId')
        const project = (await active(deps.host.request('project.list', {}))).find((project) => project.id === projectId)
        if (project === undefined && params.sessionId === undefined) throw new Error('项目不存在或已移除')
        if (project !== undefined) roots.push(...project.cwds.map((path, index) => ({ id: `project:${project.id}:${index}`, path, name: basename(path) || path, kind: 'directory' as const })))
      }
      let selectedPaths: string[] = []
      const selectedGrants: string[] = []
      if (params.pick !== undefined) {
        if (params.pick !== 'file' && params.pick !== 'directory') throw new Error('文件选择类型不合法')
        const parent = nativeWindow(deps)
        const openOpts: Electron.OpenDialogOptions = { title: params.pick === 'file' ? '选择文件' : '选择目录', properties: [params.pick === 'file' ? 'openFile' : 'openDirectory', 'multiSelections'] }
        const result = await active(parent && !parent.isDestroyed() ? showOpenDialog(parent, openOpts) : showOpenDialog(openOpts))
        // 取消没有获得新授权，不能创建调用方不会登记的 Host 上下文。
        if (result.canceled) return { canceled: true, selectedPaths: [] } satisfies FileViewOpenResult
        selectedPaths = result.filePaths
        for (const path of result.filePaths) selectedGrants.push(await active(grants.add(path, assertActive)))
      }
      roots.push(...await active(grants.roots(grantIds, { omitUnavailable: selectedGrants.length > 0 })))
      if (selectedGrants.length > 0) roots.push(...await active(grants.roots(selectedGrants)))
      const unique = roots.filter((root, index) => roots.findIndex((value) => value.path === root.path) === index)
      const context = await active(deps.host.request('fileViews.registerContext', { windowId, windowEpoch, scopeId, roots: unique }))
      return { ...context, selectedPaths }
    }
    if (method === 'fileViews.openWithApps') {
      const leaseId = fileViewString(params, 'leaseId')
      try {
        const target = await active(deps.host.request('fileViews.actionTarget', { windowId, windowEpoch, leaseId }))
        // 目录与被禁止的可执行类后缀不列应用；拒绝属于策略结果，不当成系统查询失败报错。
        if (target.kind === 'directory') return { apps: [] }
        try { assertSystemOpenAllowed(target.path, target.kind) } catch { return { apps: [] } }
        return { apps: await active(openWith.query(target.path)) }
      } catch (error) {
        // Host 退出期间，工具栏读取可用应用只是展示辅助，不再阻断窗口收尾。
        if (signal.aborted) return { apps: [] }
        throw error
      }
    }
    if (method === 'fileViews.captureSlide') {
      const leaseId = fileViewString(params, 'leaseId')
      const target = await active(deps.host.request('fileViews.actionTarget', { windowId, windowEpoch, leaseId }))
      if (target.kind !== 'office' || !/\.pptx$/i.test(target.name)) throw new Error('当前文件不支持幻灯片截图')
      const rawRect = fileViewObject(params.rect)
      const rect = { x: Number(rawRect.x), y: Number(rawRect.y), width: Number(rawRect.width), height: Number(rawRect.height) }
      if (Object.keys(rect).some(key => typeof rawRect[key] !== 'number')) throw new Error('截图区域非法')
      return await captureReferenceRect(event.sender, nativeWindow(deps), rect, () => {
        assertActive()
        checkCurrentCaller()
      })
    }
    if (method === 'fileViews.action') {
      const leaseId = fileViewString(params, 'leaseId'); const action = fileViewString(params, 'action')
      if (!['open', 'reveal', 'save', 'editor', 'openWith'].includes(action)) throw new Error('文件动作不合法')
      const target = await active(deps.host.request('fileViews.actionTarget', { windowId, windowEpoch, leaseId, current: action === 'reveal' || action === 'editor' }))
      if (action === 'openWith') {
        const appId = fileViewString(params, 'appId')
        assertSystemOpenAllowed(target.path, target.kind)
        await active(openWith.open(appId, target.path))
        return { canceled: false }
      }
      if (action === 'reveal') { if (target.kind === 'directory') { const error = await active(shell.openPath(target.path)); if (error !== '') throw new Error(error) } else shell.showItemInFolder(target.path); return { canceled: false } }
      if (action === 'open') { assertSystemOpenAllowed(target.path, target.kind); const error = await active(shell.openPath(target.path)); if (error !== '') throw new Error(error); return { canceled: false } }
      if (action === 'save') {
        if (target.kind === 'directory') throw new Error('目录不支持另存')
        const parent = nativeWindow(deps)
        const saveOpts: Electron.SaveDialogOptions = { title: '另存文件', defaultPath: target.name }
        const selected = await active(parent && !parent.isDestroyed() ? showSaveDialog(parent, saveOpts) : showSaveDialog(saveOpts))
        if (selected.canceled) return { canceled: true }
        const checked = await active(deps.host.request('fileViews.actionTarget', { windowId, windowEpoch, leaseId }))
        await active(copyFile(checked.path, selected.filePath).catch((error) => { throw toUserFileError(error, 'file') })); return { canceled: false }
      }
      if (readSettingsFile().fileEditor === undefined) {
        const parent = nativeWindow(deps)
        const openOpts: Electron.OpenDialogOptions = { title: '选择 VS Code 或 Cursor 的可执行文件', properties: ['openFile'] }
        const selected = await active(parent && !parent.isDestroyed() ? showOpenDialog(parent, openOpts) : showOpenDialog(openOpts))
        if (selected.canceled) return { canceled: true }
        writeSettingsFile({ fileEditor: selected.filePaths[0] })
      }
      const executable = readSettingsFile().fileEditor!
      if (!isAbsolute(executable)) throw new Error('编辑器必须是绝对路径')
      let location: { line: number; column?: number } | undefined
      if (params.location !== undefined) { const rawLocation = fileViewObject(params.location); for (const [key, value] of Object.entries(rawLocation)) if (!['line', 'column', 'endLine'].includes(key) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('文件定位不合法'); if (typeof rawLocation.line !== 'number') throw new Error('文件行号不合法'); location = rawLocation as { line: number; column?: number } }
      const path = location === undefined ? target.path : `${target.path}:${location.line}:${location.column ?? 1}`
      await active(new Promise<void>((resolve, reject) => { const child = spawn(executable, target.kind === 'directory' ? ['--reuse-window', target.path] : ['--reuse-window', '--goto', path], { windowsHide: true, stdio: 'ignore' }); child.once('error', reject); child.once('spawn', () => { child.unref(); resolve() }) }))
      return { canceled: false }
    }
    if (!FILE_VIEW_FORWARD_METHODS.includes(method as typeof FILE_VIEW_FORWARD_METHODS[number])) throw new Error('文件视图方法不在白名单')
    return active(deps.host.request(method as typeof FILE_VIEW_FORWARD_METHODS[number], { ...params, windowId, windowEpoch } as never))
  })
}
