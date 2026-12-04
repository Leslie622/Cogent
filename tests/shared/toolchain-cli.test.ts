/** 托管工具链维护 CLI、锁表 v3 离线校验、闭包 identity 与删除保护单测。 */
import { afterEach, describe, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    const { toolchainIdentity } = await importScript<IdentityModule>('scripts/toolchain/identity.mjs')
    const tmpRepo = mkdtempSync(join(tmpdir(), 'cogent-id-'))
    roots.push(tmpRepo)
    mkdirSync(join(tmpRepo, 'scripts/toolchain'), { recursive: true })
    for (const rel of [
      'scripts/toolchain.lock.json',
      'scripts/prepare-toolchain.mjs',
      'scripts/toolchain/lock.mjs',
      'scripts/toolchain/msys2.mjs',
      'scripts/toolchain/source-manifest.mjs',
      'scripts/toolchain/prune.mjs',
      'licenses/portable-git/NOTICE.txt',
      'scripts/toolchain/identity.mjs',
      'scripts/toolchain/entry.cs',
      'scripts/toolchain/python-entry.py',
      'scripts/toolchain/office-entry.mjs',
      'scripts/toolchain/esm-register.mjs',
      'scripts/toolchain/esm-loader.mjs',
      'package-lock.json'
    ]) {
      mkdirSync(join(tmpRepo, rel, '..'), { recursive: true })
      cpSync(join(REPO, rel), join(tmpRepo, rel))
    }

    cpSync(join(REPO, 'licenses/msys2'), join(tmpRepo, 'licenses/msys2'), { recursive: true })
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

  it('why 与 remove 正确解析传递链并拦截被引用包的删除', async () => {
    const { checkRemovalAllowed, explainWhy } = await importScript<ToolchainCliModule>('scripts/toolchain.mjs')
    const lock: unknown = JSON.parse(readFileSync(join(REPO, 'scripts/toolchain.lock.json'), 'utf8'))
    const pkgLock: unknown = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))

    const whyInfo = explainWhy(REPO, lock, pkgLock, 'python:pypdfium2')
    expect(whyInfo.direct).toBe(false)
    expect(whyInfo.chains).toContain('pdfplumber -> pypdfium2')

    expect(() => checkRemovalAllowed(REPO, lock, 'python:pypdfium2')).toThrow('传递依赖')
    expect(() => checkRemovalAllowed(REPO, lock, 'python:python-docx')).toThrow('技能引用')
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
    expect(() => auditOfficeBundle(fakeRes, 'win32-x64')).toThrow(/cogent-python\.exe|fonts|libreoffice-kit/)
  })
})
