/** 本机路径在首次 I/O 前拒绝远程/设备输入；真实磁盘正例与链接跟随前拒绝分别验证。 */
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertLocalPath, assertSystemOpenAllowed, localRealpath, localRealpathSync } from '../../src/node/local-path'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, lstat: vi.fn(fs.lstat), readlink: vi.fn(fs.readlink), realpath: vi.fn(fs.realpath) }
})
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), readlinkSync: vi.fn(fs.readlinkSync),
    realpathSync: Object.assign(vi.fn(fs.realpathSync), { native: vi.fn(fs.realpathSync.native) }) }
})
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const actualSync = await vi.importActual<typeof import('node:fs')>('node:fs')
const roots: string[] = []
const root = (): string => { const path = mkdtempSync(join(tmpdir(), 'cogent-local-path-')); roots.push(path); return path }
beforeEach(() => { vi.clearAllMocks() })
afterEach(() => {
  vi.mocked(lstat).mockImplementation(actual.lstat)
  vi.mocked(readlink).mockImplementation(actual.readlink)
  vi.mocked(lstatSync).mockImplementation(actualSync.lstatSync)
  vi.mocked(readlinkSync).mockImplementation(actualSync.readlinkSync)
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('本机字面路径', () => {
  it.each(['malware.exe', 'shortcut.lnk', 'script.js', 'mod.mjs', 'mod.cjs', 'mod.mts', 'mod.cts', 'script.py', 'start.desktop', 'app.AppImage', 'no-extension'])('预览系统打开不执行程序/脚本：%s', name => {
    expect(() => assertSystemOpenAllowed(name, 'text')).toThrow('不能通过文件预览执行')
  })
  it('普通文档、归档与目录仍可交给系统，未知二进制只可另存', () => {
    expect(() => assertSystemOpenAllowed('document.pdf', 'pdf')).not.toThrow()
    expect(() => assertSystemOpenAllowed('report.docx', 'office')).not.toThrow()
    expect(() => assertSystemOpenAllowed('README.md', 'markdown')).not.toThrow()
    expect(() => assertSystemOpenAllowed('archive.zip', 'other')).not.toThrow()
    expect(() => assertSystemOpenAllowed('folder.exe', 'directory')).not.toThrow()
    expect(() => assertSystemOpenAllowed('unrecognized.payload', 'other')).toThrow('可另存')
  })
  it.each(['\\\\server\\share\\file', '//server/share/file', '\\\\?\\C:\\file', '\\\\.\\C:\\file',
    '\\??\\C:\\file', '\\Device\\HarddiskVolume1\\file', 'file://server/share/file', 'C:relative', 'relative', 'bad\0path'])('危险原始路径 %s 不触及文件系统', async path => {
    await expect(localRealpath(path)).rejects.toThrow()
    expect(() => localRealpathSync(path)).toThrow()
    for (const operation of [lstat, readlink, realpath, lstatSync, readlinkSync, realpathSync.native]) expect(operation).not.toHaveBeenCalled()
  })
  it.each(['C:\\folder\\file.txt:stream', 'C:\\NUL', 'C:\\CON .txt', 'C:\\a\\COM¹.txt', 'C:\\a\\CONOUT$.txt', '\\folder\\file'])('Windows ADS/设备和不完整盘符路径拒绝：%s', path => {
    expect(() => assertLocalPath(path, 'win32')).toThrow()
  })
  it('中文、空格和百分号文件名不再做 URI 解码；普通目录也可用', async () => {
    const dir = root(), path = join(dir, '中文 %2e%2e%2f 记录.txt')
    writeFileSync(path, 'literal')
    expect(await localRealpath(path)).toBe(await actual.realpath(path))
    expect(localRealpathSync(path)).toBe(actualSync.realpathSync.native(path))
    expect(await localRealpath(dir)).toBe(await actual.realpath(dir))
    expect(() => assertLocalPath('C:\\folder name\\report%2F.txt', 'win32')).not.toThrow()
    expect(() => assertLocalPath('/folder/name:version.txt', 'linux')).not.toThrow()
  })
  it('真实目录链接/Junction 可访问，重定向后的路径仍逐段检查', async () => {
    const dir = root(), target = join(dir, 'actual'), alias = join(dir, 'alias')
    mkdirSync(target); writeFileSync(join(target, 'file.txt'), 'normal')
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await localRealpath(join(alias, 'file.txt'))).toBe(await actual.realpath(join(target, 'file.txt')))
    expect(localRealpathSync(join(alias, 'file.txt'))).toBe(actualSync.realpathSync.native(join(target, 'file.txt')))
  })
  it('链接的网络目标在跟随前拒绝，不对目标或其子路径发起 lstat/realpath', async () => {
    const dir = root(), alias = join(dir, 'link')
    const info = await actual.lstat(dir)
    info.isSymbolicLink = () => true
    vi.mocked(lstat).mockImplementation(path => String(path) === alias ? Promise.resolve(info) : actual.lstat(path))
    vi.mocked(lstatSync).mockImplementation(path => String(path) === alias ? info : actualSync.lstatSync(path))
    vi.mocked(readlink).mockResolvedValueOnce('\\\\attacker\\share')
    vi.mocked(readlinkSync).mockReturnValueOnce('\\\\attacker\\share')
    await expect(localRealpath(join(alias, 'secret.txt'))).rejects.toThrow('网络共享')
    expect(() => localRealpathSync(join(alias, 'secret.txt'))).toThrow('网络共享')
    expect(realpath).not.toHaveBeenCalled()
    expect(realpathSync.native).not.toHaveBeenCalled()
    for (const [path] of [...vi.mocked(lstat).mock.calls, ...vi.mocked(lstatSync).mock.calls]) {
      expect(String(path).startsWith('\\\\attacker')).toBe(false)
      expect(String(path).includes('secret.txt')).toBe(false)
    }
  })
  it('缺失目标保留真实 ENOENT，不能当作已通过准入', async () => {
    const path = join(root(), 'missing.txt')
    await expect(localRealpath(path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(() => localRealpathSync(path)).toThrow('ENOENT')
  })
})
