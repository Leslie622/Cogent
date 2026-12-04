/** 真文件与持久登记验证来源、撤销、目录/链接换根及父文件有限依赖。 */
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, lstat: vi.fn(fs.lstat), readlink: vi.fn(fs.readlink), open: vi.fn(fs.open) }
})
import { lstat, readlink, open } from 'node:fs/promises'
import { FileService } from '../../../../src/host/runtime/files/reader'
import { FileRootRegistry } from '../../../../src/host/runtime/files/roots'
import { messageFileTargets, type FileSource } from '../../../../src/host/runtime/files/sources'
import { DirectoryGrants } from '../../../../src/host/runtime/attachments/directory-grants'
import { JsonStorageDriver } from '../../../../src/host/storage'
import type { DirectoryRef } from '../../../../src/shared/attachments'
import type { FileReference } from '../../../../src/shared/files'

const temporary: string[] = []
afterEach(async () => { vi.clearAllMocks(); for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'cogent-file-authority-'))); temporary.push(base)
  const cwd = join(base, 'workspace'), outside = join(base, 'outside'), store = join(base, 'store')
  await Promise.all([cwd, outside, store].map(path => mkdir(path)))
  await Promise.all([cwd, outside].flatMap(path => ['doc.md', 'other.txt'].map(name => writeFile(join(path, name), `bytes:${name}`))))
  const context = { cwd, roots: [cwd], platform: process.platform }
  const grants = new DirectoryGrants(store), storage = new JsonStorageDriver(store), rootRegistry = new FileRootRegistry(storage)
  const state = { text: '', references: [] as FileReference[], directories: [] as DirectoryRef[], alive: true }
  const source = (id: string): FileSource => {
    if (!state.alive) throw new Error('会话已删除')
    return { context, saved: true, explicitTargets: id === 'a' ? messageFileTargets(state.text, context) : [],
      references: id === 'a' ? state.references : [], roots: [...context.roots.map(path => rootRegistry.root(path)), ...grants.fileRoots(id === 'a' ? state.directories : [])] }
  }
  const files = new FileService(source, undefined, [store])
  const read = async (file: Awaited<ReturnType<FileService['resolve']>>) => files.readText({ sessionId: 'a', fileId: file.fileId, version: file.version, operationId: crypto.randomUUID() })
  return { base, cwd, outside, context, state, files, grants, rootRegistry, storage, read }
}
it('项目根正常读取；任意自报路径、另一会话或错误回合的精确工具路径不能授信', async () => {
  const f = await fixture(), path = join(f.outside, 'other.txt')
  expect((await f.read(await f.files.resolve('a', 'other.txt'))).text).toBe('bytes:other.txt')
  vi.clearAllMocks()
  await expect(f.files.resolve('a', path)).rejects.toThrow('不在已授权')
  await expect(f.files.resolve('a', join(f.base, 'not-existing', 'file.txt'))).rejects.toThrow('不在已授权')
  expect(lstat).not.toHaveBeenCalled(); expect(readlink).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled()
  f.state.references = [{ path, turnId: 'turn-a' }]
  const file = await f.files.resolve('a', path, 'turn-a')
  expect((await f.read(file)).text).toBe('bytes:other.txt')
  await expect(f.files.resolve('b', path, 'turn-a')).rejects.toThrow('不在已授权')
  await expect(f.files.resolve('a', path, 'turn-b')).rejects.toThrow('不在已授权')
  await expect(f.files.resolve('a', join(f.outside, 'doc.md'), 'turn-a')).rejects.toThrow('不在已授权')
  f.state.references = []
  await expect(f.read(file)).rejects.toThrow('不在已授权')
  await expect(f.files.actionTarget({ sessionId: 'a', fileId: file.fileId })).rejects.toThrow('不在已授权')
})
it('真实显式消息链接只授权该文件；代码/未使用定义不授权，来源撤销使旧ID失效', async () => {
  const f = await fixture(), target = join(f.outside, 'doc.md').replaceAll('\\', '/')
  f.state.text = `\`[文件](${target})\`\n\n[unused]: ${target}`
  await expect(f.files.resolve('a', target)).rejects.toThrow('不在已授权')
  f.state.text = `[文件](${target})`
  const file = await f.files.resolve('a', target)
  expect((await f.read(file)).text).toBe('bytes:doc.md')
  await expect(f.files.resolve('a', join(f.outside, 'other.txt'))).rejects.toThrow('不在已授权')
  f.state.text = ''
  await expect(f.read(file)).rejects.toThrow('不在已授权')
})
it('父文件只向其目录转授本地依赖；父lease关闭可存活，来源撤销、向上扩权及私有域仍拒绝', async () => {
  const f = await fixture(), target = join(f.outside, 'doc.md').replaceAll('\\', '/')
  f.state.text = `[文件](${target})`
  const parent = await f.files.resolve('a', target, undefined, undefined, true)
  const child = await f.files.resolve('a', './other.txt', undefined, parent.fileId, true)
  await writeFile(join(f.base, 'escape.txt'), 'escape')
  await expect(f.files.resolve('a', '../escape.txt', undefined, parent.fileId)).rejects.toThrow('超出父文件')
  await expect(f.files.resolve('a', join(f.base, 'escape.txt'), undefined, parent.fileId)).rejects.toThrow('超出父文件')
  await expect(f.files.resolve('a', join(f.base, 'store', 'private.txt'), undefined, parent.fileId)).rejects.toThrow('私有目录或敏感')
  f.files.release({ sessionId: 'a', fileId: parent.fileId })
  expect((await f.read(child)).text).toBe('bytes:other.txt')
  f.state.text = ''
  await expect(f.read(child)).rejects.toThrow('不在已授权')
})
it('工作区内的 Junction 不能越根；已登记工作区根跨重启换目标也不能重新授信', async () => {
  const f = await fixture(), link = join(f.cwd, 'link'), rootAlias = join(f.base, 'selected')
  await symlink(f.outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(f.files.resolve('a', join(link, 'other.txt'))).rejects.toThrow('超出授权根')
  await symlink(f.cwd, rootAlias, process.platform === 'win32' ? 'junction' : 'dir')
  f.rootRegistry.target(rootAlias)
  await unlink(rootAlias); await symlink(f.outside, rootAlias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => new FileRootRegistry(f.storage).target(rootAlias)).toThrow('真实位置已变化')
})
it('目录登记表决定实际根，伪造展示路径/owner不转授；已移除的无关目录不阻断项目文件', async () => {
  const f = await fixture(), ref = f.grants.register('draft-a', f.outside)
  f.state.directories = [{ ...ref, path: f.base }]
  expect((await f.read(await f.files.resolve('a', join(f.outside, 'other.txt')))).text).toBe('bytes:other.txt')
  await expect(f.files.resolve('a', join(f.base, 'invented.txt'))).rejects.toThrow('不在已授权')
  f.state.directories = [{ ...ref, owner: { kind: 'draft', draftId: 'foreign' } }]
  await expect(f.files.resolve('a', join(f.outside, 'other.txt'))).rejects.toThrow('不在已授权')
  f.state.directories = [ref]; f.grants.release(ref.id!, 'draft-a')
  expect((await f.read(await f.files.resolve('a', 'other.txt'))).text).toBe('bytes:other.txt')
  await expect(f.files.resolve('a', join(f.outside, 'other.txt'))).rejects.toThrow('不在已授权')
})
