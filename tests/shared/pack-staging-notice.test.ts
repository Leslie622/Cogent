/**
 * 发布层与 lockId 缓存解耦：同 lockId 连续打包不同版本/项目组/发布地址时，暂存 NOTICE、release-sources.json 与 runtime.json 独立且仓库缓存零写入；
 * 同时覆盖分项体积账单与 TypeScript 声明泄漏门禁。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

interface SourceManifestApi {
  NOTICE_TEMPLATE: string
  loadShellSourceManifest: (repo: string, target: string) => unknown
  buildBundledSourcesManifest: (manifest: unknown) => unknown
  unresolvedNoticeProblems: (noticeText: string, args: { appVersion: string; lockId: string; archiveName?: string; releaseUrl?: string }) => string[]
}
interface ProjectConfigLike {
  name: string
  version: string
  homepage?: string
  author: { name: string; email?: string }
  complianceSourceBaseUrl?: string
  extraResources: unknown[]
}
interface SizeSections {
  appAsar: number
  unpackedOut: number
  unpackedNodeModules: number
  unpackedNodeModulesTop: Array<{ name: string; bytes: number }>
  bundledNode: number
  toolchain: number
  toolchainSections: Array<{ name: string; bytes: number }>
  plugins: number
}
interface SizeReport {
  target: string
  sections: SizeSections
}
interface ReleaseStagingApi {
  isReleaseBuild: (env: Record<string, string | undefined>) => boolean
  resolveComplianceBaseUrl: (projectConfig: ProjectConfigLike, env?: Record<string, string | undefined>) => string | undefined
  stageToolchainForPack: (args: { repo: string; projectConfig: ProjectConfigLike; targetPlatformKey: string; runtimeDirKey: string; stagingRoot: string; lockId: string; env?: Record<string, string | undefined> }) => { overlayDir: string | null; release: { archive: string; url: string; published: boolean } | null; notice: string | null }
  collectBundleSizeReport: (args: { appOutDir: string; target: string; runtimeDirKey: string; projectKey: string; version: string; lockId: string }) => SizeReport
  writeBundleSizeReport: (outputDir: string, args: { report: SizeReport; artifacts: Array<{ file: string; bytes: number }> }) => string
  createWslSizeProbe: (runtimeDirKey: string) => string
  parseWslSizeProbe: (probeFile: string) => SizeSections
}
interface ReleaseSources {
  version: number
  appVersion: string
  projectName: string
  target: string
  lockId: string
  shellRelease: string
  sourcesManifest: string
  release: { archive: string; url: string; published: boolean; retentionYears: number }
}
interface StagedManifest {
  lockId: string
  files: Record<string, { sha256: string; bytes: number }>
  shell: { release: string; compliance?: unknown }
}
interface OfficeAuditApi {
  findDeclarationLeaks: (nodeModulesDir: string) => string[]
  parseGlibcRequirements: (readelfOutput: string, ceiling?: string) => { versions: string[]; exceeded: string[]; unknown: string[] }
  auditOfficeBundle: (resourcesDir: string, targetPlatformKey: string) => void
}
const { NOTICE_TEMPLATE, unresolvedNoticeProblems, loadShellSourceManifest, buildBundledSourcesManifest } = (await import(pathToFileURL(resolve(import.meta.dirname, '../../scripts/toolchain/source-manifest.mjs')).href)) as SourceManifestApi
const { collectBundleSizeReport, createWslSizeProbe, parseWslSizeProbe, isReleaseBuild, resolveComplianceBaseUrl, stageToolchainForPack, writeBundleSizeReport } = (await import(pathToFileURL(resolve(import.meta.dirname, '../../packaging/lib/release-staging.mjs')).href)) as ReleaseStagingApi
const { findDeclarationLeaks, parseGlibcRequirements, auditOfficeBundle } = (await import(pathToFileURL(resolve(import.meta.dirname, '../../packaging/lib/office-audit.mjs')).href)) as OfficeAuditApi

const repo = resolve(import.meta.dirname, '../..')
const lockId = 'a'.repeat(64)
const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function sha(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out[relative(dir, full).replaceAll('\\', '/')] = sha(readFileSync(full))
    }
  }
  walk(dir)
  return out
}

/** 模拟已就绪的仓库工具链缓存：只绑定 lockId，不含任何应用版本/发布信息。 */
function fakeRepo({ withShell = true }: { withShell?: boolean } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-pack-staging-')))
  roots.push(root)
  const toolchain = join(root, 'resources/runtime/toolchain/win-x64')
  mkdirSync(join(toolchain, 'bash'), { recursive: true })
  mkdirSync(join(toolchain, 'bin'), { recursive: true })
  writeFileSync(join(toolchain, 'bin/cogent-node.exe'), 'shim')
  writeFileSync(join(toolchain, 'lock-id'), `${lockId}\n`)
  const files: Record<string, { sha256: string; bytes: number }> = {
    'bin/cogent-node.exe': { sha256: sha('shim'), bytes: 4 },
    'lock-id': { sha256: sha(`${lockId}\n`), bytes: 65 }
  }
  let shell: Record<string, unknown> | undefined
  if (withShell) {
    cpSync(join(repo, NOTICE_TEMPLATE), join(toolchain, 'bash/COGENT-NOTICE.txt'))
    writeFileSync(join(toolchain, 'bash/sources-manifest.json'), '{"version":1}\n')
    files['bash/COGENT-NOTICE.txt'] = { sha256: sha(readFileSync(join(toolchain, 'bash/COGENT-NOTICE.txt'))), bytes: statSync(join(toolchain, 'bash/COGENT-NOTICE.txt')).size }
    files['bash/sources-manifest.json'] = { sha256: sha('{"version":1}\n'), bytes: 14 }
    shell = { name: 'PortableGit', version: '2.56.1.2', release: 'v2.56.1.windows.2', sha256: 'b'.repeat(64), sourceComplete: true }
  }
  writeFileSync(join(toolchain, 'runtime.json'), JSON.stringify({ version: 2, target: 'win-x64', lockId, nodeVersion: '22.23.5', pythonVersion: '3.12.14', nodePackages: {}, pythonPackages: {}, fonts: [], ...(shell ? { shell } : {}), files }, null, 2) + '\n')
  return { root, toolchain }
}

