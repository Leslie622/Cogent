/** 系统目录打开使用真实磁盘判定；普通文件和危险路径在 shell 调用前拒绝。 */
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IpcDeps } from '../../../../src/electron/main/ipc'
import { IPC } from '../../../../src/shared/ipc'

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (_event: unknown, path?: unknown) => Promise<unknown>>(), openPath: vi.fn().mockResolvedValue(''), request: vi.fn() }))
vi.mock('electron', () => ({ shell: { openPath: mocks.openPath }, dialog: { showOpenDialog: vi.fn() } }))
vi.mock('../../../../src/electron/main/ipc/trusted', () => ({ handleTrusted: (name: string, handler: (_event: unknown, path?: unknown) => Promise<unknown>) => mocks.handlers.set(name, handler), checkCurrentCaller: vi.fn() }))
import { registerWorkspaceIpc } from '../../../../src/electron/main/ipc/workspace'
const roots: string[] = []
beforeEach(() => { vi.clearAllMocks(); mocks.handlers.clear(); registerWorkspaceIpc({ getWindow: () => null, host: { getGeneration: () => 7, requestAtGeneration: mocks.request } } as unknown as IpcDeps) })
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('按存储根/已登记项目身份打开普通目录，裸路径不能交给系统 shell', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-directory-open-')); roots.push(dir)
  const open = mocks.handlers.get(IPC.shellOpenPath)!
  vi.stubEnv('COGENT_HOME', dir)
  expect(await open({}, { kind: 'storage' })).toBeNull()
  expect(mocks.openPath).toHaveBeenCalledWith(realpathSync.native(dir))
  // 观测目录不存在时先懒建，再交给系统 shell
  expect(await open({}, { kind: 'inspect' })).toBeNull()
  expect(mocks.openPath).toHaveBeenLastCalledWith(realpathSync.native(join(dir, 'inspect')))
  mocks.request.mockResolvedValue(dir)
  expect(await open({}, { kind: 'project', projectId: 'project-a', rootIndex: 0 })).toBeNull()
  expect(mocks.request).toHaveBeenCalledWith('project.directoryTarget', { projectId: 'project-a', rootIndex: 0 }, 7)
  mocks.request.mockRejectedValue(new Error('项目目录不存在或已移除'))
  expect(await open({}, { kind: 'project', projectId: 'missing', rootIndex: 0 })).toContain('已移除')
  expect(await open({}, { kind: 'project', projectId: 'project-a', rootIndex: 3 })).toContain('已移除')
  mocks.openPath.mockClear()
  for (const name of ['program.exe', 'shortcut.lnk', 'normal.txt']) {
    const file = join(dir, name); writeFileSync(file, 'fixture')
    await expect(open({}, file)).rejects.toThrow('需要存储根、观测目录或项目身份')
    mocks.request.mockResolvedValue(file)
    expect(await open({}, { kind: 'project', projectId: 'project-a', rootIndex: 0 })).toBe('该入口仅支持打开普通目录')
  }
  for (const path of ['\\\\attacker\\share', '//attacker/share', '\\\\?\\C:\\folder', 'file://attacker/share']) {
    await expect(open({}, path)).rejects.toThrow('需要存储根、观测目录或项目身份')
    mocks.request.mockResolvedValue(path)
    expect(await open({}, { kind: 'project', projectId: 'project-a', rootIndex: 0 })).toEqual(expect.any(String))
  }
  expect(mocks.openPath).not.toHaveBeenCalled()
})
