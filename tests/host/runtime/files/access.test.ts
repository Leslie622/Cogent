/** 私有域优先于工作区/引用，使用真实文件与 Junction，监测拒绝前没有访问受保护目标。 */
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, lstat: vi.fn(fs.lstat), readlink: vi.fn(fs.readlink), realpath: vi.fn(fs.realpath), open: vi.fn(fs.open) }
})
import { lstat, readlink, realpath, open } from 'node:fs/promises'
import { FileAccessPolicy } from '../../../../src/host/runtime/files/access'
import { FileService } from '../../../../src/host/runtime/files/reader'
import { isSensitiveFilePath } from '../../../../src/shared/files'

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cogent-private-files-')); roots.push(root)
  const workspace = join(root, 'project'), privateRoot = join(root, 'data'), profile = join(root, 'profile')
  await Promise.all([workspace, privateRoot, profile].map(path => mkdir(path)))
  await writeFile(join(workspace, 'readme.md'), 'normal document')
  await writeFile(join(privateRoot, 'ordinary-name.txt'), 'synthetic private marker')
  await writeFile(join(profile, 'Cookies'), 'synthetic profile marker')
  return { root, workspace, privateRoot, profile }
}
afterEach(async () => { vi.clearAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

it('字面私有/敏感路径在所有文件系统调用前拒绝，保留普通源码点文件', async () => {
  const { workspace, privateRoot, profile } = await fixture()
  const policy = new FileAccessPolicy([privateRoot, profile])
  vi.clearAllMocks()
  for (const path of [join(privateRoot, 'ordinary-name.txt'), join(profile, 'Cookies'), join(workspace, '.ssh/id_ed25519'), join(workspace, '.env.production'), join(workspace, 'credentials.json')]) {
    await expect(policy.realPath(path)).rejects.toThrow('私有目录或敏感')
  }
  expect(lstat).not.toHaveBeenCalled(); expect(readlink).not.toHaveBeenCalled(); expect(realpath).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled()
  await writeFile(join(workspace, '.gitignore'), 'node_modules')
  await expect(policy.realPath(join(workspace, '.gitignore'))).resolves.toBe(realpathSync.native(join(workspace, '.gitignore')))
  expect(isSensitiveFilePath(join(workspace, 'id_ed25519.pub'))).toBe(false)
})

it('宽 Home 工作区和父 Markdown 不能覆盖私有域，桌面 context 登记也没有旁路', async () => {
  const { root, workspace, privateRoot, profile } = await fixture()
  const files = new FileService(() => ({ context: { cwd: root, roots: [root], platform: process.platform }, saved: true }), undefined, [privateRoot, profile])
  const parent = await files.resolve('session-a', join(workspace, 'readme.md'))
  const target = join(privateRoot, 'ordinary-name.txt')
  await expect(files.resolve('session-a', target)).rejects.toThrow('私有目录或敏感')
  await expect(files.resolve('session-a', target, undefined, parent.fileId)).rejects.toThrow('私有目录或敏感')
  files.registerDesktopOwner('desktop:wide', [root])
  await expect(files.registerPath('desktop:wide', target)).rejects.toThrow('私有目录或敏感')
  expect(open).not.toHaveBeenCalled()
})

it('目录联接跳进私有根时，readlink 后、跟随受保护文件之前拒绝', async () => {
  const { workspace, privateRoot } = await fixture(), alias = join(workspace, 'alias')
  await symlink(privateRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const policy = new FileAccessPolicy([privateRoot]); vi.clearAllMocks()
  await expect(policy.realPath(join(alias, 'ordinary-name.txt'))).rejects.toThrow('私有目录或敏感')
  expect(readlink).toHaveBeenCalledWith(alias)
  expect(vi.mocked(lstat).mock.calls.some(([path]) => String(path) === join(privateRoot, 'ordinary-name.txt'))).toBe(false)
  expect(open).not.toHaveBeenCalled()
})

it('私有根本身使用别名时，真实位置仍受保护；缺省根未创建不阻断正常文件', async () => {
  const { root, workspace, privateRoot } = await fixture(), alias = join(root, 'private-alias')
  await symlink(privateRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const policy = new FileAccessPolicy([alias, join(root, 'not-created')]); vi.clearAllMocks()
  await expect(policy.realPath(join(privateRoot, 'ordinary-name.txt'))).rejects.toThrow('私有目录或敏感')
  await expect(policy.realPath(join(workspace, 'readme.md'))).resolves.toBe(realpathSync.native(join(workspace, 'readme.md')))
})

it('受管根仅为所属 owner 开放精确子目录，读取和原生动作持续复核身份', async () => {
  const { root, privateRoot } = await fixture()
  const draft = join(privateRoot, 'workspace', 'draft-a'), other = join(privateRoot, 'workspace', 'draft-b')
  await mkdir(draft, { recursive: true }); await mkdir(other)
  await writeFile(join(draft, 'report.txt'), 'managed report')
  await writeFile(join(draft, '.env'), 'sensitive')
  await writeFile(join(other, 'report.txt'), 'other draft')
  const actual = realpathSync.native(draft)
  let owned = true
  const source = (owner: string) => ({ context: { cwd: root, roots: [root], platform: process.platform }, saved: true,
    roots: [{ path: owner === 'managed' ? draft : root, kind: 'directory' as const,
      ...(owner === 'managed' && { managed: true as const }), target: () => { if (!owned) throw new Error('受管目录身份已撤销'); return actual } }] })
  const nestedPrivate = join(draft, 'profile-private')
  await mkdir(nestedPrivate); await writeFile(join(nestedPrivate, 'public.txt'), 'private-profile')
  const files = new FileService(source, undefined, [privateRoot, nestedPrivate])
  const file = await files.resolve('managed', join(draft, 'report.txt'))
  expect(await files.readText({ sessionId: 'managed', fileId: file.fileId, version: file.version, operationId: 'read' })).toMatchObject({ text: 'managed report' })
  for (const [owner, path] of [['ordinary', join(draft, 'report.txt')], ['managed', join(other, 'report.txt')], ['managed', join(privateRoot, 'ordinary-name.txt')], ['managed', join(draft, '.env')], ['managed', join(nestedPrivate, 'public.txt')]]) {
    await expect(files.resolve(owner, path)).rejects.toThrow('私有目录或敏感')
  }
  const alias = join(draft, 'other')
  await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(files.resolve('managed', join(alias, 'report.txt'))).rejects.toThrow('私有目录或敏感')
  // userData若恰好等于草稿根，仍是独立保护域；例外只豁免严格祖先，不能吞掉同根保护。
  const protectedRoot = new FileService(source, undefined, [privateRoot, draft])
  await expect(protectedRoot.resolve('managed', join(draft, 'report.txt'))).rejects.toThrow('私有目录或敏感')
  owned = false
  await expect(files.actionTarget({ sessionId: 'managed', fileId: file.fileId })).rejects.toThrow('身份已撤销')
})
