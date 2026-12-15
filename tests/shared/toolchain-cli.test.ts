/** 托管工具链维护 CLI、锁表 v3 离线校验、闭包 identity 与删除保护单测。 */
import { afterEach, describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

interface LockClosureEntry {
  path: string
  name: string
  version: string
  integrity: string | null
}
interface ValidationResult {
  ok: boolean
  errors: string[]
  warnings: string[]
}
interface LockModule {
  collectPackageLockClosure: (packageLock: unknown, rootPackages: string[]) => LockClosureEntry[]
  migrateV1ToV2: (v1: unknown) => { version: number; python: { packages: Record<string, { version: string }>; targets: Record<string, { wheels: unknown[] }> } }
  parsePylockToml: (text: string) => Array<{ name: string; rawName: string; version: string; filename: string; url: string; sha256: string; size: number }>
  parseUvAnnotations: (text: string) => Record<string, string[]>
  validateToolchainLock: (lock: unknown, packageLock: unknown) => ValidationResult
}
interface ToolchainCliModule {
  checkRemovalAllowed: (repo: string, lock: unknown, rawSpec: string, opts?: { force?: boolean }) => { keepInRootPackageJson?: boolean }
  cmdCheckConfig: (repo: string) => ValidationResult
  explainWhy: (repo: string, lock: unknown, packageLock: unknown, rawSpec: string) => { direct: boolean; chains?: string[] }
}
interface IdentityModule {
  toolchainIdentity: (repo: string) => Promise<string>
  IDENTITY_SOURCE_FILES: string[]
}
interface AuditModule {
  auditOfficeBundle: (resourcesDir: string, targetPlatformKey: string) => void
}

const REPO = resolve(import.meta.dirname, '../..')
const importScript = <T>(relPath: string): Promise<T> =>
  import(pathToFileURL(join(REPO, relPath)).href) as Promise<T>

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('toolchain lock v3 & CLI', () => {
  it('Shell why 区分直接/传递包，remove 拦截基础层与核心命令', async () => {
    const { checkRemovalAllowed, explainWhy } = await importScript<ToolchainCliModule>('scripts/toolchain.mjs')
    const lock: unknown = JSON.parse(readFileSync(join(REPO, 'scripts/toolchain.lock.json'), 'utf8'))
    const packageLock: unknown = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))
    expect(explainWhy(REPO, lock, packageLock, 'shell:mingw-w64-ucrt-x86_64-git').direct).toBe(true)
    expect(explainWhy(REPO, lock, packageLock, 'shell:libreadline').direct).toBe(false)
    expect(() => checkRemovalAllowed(REPO, lock, 'shell:msys2-runtime')).toThrow('基础包')
    expect(() => checkRemovalAllowed(REPO, lock, 'shell:bash', { force: true })).toThrow('核心命令')
    expect(() => checkRemovalAllowed(REPO, lock, 'shell:libreadline')).toThrow('传递依赖')
  })

  it('仓库当前 scripts/toolchain.lock.json 通过离线 check --config', async () => {
    const { cmdCheckConfig } = await importScript<ToolchainCliModule>('scripts/toolchain.mjs')
    const result = cmdCheckConfig(REPO)
    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  it('collectPackageLockClosure 递归覆盖直接、间接与嵌套路径依赖及 integrity', async () => {
    const { collectPackageLockClosure } = await importScript<LockModule>('scripts/toolchain/lock.mjs')
    const fakeLock = {
      packages: {
        'node_modules/root-a': {
          version: '1.0.0',
          integrity: 'sha512-root-a',
          dependencies: { 'dep-b': '^2.0.0' }
        },
        'node_modules/root-a/node_modules/dep-b': {
          version: '2.1.0',
          integrity: 'sha512-nested-b',
          dependencies: { 'dep-c': '^3.0.0' }
        },
        'node_modules/dep-b': {
          version: '2.9.0',
          integrity: 'sha512-hoisted-b'
        },
        'node_modules/dep-c': {
          version: '3.0.0',
          integrity: 'sha512-c'
        },
        'node_modules/unrelated-ui': {
          version: '9.9.9',
          integrity: 'sha512-ui'
        }
      }
    }
    const closure = collectPackageLockClosure(fakeLock, ['root-a'])
    expect(closure.map(c => c.path)).toEqual([
      'node_modules/dep-c',
      'node_modules/root-a',
      'node_modules/root-a/node_modules/dep-b'
    ])
    expect(closure.find(c => c.path === 'node_modules/root-a/node_modules/dep-b')?.integrity).toBe('sha512-nested-b')
  })

  it('toolchainIdentity 忽略无关前端依赖变动，但对 node-tools 间接依赖升级敏感', async () => {
    const { collectPackageLockClosure } = await importScript<LockModule>('scripts/toolchain/lock.mjs')
    const { toolchainIdentity, IDENTITY_SOURCE_FILES } = await importScript<IdentityModule>('scripts/toolchain/identity.mjs')
    const tmpRepo = mkdtempSync(join(tmpdir(), 'cogent-id-'))
    roots.push(tmpRepo)
    mkdirSync(join(tmpRepo, 'scripts/toolchain'), { recursive: true })
    for (const rel of [...IDENTITY_SOURCE_FILES, 'package-lock.json']) {
      mkdirSync(join(tmpRepo, rel, '..'), { recursive: true })
      cpSync(join(REPO, rel), join(tmpRepo, rel))
    }

    cpSync(join(REPO, 'licenses/msys2'), join(tmpRepo, 'licenses/msys2'), { recursive: true })
    cpSync(join(REPO, 'licenses/office-engines'), join(tmpRepo, 'licenses/office-engines'), { recursive: true })
    const baseId = await toolchainIdentity(tmpRepo)
    for (const script of ['prune.mjs', 'msys2.mjs']) {
      const file = join(tmpRepo, 'scripts/toolchain', script)
      const original = readFileSync(file, 'utf8')
      writeFileSync(file, original + '\n// identity regression\n')
      expect(await toolchainIdentity(tmpRepo)).not.toBe(baseId)
      writeFileSync(file, original)
    }
    const pkgLock = JSON.parse(readFileSync(join(tmpRepo, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; integrity?: string }> }

    pkgLock.packages['node_modules/react'].version = '99.0.0-test'
    writeFileSync(join(tmpRepo, 'package-lock.json'), JSON.stringify(pkgLock))
    expect(await toolchainIdentity(tmpRepo)).toBe(baseId)

    const closure = collectPackageLockClosure(pkgLock, ['docx'])
    const transitive = closure.find(item => item.path !== 'node_modules/docx')
    expect(transitive).toBeDefined()
    pkgLock.packages[transitive!.path].integrity = 'sha512-mutated-transitive-integrity'
    writeFileSync(join(tmpRepo, 'package-lock.json'), JSON.stringify(pkgLock))
    expect(await toolchainIdentity(tmpRepo)).not.toBe(baseId)
  })

  it('validateToolchainLock 拒绝受限许可（AGPL/GPL）和跨平台缺失 wheel', async () => {
    const { validateToolchainLock } = await importScript<LockModule>('scripts/toolchain/lock.mjs')
    const lock = JSON.parse(readFileSync(join(REPO, 'scripts/toolchain.lock.json'), 'utf8')) as {
      python: { packages: Record<string, { license: string }>; targets: Record<string, { wheels: unknown[] }> }
    }
    const pkgLock: unknown = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))
    lock.python.packages.pypdf.license = 'AGPL-3.0-only'
    lock.python.targets['linux-arm64'].wheels.pop()
    const check = validateToolchainLock(lock, pkgLock)
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('受限许可'))).toBe(true)
    expect(check.errors.some(e => e.includes('linux-arm64'))).toBe(true)
  })

  it('完整引擎下载身份、三平台与源码闭包任一缺失都拒绝入锁', async () => {
    const { validateToolchainLock } = await importScript<LockModule>('scripts/toolchain/lock.mjs')
    const original = JSON.parse(readFileSync(join(REPO, 'scripts/toolchain.lock.json'), 'utf8')) as { officeEngines?: Record<string, { sources: unknown[]; targets: Record<string, { sha256: string; executable?: string }> }> }
    const pkgLock: unknown = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))
    for (const mutate of [
      (lock: typeof original) => { delete lock.officeEngines },
      (lock: typeof original) => { lock.officeEngines!.typst.targets['linux-arm64'].executable = '../outside' },
      (lock: typeof original) => { lock.officeEngines!.libreoffice.sources = [] },
      (lock: typeof original) => { lock.officeEngines!.libreoffice.targets['win-x64'].sha256 = 'bad' }
    ]) {
      const lock = structuredClone(original); mutate(lock)
      const result = validateToolchainLock(lock, pkgLock)
      expect(result.ok).toBe(false); expect(result.errors.join('\n')).toMatch(/officeEngines/)
    }
  })

  it('why 与 remove 正确解析传递链并拦截被引用包的删除', async () => {
    const { checkRemovalAllowed, explainWhy } = await importScript<ToolchainCliModule>('scripts/toolchain.mjs')
    const lock: unknown = JSON.parse(readFileSync(join(REPO, 'scripts/toolchain.lock.json'), 'utf8'))
    const pkgLock: unknown = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))

    const whyInfo = explainWhy(REPO, lock, pkgLock, 'python:pypdfium2')
    expect(whyInfo.direct).toBe(false)
    expect(whyInfo.chains).toContain('pdfplumber -> pypdfium2')

    expect(() => checkRemovalAllowed(REPO, lock, 'python:pypdfium2')).toThrow('传递依赖')
    expect(() => checkRemovalAllowed(REPO, lock, 'python:python-docx')).toThrow('仍被 docxtpl 依赖')
    expect(() => checkRemovalAllowed(REPO, lock, 'python:python-pptx')).toThrow('技能引用')
    const excelDecision = checkRemovalAllowed(REPO, lock, 'node:exceljs', { force: true })
    expect(excelDecision.keepInRootPackageJson).toBe(true)
  })

  it('parsePylockToml、parseUvAnnotations 与 migrateV1ToV2 解析准确', async () => {
    const { migrateV1ToV2, parsePylockToml, parseUvAnnotations } = await importScript<LockModule>('scripts/toolchain/lock.mjs')
    const parsed = parsePylockToml(`
[[packages]]
name = "pypdf"
version = "7.2.0"
wheels = [{ url = "https://files.pythonhosted.org/packages/a/b/pypdf-7.2.0-py3-none-any.whl", size = 1234, hashes = { sha256 = "${'1'.repeat(64)}" } }]
`)
    expect(parsed).toEqual([
      {
        name: 'pypdf',
        rawName: 'pypdf',
        version: '7.2.0',
        filename: 'pypdf-7.2.0-py3-none-any.whl',
        url: 'https://files.pythonhosted.org/packages/a/b/pypdf-7.2.0-py3-none-any.whl',
        sha256: '1'.repeat(64),
        size: 1234
      }
    ])

    const ann = parseUvAnnotations(`
pdfplumber==0.11.11
    # via -r -
pypdfium2==5.15.2
    # via pdfplumber
`)
    expect(ann.pypdfium2).toEqual(['pdfplumber'])

    const v2 = migrateV1ToV2({
      version: 1,
      pythonVersion: '3.12.14',
      pythonRelease: '20260901',
      pythonPackages: { pypdf: '6.21.4' },
      wheels: [{ url: 'https://example.com/pypdf-6.21.4-py3-none-any.whl', sha256: '2'.repeat(64) }],
      targets: {
        'win-x64': { pythonTarget: 'x86_64-pc-windows-msvc', pythonSha256: '3'.repeat(64), wheels: [] },
        'linux-x64': { pythonTarget: 'x86_64-unknown-linux-gnu', pythonSha256: '4'.repeat(64), wheels: [] },
        'linux-arm64': { pythonTarget: 'aarch64-unknown-linux-gnu', pythonSha256: '5'.repeat(64), wheels: [] }
      }
    })
    expect(v2.version).toBe(2)
    expect(v2.python.packages.pypdf.version).toBe('6.21.4')
    expect(v2.python.targets['win-x64'].wheels).toHaveLength(1)
  })

  it('office-audit 缺少随包 Python、字体或原生引擎时必须报错拒包', async () => {
    const { auditOfficeBundle } = await importScript<AuditModule>('packaging/lib/office-audit.mjs')
    const fakeRes = mkdtempSync(join(tmpdir(), 'cogent-audit-'))
    roots.push(fakeRes)
    expect(() => auditOfficeBundle(fakeRes, 'win32-x64')).toThrow(/cogent-python\.exe|fonts|engines/)
  })

  it('pruneHeadlessLibreOffice 精准裁剪无头无关语言/词典/桌面资产并保留许可与 version 文件', async () => {
    const { pruneHeadlessLibreOffice } = await importScript<{ pruneHeadlessLibreOffice: (dir: string) => Promise<void> }>('scripts/toolchain/office-engines.mjs')
    const root = mkdtempSync(join(tmpdir(), 'cogent-lo-prune-'))
    roots.push(root)
    const touch = (...parts: string[]) => {
      const p = join(root, ...parts)
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, 'x')
    }
    touch('license.txt'); touch('LICENSE.html'); touch('NOTICE'); touch('program/version.ini')
    touch('Fonts/DejaVuSans.ttf'); touch('help/en-US/default.html'); touch('readmes/readme.txt'); touch('CREDITS.fodt')
    touch('share/extensions/dict-fr/dict.oxt'); touch('share/gallery/arrows.sdg'); touch('share/config/images_colibre.zip')
    touch('share/config/soffice.cfg/modules/swriter/menubar.xml')
    touch('program/resource/fr/LC_MESSAGES/sw.mo'); touch('program/resource/zh_CN/LC_MESSAGES/sw.mo'); touch('program/resource/common/foo')
    touch('share/registry/Langpack-fr.xcd'); touch('share/registry/Langpack-zh-CN.xcd')
    touch('share/registry/res/registry_de.xcd'); touch('share/registry/res/registry_en-GB.xcd'); touch('share/registry/res/fcfg_langpack_zh-CN.xcd')
    await pruneHeadlessLibreOffice(root)
    expect(existsSync(join(root, 'license.txt'))).toBe(true)
    expect(existsSync(join(root, 'program/version.ini'))).toBe(true)
    expect(existsSync(join(root, 'share/config/soffice.cfg/modules/swriter/menubar.xml'))).toBe(true)
    expect(existsSync(join(root, 'program/resource/zh_CN/LC_MESSAGES/sw.mo'))).toBe(true)
    expect(existsSync(join(root, 'program/resource/common/foo'))).toBe(true)
    expect(existsSync(join(root, 'share/registry/Langpack-zh-CN.xcd'))).toBe(true)
    expect(existsSync(join(root, 'share/registry/res/registry_en-GB.xcd'))).toBe(true)
    expect(existsSync(join(root, 'Fonts'))).toBe(false)
    expect(existsSync(join(root, 'share/extensions'))).toBe(false)
    expect(existsSync(join(root, 'share/config/images_colibre.zip'))).toBe(false)
    expect(existsSync(join(root, 'program/resource/fr'))).toBe(false)
    expect(existsSync(join(root, 'share/registry/Langpack-fr.xcd'))).toBe(false)
    expect(existsSync(join(root, 'share/registry/res/registry_de.xcd'))).toBe(false)
  })

  it('linux-x64 锁定 25.8.7 且 linux-arm64 显式 omitted LibreOffice 时锁表与合规校验均通过（缺 reason 则拒绝）', async () => {
    const { validateToolchainLock } = await importScript<LockModule>('scripts/toolchain/lock.mjs')
    const { officeComplianceProblems } = await importScript<{ officeComplianceProblems: (args: object) => string[] }>('scripts/toolchain/office-compliance.mjs')
    const lock = JSON.parse(readFileSync(join(REPO, 'scripts/toolchain.lock.json'), 'utf8')) as {
      officeEngines: {
        typst: { licenses: string[]; licenseFiles: Array<{ path: string; sha256: string; bytes: number }> }
        libreoffice: { targets: Record<string, Record<string, unknown>> }
      }
    }
    const packageLock: unknown = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))
    expect(lock.officeEngines.libreoffice.targets['linux-x64'].version).toBe('25.8.7')
    expect(lock.officeEngines.libreoffice.targets['linux-arm64'].omitted).toBe(true)
    expect(validateToolchainLock(lock, packageLock).ok).toBe(true)

    const missingReason = structuredClone(lock)
    delete missingReason.officeEngines.libreoffice.targets['linux-arm64'].omittedReason
    const invalid = validateToolchainLock(missingReason, packageLock)
    expect(invalid.ok).toBe(false)
    expect(invalid.errors.some((entry) => entry.includes('linux-arm64') && entry.includes('省略必须说明原因'))).toBe(true)

    const root = mkdtempSync(join(tmpdir(), 'cogent-lo-omitted-'))
    roots.push(root)
    const staging = join(root, 'staging')
    mkdirSync(join(staging, 'engines/typst'), { recursive: true })
    // 使用 officeComplianceProblems 检查真实锁表，构造匹配的 LICENSE 摘要与空 python 包段以聚焦 LibreOffice 省略分支
    const customLock = structuredClone(lock) as Record<string, unknown> & {
      python: { packages: Record<string, unknown> }
      officeEngines: {
        typst: { licenses: string[]; licenseFiles: Array<{ path: string; sha256: string; bytes: number }> }
        libreoffice: { targets: Record<string, Record<string, unknown>> }
      }
    }
    customLock.python = { packages: {} }
    const typstLicense = 'typst-license\n'
    const { createHash } = await import('node:crypto')
    customLock.officeEngines.typst.licenseFiles = [{
      path: 'LICENSE',
      sha256: createHash('sha256').update(typstLicense).digest('hex'),
      bytes: Buffer.byteLength(typstLicense)
    }]
    writeFileSync(join(staging, 'engines/typst/LICENSE'), typstLicense)
    const { writeOfficeCompliance } = await importScript<{ writeOfficeCompliance: (args: object) => void }>('scripts/toolchain/office-compliance.mjs')
    writeOfficeCompliance({ repo: root, lock: customLock, target: 'linux-arm64', staging })
    expect(officeComplianceProblems({ lock: customLock, target: 'linux-arm64', root: staging })).toEqual([])

    delete customLock.officeEngines.libreoffice.targets['linux-arm64'].omitted
    expect(officeComplianceProblems({ lock: customLock, target: 'linux-arm64', root: staging }).length).toBeGreaterThan(0)
  })
})
