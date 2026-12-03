/** 原生工作区选择不信任 renderer 路径；真文档身份覆盖跨窗、导航与 Host 换代。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import type { HostManager } from '../../../../src/electron/main/host/manager'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
import { registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'
import { WorkspaceSelections } from '../../../../src/electron/main/ipc/workspace-selections'

const temporary: string[] = []
let nextPage = 0
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })
function page() {
  const url = 'https://cogent.test/index.html', frame = { url, isDestroyed: () => false }
  const contents = Object.assign(new EventEmitter(), { id: ++nextPage, getURL: () => url, mainFrame: frame, isDestroyed: () => false })
  registerTrustedContents(contents as unknown as WebContents, 'main', url)
  return { contents, event: { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent }
}
function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-workspace-select-'))); temporary.push(base)
  const root = join(base, 'project'); mkdirSync(root)
  const host = { getGeneration: vi.fn(() => 7), requestAtGeneration: vi.fn().mockResolvedValue([]) }
  return { base, root, host, registry: new WorkspaceSelections(host as unknown as HostManager), ...page() }
}
it('只允许真实选择和已持久项目目录；文件查看/目录附件的裸路径不能升级为工作区', async () => {
  const f = fixture(), params = { name: '项目', cwds: [f.root] }
  await expect(f.registry.authorize(f.event, 'project.create', params)).rejects.toThrow('原生目录选择')
  const selected = await f.registry.issue(f.event, f.root)
  expect(selected).toBe(f.root)
  await expect(f.registry.authorize(f.event, 'project.create', params)).resolves.toBe(7)
  await expect(f.registry.authorize(f.event, 'session.create', { cwd: selected })).resolves.toBe(7)
  await expect(f.registry.authorize(page().event, 'project.create', params)).rejects.toThrow('原生目录选择')
  await expect(f.registry.authorize(f.event, 'project.create', { ...params, cwds: [f.base] })).rejects.toThrow('原生目录选择')
  f.host.requestAtGeneration.mockResolvedValue([{ id: 'existing', cwds: [f.base] }])
  await expect(f.registry.authorize(f.event, 'project.update', { ...params, projectId: 'existing', cwds: [f.base] })).resolves.toBe(7)
  await expect(f.registry.authorize(f.event, 'session.create', {})).resolves.toBe(7)
})
it('导航/崩溃和 Host 重启撤销选择；延迟 project.list 不能跨文档回包后派发', async () => {
  const f = fixture()
  await f.registry.issue(f.event, f.root)
  f.contents.emit('did-start-navigation', {}, 'https://cogent.test/index.html', false, true)
  await expect(f.registry.authorize(f.event, 'session.create', { cwd: f.root })).rejects.toThrow('原生目录选择')
  await f.registry.issue(f.event, f.root)
  f.contents.emit('render-process-gone')
  await expect(f.registry.authorize(f.event, 'session.create', { cwd: f.root })).rejects.toThrow('原生目录选择')
  await f.registry.issue(f.event, f.root)
  f.host.getGeneration.mockReturnValue(8)
  await expect(f.registry.authorize(f.event, 'session.create', { cwd: f.root })).rejects.toThrow('原生目录选择')
  let finish!: (value: object[]) => void
  f.host.requestAtGeneration.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const pending = f.registry.authorize(f.event, 'project.create', { name: '项目', cwds: [f.base] })
  const rejected = expect(pending).rejects.toThrow('文档已失效')
  f.contents.emit('did-start-navigation', {}, 'https://cogent.test/index.html', false, true)
  finish([{ id: 'old', cwds: [f.base] }]); await rejected
})
it('选择 Junction 返回固定真实位置，renderer 不能继续使用可换目标的别名；网络路径先拒绝', async () => {
  const f = fixture(), alias = join(f.base, 'alias')
  symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(await f.registry.issue(f.event, alias)).toBe(f.root)
  await expect(f.registry.authorize(f.event, 'session.create', { cwd: alias })).rejects.toThrow('原生目录选择')
  f.host.requestAtGeneration.mockClear()
  await expect(f.registry.authorize(f.event, 'session.create', { cwd: '\\\\remote\\share' })).rejects.toThrow()
  expect(f.host.requestAtGeneration).not.toHaveBeenCalled()
})