const projectA = {
  name: 'Cogent',
  version: '0.1.0',
  author: { name: 'Cogent', email: 'dev@cogent.example.com' },
  complianceSourceBaseUrl: 'https://github.com/acme/app/releases/download',
  extraResources: []
}
const projectB = { name: '项目B助手', version: '0.2.0-beta.1', author: { name: 'Team B', email: 'b@example.com' }, extraResources: [] }

describe('auditOfficeBundle 的合规内容门禁', () => {
  it.each([
    ['sources', /sources-manifest.json 与维护者锁表不符/],
    ['packages', /未登记源码来源：unexpected 1.0/],
    ['lockId', /release-sources.json 与 runtime.json 的 lockId 不符/],
    ['notice', /NOTICE 含未解析占位符/],
    ['url', /release-sources.json 的长期源码地址为占位符/],
    ['unpublished', /正式发版的 NOTICE 未配置长期源码获取地址/]
  ] as const)('实际根路径下的 %s 不合法时拒包', (kind, expected) => {
    vi.stubEnv('CI', kind === 'unpublished' ? 'true' : 'false')
    vi.stubEnv('GITHUB_REF_TYPE', 'branch')
    const { root, toolchain } = fakeRepo()
    mkdirSync(join(toolchain, 'python/Lib/site-packages'), { recursive: true })
    const staged = stageToolchainForPack({ repo: root, projectConfig: projectA, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot: join(root, 'staging'), lockId, env: {} })
    cpSync(staged.overlayDir!, toolchain, { recursive: true })
    const sourceFile = join(toolchain, 'bash/sources-manifest.json')
    writeFileSync(sourceFile, JSON.stringify(buildBundledSourcesManifest(loadShellSourceManifest(repo, 'win-x64'))))
    const lock = JSON.parse(readFileSync(join(repo, 'scripts/toolchain.lock.json'), 'utf8')) as { shell: { targets: { 'win-x64': { packages: Array<{ name: string; version: string }> } } } }
    mkdirSync(join(toolchain, 'bash/etc'))
    const versions = lock.shell.targets['win-x64'].packages.map(pkg => `${pkg.name} ${pkg.version}`).join('\n') + '\n'
    writeFileSync(join(toolchain, 'bash/etc/package-versions.txt'), versions)
    const releaseFile = join(toolchain, 'bash/release-sources.json')
    const release = JSON.parse(readFileSync(releaseFile, 'utf8')) as ReleaseSources
    if (kind === 'sources') writeFileSync(sourceFile, '{}')
    if (kind === 'packages') writeFileSync(join(toolchain, 'bash/etc/package-versions.txt'), versions + 'unexpected 1.0\n')
    if (kind === 'lockId') release.lockId = 'f'.repeat(64)
    if (kind === 'notice') writeFileSync(join(toolchain, 'bash/COGENT-NOTICE.txt'), '{{APP_VERSION}}')
    if (kind === 'url') release.release.url = 'https://example.com/placeholder'
    if (kind === 'unpublished') release.release.published = false
    writeFileSync(releaseFile, JSON.stringify(release))
    // 同步重签 runtime.json，确保拒包来自内容合同，而非已有逐文件摘要门禁。
    const manifestFile = join(toolchain, 'runtime.json')
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as StagedManifest
    for (const rel of ['bash/sources-manifest.json', 'bash/etc/package-versions.txt', 'bash/COGENT-NOTICE.txt', 'bash/release-sources.json']) {
      const bytes = readFileSync(join(toolchain, rel))
      manifest.files[rel] = { sha256: sha(bytes), bytes: bytes.length }
    }
    writeFileSync(manifestFile, JSON.stringify(manifest))
    // 其余运行时故意不造完整假包；断言命中特定内容诊断，不能靠缺文件错误通过。
    expect(() => auditOfficeBundle(join(root, 'resources'), 'win32-x64')).toThrow(expected)
  })
})

