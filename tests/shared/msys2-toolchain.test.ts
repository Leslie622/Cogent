/** 声明式 Shell 的依赖约束、许可优先过滤、离线回收与 PE 装载闭包。 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

interface Package {
  name: string; version: string; repo?: string; filename: string; sha256: string; bytes: number
  base: string; isize: number; depends: string[]; provides: string[]; licenses: string[]; sources: unknown[]
  requiredBy?: string[]; layer?: string
}
type LicensedPackage = Package & { licenseFiles: string[]; licenseAssets: Array<{ file: string; path: string; sha256: string; sourcePath: string }> }
interface Closure { packages: Package[]; problems: string[]; ignored: unknown[] }
interface MsysApi {
  parseDesc(text: string): Package
  parseDepend(text: string): { name: string; op?: string; version?: string }
  vercmp(a: string, b: string): number
  resolveClosure(args: Record<string, unknown>): Closure
  classifyPackagePath(path: string, licenseFiles?: string[]): { decision: string }
  readPeImports(bytes: Buffer): string[]
  filterServerCaCertificates(text: string, options: { now: Date }): { certificates: string[]; excluded: number }
  verifyPeDllClosure(root: string): { ok: boolean; problems: string[] }
  pruneShellLock(shell: Record<string, unknown>, direct: unknown[]): { targets: { 'win-x64': { packages: Package[] } } }
  pinMissingLicenseTexts(args: Record<string, unknown>): Promise<{ packages: LicensedPackage[]; licenseTexts: Map<string, Buffer> }>
  downloadCached(args: { url: string; cacheDir: string; fileName: string; sha256?: string; bytes?: number }): Promise<string>
  listFilesRecursive(root: string): string[]
}
const msys = await import(pathToFileURL(resolve('scripts/toolchain/msys2.mjs')).href) as MsysApi
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const pkg = (name: string, depends: string[] = [], provides: string[] = []): Package => ({ name, base: name, version: '2.0-1', filename: `${name}.pkg.tar.zst`, sha256: 'a'.repeat(64), bytes: 10, isize: 20, depends, provides, licenses: ['MIT'], sources: [] })
const closure = (packages: Package[], options: Record<string, unknown> = {}) => msys.resolveClosure({ databases: { test: new Map(packages.map(item => [item.name, item])) }, repoOrder: ['test'], base: [], direct: [{ name: 'tool', layer: 'shell-extra' }], ignoreDependencies: [], providesPreference: [], forbiddenPackages: [], ...options })

describe('pacman 声明式闭包', () => {
  it('保留原始字段，解析版本化虚拟依赖与带 epoch/下划线的版本', () => {
    const text = '%NAME%\ntool\n\n%BASE%\nsource-base\n\n%VERSION%\n1:2.0_1-3\n\n%FILENAME%\ntool.pkg.tar.zst\n\n%SHA256SUM%\n' + 'a'.repeat(64) + '\n\n%CSIZE%\n42\n\n%DEPENDS%\nvirtual>=2\n\n%PROVIDES%\ntool-alias=2.0\n'
    expect(msys.parseDesc(text)).toMatchObject({ name: 'tool', base: 'source-base', bytes: 42, depends: ['virtual>=2'], provides: ['tool-alias=2.0'] })
    expect(msys.parseDepend('virtual=1:2.0_1-3')).toEqual({ name: 'virtual', op: '=', version: '1:2.0_1-3' })
    expect(msys.vercmp('1:1.0-1', '9.0-3')).toBeGreaterThan(0)
  })

  it('版本化 PROVIDES 闭合，版本不符/缺依赖/禁止包分别拒绝', () => {
    const provider = pkg('real', [], ['virtual=2.0'])
    expect(closure([pkg('tool', ['virtual>=2']), provider]).problems).toEqual([])
    expect(closure([pkg('tool', ['virtual>=3']), provider]).problems.join()).toContain('virtual')
    expect(closure([pkg('tool', ['missing'])]).problems.join()).toContain('missing')
    expect(closure([pkg('tool', ['perl']), pkg('perl')], { forbiddenPackages: ['perl'] }).problems.join()).toContain('tool → perl')
  })

  it('豁免只作用于明确依赖边，新增直接禁止包不能靠豁免放行', () => {
    const options = { forbiddenPackages: ['vim'], ignoreDependencies: [{ package: 'tool', dependency: 'vim', reason: 'no interactive editor' }] }
    expect(closure([pkg('tool', ['vim']), pkg('vim')], options).problems).toEqual([])
    expect(closure([pkg('tool', ['vim']), pkg('vim')], { ...options, direct: [{ name: 'vim' }] }).problems.join()).toContain('vim')
    expect(closure([pkg('tool', ['other']), pkg('other', ['vim']), pkg('vim')], options).problems.join()).toContain('other → vim')
  })

  it('remove 从已有钉板重求闭包，回收孤立依赖并保留共享依赖', () => {
    const packages = [pkg('tool', ['shared']), pkg('extra', ['orphan', 'shared']), pkg('shared'), pkg('orphan')].map(item => ({ ...item, repo: 'test' }))
    const shell = { provider: 'msys2-pacman', repoOrder: ['test'], base: [], direct: [{ name: 'tool' }, { name: 'extra' }], ignoreDependencies: [], providesPreference: [], forbiddenPackages: [], targets: { 'win-x64': { packages } } }
    const next = msys.pruneShellLock(shell, [{ name: 'tool' }])
    expect(next.targets['win-x64'].packages.map(item => item.name)).toEqual(['shared', 'tool'])
  })

  it('remove 与首次钉板使用一致的来源格式，并按新声明重算 layer', () => {
    const packages = [pkg('base'), pkg('tool', ['shared']), pkg('extra', ['shared']), pkg('shared')].map(item => ({ ...item, repo: 'test', layer: 'stale' }))
    const shell = { repoOrder: ['test'], base: [{ name: 'base' }], direct: [], ignoreDependencies: [], providesPreference: [], forbiddenPackages: [], targets: { 'win-x64': { packages } } }
    const next = msys.pruneShellLock(shell, [{ name: 'tool', layer: 'shell-core' }, { name: 'shared', layer: 'shell-extra' }])
    const pinned = next.targets['win-x64'].packages
    expect(pinned.find(item => item.name === 'base')).toMatchObject({ requiredBy: ['base'], layer: 'base' })
    expect(pinned.find(item => item.name === 'tool')).toMatchObject({ requiredBy: ['direct:shell-core'], layer: 'shell-core' })
    expect(pinned.find(item => item.name === 'shared')).toMatchObject({ requiredBy: ['tool', 'direct:shell-extra'], layer: 'shell-extra' })
    const transitive = msys.pruneShellLock({ ...shell, targets: next.targets }, [{ name: 'tool', layer: 'shell-core' }])
    expect(transitive.targets['win-x64'].packages.find(item => item.name === 'shared')).toMatchObject({ requiredBy: ['tool'], layer: 'transitive' })
  })
})

it('许可优先于文档/头文件过滤，Cygwin 例外正文和显式路径必须保留', () => {
  for (const path of ['usr/share/doc/Cygwin/COPYING', 'usr/share/doc/Cygwin/CYGWIN_LICENSE', 'usr/share/doc/gcc/GCC-RUNTIME-LIBRARY-EXCEPTION.txt', 'usr/share/licenses/a/license.txt']) expect(msys.classifyPackagePath(path).decision).toBe('license')
  expect(msys.classifyPackagePath('usr/share/doc/custom/legal.txt', ['usr/share/doc/custom/legal.txt']).decision).toBe('license')
  for (const path of ['usr/share/doc/manual.html', 'ucrt64/include/a.h', '.PKGINFO', 'usr/share/locale/de/messages.mo']) expect(msys.classifyPackagePath(path).decision).toBe('skip')
  expect(msys.classifyPackagePath('usr/share/locale/zh_CN/messages.mo').decision).toBe('keep')
})

it('CA 束尊重公钥对应的 server-auth 用途、trusted 与钉板 distrust-after 日期', () => {
  const text = readFileSync(resolve('tests/fixtures/msys2-ca-trust.txt'), 'utf8')
  const now = new Date('2026-12-03T00:00:00Z')
  expect(msys.filterServerCaCertificates(text, { now })).toMatchObject({ certificates: [expect.any(String)], excluded: 1 })
  expect(msys.filterServerCaCertificates(text.replaceAll('trusted: true', 'trusted: false'), { now }).certificates).toEqual([])
  expect(msys.filterServerCaCertificates(text.replaceAll('nss-server-distrust-after: "%00"', 'nss-server-distrust-after: "260101000000Z"'), { now }).certificates).toEqual([])
  expect(msys.filterServerCaCertificates(text.replaceAll('nss-server-distrust-after: "%00"', 'nss-server-distrust-after: "301231235959Z"'), { now }).certificates).toHaveLength(1)
})

it('二进制缺许可时从钉板源码提取正文，保留来源和内容摘要，后续装配可离线复制', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-license-')); roots.push(root)
  const cacheDir = join(root, 'cache'); const content = join(root, 'source')
  mkdirSync(cacheDir); mkdirSync(content)
  writeFileSync(join(content, 'COPYING'), 'upstream copyright and license\n')
  const archive = 'tool-2.0-1.src.tar.gz'
  const tarBin = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/tar.exe') : 'tar'
  const tar = spawnSync(tarBin, ['-czf', join(cacheDir, archive), '-C', content, 'COPYING'], { encoding: 'utf8', windowsHide: true })
  expect(tar.status, tar.stderr).toBe(0)
  const bytes = readFileSync(join(cacheDir, archive))
  const source = { role: 'upstream', archive, url: 'https://sources.invalid/' + archive, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
  const { packages: [pinned], licenseTexts } = await msys.pinMissingLicenseTexts({ packages: [{ ...pkg('tool'), licenseFiles: [], sources: [source] }], cacheDir, tarBin })
  expect(pinned.licenseFiles).toHaveLength(1)
  expect(pinned.licenseAssets[0].sourcePath).toBe('COPYING')
  expect(pinned.licenseAssets[0].path).toContain('usr/share/licenses/cogent/tool/')
  expect(existsSync(join(root, 'licenses'))).toBe(false)
  const text = licenseTexts.get(pinned.licenseAssets[0].file)!.toString('utf8')
  expect(text).toBe('upstream copyright and license\n')
  expect(createHash('sha256').update(text).digest('hex')).toBe(pinned.licenseAssets[0].sha256)
})

it('缓存仅在摘要吻合时命中；未钉板、损坏与中断下载保留明确的校验边界', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-download-'))); roots.push(root)
  const data = Buffer.from('complete upstream archive')
  const sha256 = createHash('sha256').update(data).digest('hex')
  let hits = 0
  const server = createServer((request, response) => {
    hits++
    if (request.url === '/abort') { response.writeHead(200, { 'Content-Length': 1000 }); response.write('truncated'); response.destroy(); return }
    response.end(data)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('缺少回环地址')
    const options = { url: `http://127.0.0.1:${address.port}/ok`, cacheDir: root, fileName: 'source.tar.gz' }
    writeFileSync(join(root, options.fileName), 'stale partial file')
    const file = await msys.downloadCached(options)
    expect(readFileSync(file)).toEqual(data)
    expect(hits).toBe(1)
    await msys.downloadCached({ ...options, sha256, bytes: data.length })
    expect(hits).toBe(1)
    await msys.downloadCached(options)
    expect(hits).toBe(2)
    writeFileSync(file, 'corrupt cached file')
    await msys.downloadCached({ ...options, sha256 })
    expect(readFileSync(file)).toEqual(data)
    await expect(msys.downloadCached({ ...options, sha256: '0'.repeat(64) })).rejects.toThrow('SHA-256 不符')
    await expect(msys.downloadCached({ ...options, bytes: data.length + 1 })).rejects.toThrow('字节数不符')
    await expect(msys.downloadCached({ ...options, url: `http://127.0.0.1:${address.port}/abort` })).rejects.toThrow()
    expect(readFileSync(file)).toEqual(data)
    expect(readdirSync(root)).toEqual([options.fileName])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('包内目录链接参与枚举，越界、成环与悬空链接明确拒绝', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-msys-links-'))); roots.push(root)
  const scratch = join(root, 'package'); const target = join(scratch, 'usr/share/tool')
  mkdirSync(target, { recursive: true }); writeFileSync(join(target, 'COPYING'), 'license')
  const alias = join(scratch, 'alias')
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(msys.listFilesRecursive(scratch).map(file => relative(scratch, file).replaceAll('\\', '/')).sort()).toEqual(['alias/COPYING', 'usr/share/tool/COPYING'])
  rmSync(alias)
  symlinkSync(scratch, alias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => msys.listFilesRecursive(scratch)).toThrow('成环')
  rmSync(alias)
  mkdirSync(join(root, 'outside'))
  symlinkSync(join(root, 'outside'), alias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => msys.listFilesRecursive(scratch)).toThrow('链接越界')
  rmSync(alias)
  symlinkSync(join(scratch, 'missing'), alias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => msys.listFilesRecursive(scratch)).toThrow()
})

function pe(importName: string): Buffer {
  const bytes = Buffer.alloc(1024)
  bytes.writeUInt16LE(0x5a4d, 0); bytes.writeUInt32LE(0x80, 0x3c); bytes.writeUInt32LE(0x4550, 0x80)
  bytes.writeUInt16LE(1, 0x86); bytes.writeUInt16LE(240, 0x94); bytes.writeUInt16LE(0x20b, 0x98)
  bytes.writeUInt32LE(16, 0x104); bytes.writeUInt32LE(0x1000, 0x110); bytes.writeUInt32LE(40, 0x114)
  bytes.writeUInt32LE(512, 0x190); bytes.writeUInt32LE(0x1000, 0x194); bytes.writeUInt32LE(512, 0x198); bytes.writeUInt32LE(0x200, 0x19c)
  bytes.writeUInt32LE(0x1040, 0x20c); bytes.write(importName + '\0', 0x240)
  return bytes
}

it('PE 扫描拒绝缺失 DLL；Windows 系统 DLL 和随包搜索路径可放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-pe-')); roots.push(root)
  mkdirSync(join(root, 'usr/bin'), { recursive: true }); mkdirSync(join(root, 'ucrt64/bin'), { recursive: true })
  writeFileSync(join(root, 'usr/bin/tool.exe'), pe('private.dll'))
  expect(msys.readPeImports(pe('KERNEL32.DLL'))).toEqual(['kernel32.dll'])
  expect(msys.verifyPeDllClosure(root)).toMatchObject({ ok: false, problems: [expect.stringContaining('private.dll')] })
  writeFileSync(join(root, 'ucrt64/bin/private.dll'), pe('KERNEL32.DLL'))
  expect(msys.verifyPeDllClosure(root)).toMatchObject({ ok: true, problems: [] })
  const invalid = Buffer.alloc(64); invalid.writeUInt16LE(0x5a4d); invalid.writeUInt32LE(999999, 0x3c)
  expect(() => msys.readPeImports(invalid)).toThrow('PE Header')
})
