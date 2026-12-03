/** 系统目录打开使用真实磁盘判定；普通文件和危险路径在 shell 调用前拒绝。 */
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IpcDeps } from '../../../../src/electron/main/ipc'
import { IPC } from '../../../../src/shared/ipc'

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (_event: unknown, path?: unknown) => Promise<unknown>>(), openPath: vi.fn().mockResolvedValue('') }))
vi.mock('electron', () => ({ shell: { openPath: mocks.openPath }, dialog: { showOpenDialog: vi.fn() } }))
vi.mock('../../../../src/electron/main/ipc/trusted', () => ({ handleTrusted: (name: string, handler: (_event: unknown, path?: unknown) => Promise<unknown>) => mocks.handlers.set(name, handler) }))
import { registerWorkspaceIpc } from '../../../../src/electron/main/ipc/workspace'
const roots: string[] = []
beforeEach(() => { vi.clearAllMocks(); mocks.handlers.clear(); registerWorkspaceIpc({ getWindow: () => null } as IpcDeps) })
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('普通目录可打开，exe/lnk 文件、远程路径和设备路径都不会交给系统 shell', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-directory-open-')); roots.push(dir)
  const open = mocks.handlers.get(IPC.shellOpenPath)!
  expect(await open({}, dir)).toBeNull()
  expect(mocks.openPath).toHaveBeenCalledWith(realpathSync.native(dir))
  mocks.openPath.mockClear()
  for (const name of ['program.exe', 'shortcut.lnk', 'normal.txt']) {
    const file = join(dir, name); writeFileSync(file, 'fixture')
    expect(await open({}, file)).toBe('该入口仅支持打开普通目录')
  }
  for (const path of ['\\\\attacker\\share', '//attacker/share', '\\\\?\\C:\\folder', 'file://attacker/share']) expect(await open({}, path)).toEqual(expect.any(String))
  expect(mocks.openPath).not.toHaveBeenCalled()
})