describe('stageToolchainForPack', () => {
  it('未提供维护邮箱时以项目真实主页提供联系入口，不生成undefined或虚构邮箱', () => {
    const { root } = fakeRepo()
    const project = { ...projectA, homepage: 'https://github.com/Leslie622/Cogent', author: { name: 'Cogent' } }
    const result = stageToolchainForPack({ repo: root, projectConfig: project, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot: join(root, 'contact-staging'), lockId, env: {} })
    const notice = readFileSync(join(result.overlayDir!, 'bash/COGENT-NOTICE.txt'), 'utf8')
    expect(notice).toContain('Cogent (https://github.com/Leslie622/Cogent)')
    expect(notice).not.toContain('undefined')
  })

  it('同 lockId 两个版本/项目组/发布地址各自渲染独立发布层，仓库工具链零写入', () => {
    const { root, toolchain } = fakeRepo()
    const before = snapshot(toolchain)
    // build.mjs 为每个项目组使用独立 stagingRoot（tmp/cogent-pack-staging/<projectKey>），两次打包互不覆盖。
    const stagingRootA = join(root, 'staging/cogent')
    const stagingRootB = join(root, 'staging/teamb')

    const a = stageToolchainForPack({ repo: root, projectConfig: projectA, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot: stagingRootA, lockId })
    const b = stageToolchainForPack({ repo: root, projectConfig: projectB, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot: stagingRootB, lockId, env: { ...process.env, COGENT_COMPLIANCE_RELEASE_BASE_URL: 'https://downloads.team-b.example.org/cogent' } })

    expect(snapshot(toolchain)).toEqual(before)
    expect(a.overlayDir).toBe(join(stagingRootA, 'win32-x64', 'toolchain-overlay'))
    expect(a.overlayDir).not.toBe(b.overlayDir)
    expect(readdirSync(join(a.overlayDir!, 'bash')).sort()).toEqual(['COGENT-NOTICE.txt', 'release-sources.json'])

    const noticeA = readFileSync(join(a.overlayDir!, 'bash/COGENT-NOTICE.txt'), 'utf8')
    const noticeB = readFileSync(join(b.overlayDir!, 'bash/COGENT-NOTICE.txt'), 'utf8')
    expect(noticeA).toContain(`Cogent version 0.1.0 (toolchain lockId ${lockId})`)
    expect(noticeA).toContain('Cogent (dev@cogent.example.com)')
    expect(noticeA).toContain(`https://github.com/acme/app/releases/download/v0.1.0/cogent-0.1.0-win-x64-shell-sources-${'a'.repeat(12)}.tar`)
    expect(noticeB).toContain('项目B助手 version 0.2.0-beta.1')
    expect(noticeB).toContain(`https://downloads.team-b.example.org/cogent/v0.2.0-beta.1/cogent-0.2.0-beta.1-win-x64-shell-sources-${'a'.repeat(12)}.tar`)
    expect(noticeB).not.toContain('acme')
    expect(unresolvedNoticeProblems(noticeA, { appVersion: '0.1.0', lockId, archiveName: a.release!.archive, releaseUrl: a.release!.url })).toEqual([])

    const releaseA = JSON.parse(readFileSync(join(a.overlayDir!, 'bash/release-sources.json'), 'utf8')) as ReleaseSources
    const releaseB = JSON.parse(readFileSync(join(b.overlayDir!, 'bash/release-sources.json'), 'utf8')) as ReleaseSources
    expect(releaseA).toMatchObject({ version: 1, appVersion: '0.1.0', projectName: 'Cogent', target: 'win-x64', lockId, shellRelease: 'v2.56.1.windows.2', sourcesManifest: 'bash/sources-manifest.json', release: { published: true, retentionYears: 3 } })
    expect(releaseB.release.url).toContain('team-b')
    expect(releaseA.release.archive).not.toBe(releaseB.release.archive)

    const manifestA = JSON.parse(readFileSync(join(a.overlayDir!, 'runtime.json'), 'utf8')) as StagedManifest
    const manifestB = JSON.parse(readFileSync(join(b.overlayDir!, 'runtime.json'), 'utf8')) as StagedManifest
    expect(manifestA.lockId).toBe(lockId)
    expect(manifestA.files['bash/COGENT-NOTICE.txt']).toEqual({ sha256: sha(noticeA), bytes: Buffer.byteLength(noticeA) })
    expect(manifestA.files['bash/release-sources.json']).toEqual({ sha256: sha(readFileSync(join(a.overlayDir!, 'bash/release-sources.json'))), bytes: statSync(join(a.overlayDir!, 'bash/release-sources.json')).size })
    expect(manifestA.files['bin/cogent-node.exe']).toEqual({ sha256: sha('shim'), bytes: 4 })
    expect(manifestA.files['bash/COGENT-NOTICE.txt']).not.toEqual(manifestB.files['bash/COGENT-NOTICE.txt'])
    expect(manifestA.shell.compliance).toEqual({ archive: a.release!.archive, url: a.release!.url, published: true })
    expect(manifestA.shell.release).toBe('v2.56.1.windows.2')
    expect((JSON.parse(readFileSync(join(toolchain, 'runtime.json'), 'utf8')) as StagedManifest).shell.compliance).toBeUndefined()
  })

  it('正式发版（CI/tag）缺发布基址直接拒绝；本地构建标记未发布；lockId 不一致或缺 sources-manifest.json 拒绝', () => {
    const { root } = fakeRepo()
    const stagingRoot = join(root, 'staging')
    const noBase = { ...projectA, complianceSourceBaseUrl: undefined }
    expect(() => stageToolchainForPack({ repo: root, projectConfig: noBase, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot, lockId, env: { CI: 'true' } })).toThrow('complianceSourceBaseUrl')
    expect(() => stageToolchainForPack({ repo: root, projectConfig: noBase, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot, lockId, env: { GITHUB_REF_TYPE: 'tag' } })).toThrow('complianceSourceBaseUrl')
    const local = stageToolchainForPack({ repo: root, projectConfig: noBase, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot, lockId, env: {} })
    expect(local.release?.published).toBe(false)
    expect(local.release?.url).toContain('not-published')
    expect((JSON.parse(readFileSync(join(local.overlayDir!, 'bash/release-sources.json'), 'utf8')) as ReleaseSources).release.published).toBe(false)
    const fromEnv = stageToolchainForPack({ repo: root, projectConfig: noBase, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot, lockId, env: { GITHUB_REPOSITORY: 'acme/app' } })
    expect(fromEnv.release?.url).toBe(`https://github.com/acme/app/releases/download/v0.1.0/${fromEnv.release?.archive}`)
    expect(() => stageToolchainForPack({ repo: root, projectConfig: projectA, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot, lockId: 'f'.repeat(64) })).toThrow('不一致')
    rmSync(join(root, 'resources/runtime/toolchain/win-x64/bash/sources-manifest.json'))
    expect(() => stageToolchainForPack({ repo: root, projectConfig: projectA, targetPlatformKey: 'win32-x64', runtimeDirKey: 'win-x64', stagingRoot, lockId })).toThrow('sources-manifest.json')
  })

  it('Linux 工具链无 shell 段时不生成发布层', () => {
    const { root } = fakeRepo({ withShell: false })
    const result = stageToolchainForPack({ repo: root, projectConfig: projectA, targetPlatformKey: 'linux-x64', runtimeDirKey: 'win-x64', stagingRoot: join(root, 'staging'), lockId })
    expect(result).toEqual({ overlayDir: null, release: null, notice: null })
  })

  it('isReleaseBuild 与 resolveComplianceBaseUrl 优先级', () => {
    expect(isReleaseBuild({})).toBe(false)
    expect(isReleaseBuild({ CI: 'true' })).toBe(true)
    expect(isReleaseBuild({ GITHUB_REF_TYPE: 'tag' })).toBe(true)
    expect(isReleaseBuild({ GITHUB_REF_TYPE: 'branch' })).toBe(false)
    expect(resolveComplianceBaseUrl(projectA, {})).toBe(projectA.complianceSourceBaseUrl)
    expect(resolveComplianceBaseUrl(projectA, { COGENT_COMPLIANCE_RELEASE_BASE_URL: 'https://x.example.org' })).toBe('https://x.example.org')
    expect(resolveComplianceBaseUrl(projectB, { GITHUB_REPOSITORY: 'acme/app' })).toBe('https://github.com/acme/app/releases/download')
    expect(resolveComplianceBaseUrl(projectB, {})).toBeUndefined()
  })
})

describe('分项体积账单与声明泄漏门禁', () => {
  it.each(['linux-x64', 'linux-arm64'])('WSL %s TSV 逐分项解析、排序 Top 10 并删除探针', target => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-wsl-size-'))); roots.push(root)
    const probe = join(root, `bundle-size-probe-${target}.tsv`)
    writeFileSync(probe, [
      'app.asar\t500', 'app.asar.unpacked/out\t30', 'app.asar.unpacked/node_modules\t999',
      `runtime/${target}\t1000`, `runtime/toolchain/${target}\t600`, 'plugins\t2',
      'toolchain:fonts\t100', 'toolchain:python\t500',
      ...Array.from({ length: 12 }, (_, i) => `pkg:/stage with space/node_modules/${i === 11 ? '@scope/tool' : 'pkg' + i}\t${i + 1}`)
    ].join('\r\n') + '\r\n')
    const result = parseWslSizeProbe(probe)
    expect(result).toMatchObject({ appAsar: 500, unpackedOut: 30, unpackedNodeModules: 999, bundledNode: 1000, toolchain: 600, plugins: 2, toolchainSections: [{ name: 'python', bytes: 500 }, { name: 'fonts', bytes: 100 }] })
    expect(result.unpackedNodeModulesTop).toHaveLength(10)
    expect(result.unpackedNodeModulesTop[0]).toEqual({ name: '@scope/tool', bytes: 12 })
    expect(existsSync(probe)).toBe(false)
  })

  const bash = process.platform === 'win32'
    ? [join(repo, 'resources/runtime/toolchain/win-x64/bash/usr/bin/bash.exe'), join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')].find(file => existsSync(file))
    : 'bash'
  it.skipIf(!bash)('真实 Bash 探针只统计各个包，处理 scope、空目录与带空格路径', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-wsl-script-'))); roots.push(root)
    const resources = join(root, 'resources with space')
    const modules = join(resources, 'app.asar.unpacked/node_modules')
    for (const name of ['plain', '@scope/first', '@scope/second', '@empty']) mkdirSync(join(modules, name), { recursive: true })
    for (const dir of ['runtime/toolchain/linux-x64/python', 'runtime/linux-x64', 'plugins']) mkdirSync(join(resources, dir), { recursive: true })
    const script = createWslSizeProbe('linux-x64') + '\nsize_report "$1"'
    const result = spawnSync(bash!, ['--noprofile', '--norc', '-c', script, '--', resources.replaceAll('\\', '/')], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PATH: [dirname(bash!), process.env.PATH].filter(Boolean).join(delimiter) }
    })
    expect(result.status, result.stderr).toBe(0)
    const names = result.stdout.split(/\r?\n/).filter(line => line.startsWith('pkg:')).map(line => line.split('\t')[0].replace(/^.*\/node_modules\//, '')).sort()
    expect(names).toEqual(['@scope/first', '@scope/second', 'plain'])
    rmSync(modules, { recursive: true }); mkdirSync(modules)
    const empty = spawnSync(bash!, ['--noprofile', '--norc', '-c', script, '--', resources.replaceAll('\\', '/')], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PATH: [dirname(bash!), process.env.PATH].filter(Boolean).join(delimiter) } })
    expect(empty.status, empty.stderr).toBe(0)
    expect(empty.stdout).not.toContain('pkg:')
  })

  it('collectBundleSizeReport/writeBundleSizeReport 按目录分项并合并安装器字节数', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-bundle-size-'))
    roots.push(root)
    const resources = join(root, 'win-unpacked', 'resources')
    writeFileSync(join(mkdir(resources, 'app.asar.unpacked/out/main'), 'index.js'), 'out'.repeat(10))
    writeFileSync(join(mkdir(resources, 'app.asar.unpacked/node_modules/pdfjs-dist'), 'package.json'), '{}')
    writeFileSync(join(mkdir(resources, 'app.asar.unpacked/node_modules/@earendil-works/pi-ai'), 'package.json'), '{}')
    writeFileSync(join(mkdir(resources, 'app.asar.unpacked/node_modules/@earendil-works/pi-coding-agent'), 'package.json'), '{}')
    writeFileSync(join(mkdir(resources, 'runtime/win-x64/bin'), 'node.exe'), 'n'.repeat(1000))
    writeFileSync(join(mkdir(resources, 'runtime/toolchain/win-x64/python'), 'python.exe'), 'p'.repeat(300))
    writeFileSync(join(mkdir(resources, 'runtime/toolchain/win-x64/bash'), 'bash.exe'), 'b'.repeat(200))
    writeFileSync(join(mkdir(resources, 'runtime/toolchain/win-x64/fonts'), 'a.ttf'), 'f'.repeat(50))
    writeFileSync(join(mkdir(resources, 'plugins/pdf'), 'plugin.json'), '{}')
    writeFileSync(join(resources, 'app.asar'), 'a'.repeat(500))
    function mkdir(parent: string, ...parts: string[]): string {
      const dir = join(parent, ...parts)
      mkdirSync(dir, { recursive: true })
      return dir
    }
    const report = collectBundleSizeReport({ appOutDir: join(root, 'win-unpacked'), target: 'win-x64', runtimeDirKey: 'win-x64', projectKey: 'cogent', version: '0.1.0', lockId })
    expect(report.sections.appAsar).toBe(500)
    expect(report.sections.unpackedOut).toBe(30)
    expect(report.sections.unpackedNodeModules).toBe(6)
    expect(report.sections.unpackedNodeModulesTop.map(item => item.name)).toEqual(['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', 'pdfjs-dist'])
    expect(report.sections.bundledNode).toBe(1000)
    expect(report.sections.toolchain).toBe(550)
    expect(report.sections.toolchainSections.map(item => item.name)).toEqual(['python', 'bash', 'fonts'])
    expect(report.sections.plugins).toBe(2)
    const artifacts = [{ file: 'cogent-0.1.0-win-x64.exe', bytes: 1234, sha256: 'x' }, { file: 'other.deb', bytes: 99, sha256: 'y' }]
    const file = writeBundleSizeReport(join(root, 'dist'), { report, artifacts })
    expect(file.endsWith('bundle-size-win-x64.json')).toBe(true)
    const payload = JSON.parse(readFileSync(file, 'utf8')) as { artifacts: unknown[]; installerBytes: number; sections: { toolchainSections: Array<{ name: string; bytes: number }> } }
    expect(payload.artifacts).toEqual([{ file: 'cogent-0.1.0-win-x64.exe', bytes: 1234 }])
    expect(payload.installerBytes).toBe(1234)
    expect(payload.sections.toolchainSections[0]).toEqual({ name: 'python', bytes: 300 })
  })

  it('Linux amd64/arm64 账单仅登记各自架构安装器，混合产物不漏记或串记', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-size-target-')); roots.push(root)
    const sections: SizeSections = { appAsar: 1, unpackedOut: 0, unpackedNodeModules: 0, unpackedNodeModulesTop: [], bundledNode: 0, toolchain: 0, toolchainSections: [], plugins: 0 }
    const artifacts = [{ file: 'cogent-0.1.0-win-x64.exe', bytes: 100 }, { file: 'cogent_0.1.0_amd64.deb', bytes: 200 }, { file: 'cogent_0.1.0_arm64.deb', bytes: 300 }]
    for (const [target, expectedBytes] of [['linux-x64', 200], ['linux-arm64', 300]] as const) {
      const file = writeBundleSizeReport(root, { report: { target, sections }, artifacts })
      const payload = JSON.parse(readFileSync(file, 'utf8')) as { installerBytes: number; artifacts: unknown[] }
      expect(payload.installerBytes).toBe(expectedBytes)
      expect(payload.artifacts).toHaveLength(1)
    }
  })

  it('findDeclarationLeaks 拦截 .d.ts/.d.mts/.d.cts 与 @types，跳过带摘要的 libreoffice-kit-*', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-decl-'))
    roots.push(root)
    const modules = join(root, 'node_modules')
    const write = (...parts: string[]) => {
      const file = join(modules, ...parts)
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, '')
    }
    write('pdfjs-dist/package.json')
    write('pdfjs-dist/types/src/display/api.d.ts')
    write('@types/node/index.d.ts')
    write('@earendil-works/pi-tui/dist/index.d.mts')
    write('libreoffice-kit-win32-x64/prebuilds.json')
    write('libreoffice-kit-win32-x64/dist/kit.d.ts')
    const leaks = findDeclarationLeaks(modules)
    expect(leaks).toHaveLength(1)
    expect(leaks[0]).toContain('泄漏 TypeScript 声明（3 处）')
    expect(leaks[0]).toContain('@types')
    expect(leaks[0]).not.toContain('libreoffice-kit')
    rmSync(join(modules, '@types'), { recursive: true })
    rmSync(join(modules, 'pdfjs-dist/types'), { recursive: true })
    rmSync(join(modules, '@earendil-works/pi-tui/dist'), { recursive: true })
    expect(findDeclarationLeaks(modules)).toEqual([])
    expect(findDeclarationLeaks(join(root, 'missing'))).toEqual([])
  })

  it('parseGlibcRequirements 放行两段与三段 <= 2.28 版本，拦截越界版本与未知标记', () => {
    const ok = parseGlibcRequirements([
      '  0x0010:   Name: GLIBC_2.2.5  Flags: none  Version: 2',
      '  0x0020:   Name: GLIBC_2.3.2  Flags: none  Version: 3',
      '  0x0030:   Name: GLIBC_2.3.4  Flags: none  Version: 4',
      '  0x0040:   Name: GLIBC_2.17  Flags: none  Version: 5',
      '  0x0050:   Name: GLIBC_2.28  Flags: none  Version: 6'
    ].join('\n'))
    expect(ok).toEqual({ versions: ['2.2.5', '2.3.2', '2.3.4', '2.17', '2.28'], exceeded: [], unknown: [] })

    const bad = parseGlibcRequirements([
      '  0x0010:   Name: GLIBC_2.2.5  Flags: none  Version: 2',
      '  0x0020:   Name: GLIBC_2.28.1  Flags: none  Version: 3',
      '  0x0030:   Name: GLIBC_2.34  Flags: none  Version: 4',
      '  0x0040:   Name: GLIBC_PRIVATE  Flags: none  Version: 5'
    ].join('\n'))
    expect(bad.exceeded).toEqual(['GLIBC_2.28.1', 'GLIBC_2.34'])
    expect(bad.unknown).toEqual(['GLIBC_PRIVATE'])
  })
})
