/** 随包开源源码合规闭包：v3 单源、独立合规制品产出与双门禁审计（落盘/摘要/字节数、NOTICE 长期地址、占位符拒绝）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
interface SourceArtifact { role: 'upstream' | 'recipe' | 'patch'; archive: string; url: string; sha256: string; bytes: number }
interface NormalizedPackage { name: string; version: string; licenses: string[]; licenseFiles: string[]; sources: SourceArtifact[]; note?: string }
interface ShellSourceManifest { lockVersion: number; source: string; release: string; packages: NormalizedPackage[] }
interface ComplianceRelease { archive: string; url: string; published: boolean }
interface AuditResult { ok: boolean; problems: string[]; packages: number; sources: number; bytes: number; index?: Record<string, unknown> }
interface SourceManifestModule {
  COMPLIANCE_RETENTION_YEARS: number
  NOTICE_TEMPLATE: string
  loadShellSourceManifest: (repo: string, target: string) => ShellSourceManifest
  buildBundledSourcesManifest: (manifest: ShellSourceManifest) => Record<string, unknown> & { packages: Array<{ sources: SourceArtifact[] }> }
  complianceArchiveName: (args: { appVersion: string; target: string; lockId: string }) => string
  complianceReleaseUrl: (args: { baseUrl: string; appVersion: string; archiveName: string }) => string
  isPlaceholderUrl: (url: string) => boolean
  renderNoticeTemplate: (template: string, values: Record<string, string | number | undefined>) => string
  resolveComplianceRelease: (args: { baseUrl: string | undefined; appVersion: string; target: string; lockId: string; isRelease: boolean }) => ComplianceRelease
  unresolvedNoticeProblems: (noticeText: string, args: { appVersion: string; lockId: string; archiveName?: string; releaseUrl?: string }) => string[]
  fetchComplianceSources: (args: { repo: string; target: string; outDir: string; appVersion: string; lockId: string; releaseBaseUrl: string | undefined; cacheDir: string; offline: boolean; archive?: boolean }) => Promise<{ packages: number; sources: number; published: boolean; archive: { name: string; sha256: string; bytes: number } | null; releaseUrl: string | null }>
  auditComplianceSources: (args: { repo: string; target: string; complianceDir: string; expectedAppVersion?: string; expectedLockId?: string; noticeText?: string; requirePublished?: boolean }) => Promise<AuditResult>
  writeUstar: (outFile: string, entries: Array<{ name: string; file: string }>) => Promise<void>
}
const {
  COMPLIANCE_RETENTION_YEARS,
  NOTICE_TEMPLATE,
  auditComplianceSources,
  buildBundledSourcesManifest,
  complianceArchiveName,
  complianceReleaseUrl,
  fetchComplianceSources,
  isPlaceholderUrl,
  loadShellSourceManifest,
  renderNoticeTemplate,
  resolveComplianceRelease,
  unresolvedNoticeProblems,
  writeUstar
} = (await import(pathToFileURL(resolve(import.meta.dirname, '../../scripts/toolchain/source-manifest.mjs')).href)) as SourceManifestModule

const repo = resolve(import.meta.dirname, '../..')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')

describe('loadShellSourceManifest（锁表 v3 单源）', () => {
  it('原生读取 48 个声明式包及完整源码登记，不依赖旧索引', () => {
    const manifest = loadShellSourceManifest(repo, 'win-x64')
    expect(manifest.lockVersion).toBe(3)
    expect(manifest.release).toContain('git-for-windows 2.56.1.2-1')
    expect(manifest.packages).toHaveLength(48)
    expect(manifest.packages.some(pkg => pkg.name === 'perl')).toBe(false)
    for (const pkg of manifest.packages) {
      expect(pkg.licenseFiles.length).toBeGreaterThan(0)
      for (const source of pkg.sources) {
        expect(source.archive).toMatch(/^[A-Za-z0-9._+~-]+$/)
        expect(source.sha256).toMatch(/^[a-f0-9]{64}$/)
        expect(source.url.startsWith('https://')).toBe(true)
        expect(source.bytes).toBeGreaterThan(0)
      }
    }
  })

  it('拒绝非 win-x64 目标、非法归档名/地址/摘要/字节数与重复组件', () => {
    expect(() => loadShellSourceManifest(repo, 'linux-x64')).toThrow('win-x64')
    const fixture = fixtureRepo([{ name: 'bash', version: '5.3-1', archive: 'bash src.tar.gz', url: 'https://example.org/bash.tar.gz', sha256: 'a'.repeat(64), bytes: 1 }])
    expect(() => loadShellSourceManifest(fixture, 'win-x64')).toThrow('归档名非法')
    const badUrl = fixtureRepo([{ name: 'bash', version: '5.3-1', archive: 'bash.tar.gz', url: 'http://example.org/bash.tar.gz', sha256: 'a'.repeat(64), bytes: 1 }])
    expect(() => loadShellSourceManifest(badUrl, 'win-x64')).toThrow('HTTPS')
    const badSha = fixtureRepo([{ name: 'bash', version: '5.3-1', archive: 'bash.tar.gz', url: 'https://example.org/bash.tar.gz', sha256: 'abc', bytes: 1 }])
    expect(() => loadShellSourceManifest(badSha, 'win-x64')).toThrow('SHA-256')
    const badBytes = fixtureRepo([{ name: 'bash', version: '5.3-1', archive: 'bash.tar.gz', url: 'https://example.org/bash.tar.gz', sha256: 'a'.repeat(64), bytes: 0 }])
    expect(() => loadShellSourceManifest(badBytes, 'win-x64')).toThrow('字节数')
    const duplicated = fixtureRepo([
      { name: 'bash', version: '5.3-1', archive: 'bash.tar.gz', url: 'https://example.org/bash.tar.gz', sha256: 'a'.repeat(64), bytes: 1 },
      { name: 'bash', version: '5.3-1', archive: 'bash-2.tar.gz', url: 'https://example.org/bash-2.tar.gz', sha256: 'b'.repeat(64), bytes: 1 }
    ])
    expect(() => loadShellSourceManifest(duplicated, 'win-x64')).toThrow('重复')
  })

  it('buildBundledSourcesManifest 仅含元数据、摘要与上游地址', () => {
    const manifest = loadShellSourceManifest(repo, 'win-x64')
    const bundled = buildBundledSourcesManifest(manifest)
    expect(bundled).toMatchObject({ version: 1, lockVersion: 3, packageCount: 48, sourceEntryCount: 48, retentionYears: 3 })
    expect(bundled.bytes).toBeGreaterThan(400_000_000)
    expect(Object.keys(bundled.packages[0])).toEqual(['name', 'version', 'licenses', 'licenseFiles', 'sources'])
    expect(Object.keys(bundled.packages[0].sources[0])).toEqual(['role', 'archive', 'url', 'sha256', 'bytes'])
    expect(JSON.stringify(bundled).length).toBeLessThan(200_000)
  })
})

describe('发布地址与 NOTICE 渲染', () => {
  const lockId = 'c'.repeat(64)
  it('归档名与正式地址按 version/target/lockId12 确定；占位地址被拒绝', () => {
    const archive = complianceArchiveName({ appVersion: '0.1.0', target: 'win-x64', lockId })
    expect(archive).toBe(`cogent-0.1.0-win-x64-shell-sources-${'c'.repeat(12)}.tar`)
    expect(complianceReleaseUrl({ baseUrl: 'https://github.com/acme/app/releases/download/', appVersion: '0.1.0', archiveName: archive })).toBe(`https://github.com/acme/app/releases/download/v0.1.0/${archive}`)
    expect(() => complianceArchiveName({ appVersion: '0.1', target: 'win-x64', lockId })).toThrow('版本非法')
    expect(() => complianceArchiveName({ appVersion: '0.1.0', target: 'win-x64', lockId: 'short' })).toThrow('lockId')
    expect(isPlaceholderUrl('https://github.com/acme/app/releases/download/v0.1.0/x.tar')).toBe(false)
    for (const bad of ['http://github.com/x', 'https://example.com/x.tar', 'not-published: local', 'https://localhost/x', 'https://github.com/{{ORG}}/x', undefined]) expect(isPlaceholderUrl(bad as string), String(bad)).toBe(true)
  })

  it('resolveComplianceRelease：正式发版缺基址直接报错，本地构建标记未发布', () => {
    expect(() => resolveComplianceRelease({ baseUrl: undefined, appVersion: '0.1.0', target: 'win-x64', lockId, isRelease: true })).toThrow('complianceSourceBaseUrl')
    const local = resolveComplianceRelease({ baseUrl: undefined, appVersion: '0.1.0', target: 'win-x64', lockId, isRelease: false })
    expect(local.published).toBe(false)
    expect(isPlaceholderUrl(local.url)).toBe(true)
    const release = resolveComplianceRelease({ baseUrl: 'https://github.com/acme/app/releases/download', appVersion: '0.1.0', target: 'win-x64', lockId, isRelease: true })
    expect(release.published).toBe(true)
    expect(release.url).toBe(`https://github.com/acme/app/releases/download/v0.1.0/${release.archive}`)
  })

  it('仓库 NOTICE 模板渲染后无占位符；缺变量、残留占位符、占位地址与缺失要素均被列出', () => {
    const template = readFileSync(join(repo, NOTICE_TEMPLATE), 'utf8')
    const values = {
      APP_VERSION: '0.1.0',
      PROJECT_NAME: 'Cogent',
      LOCK_ID: lockId,
      ARCHIVE_NAME: `cogent-0.1.0-win-x64-shell-sources-${'c'.repeat(12)}.tar`,
      RELEASE_URL: `https://github.com/acme/app/releases/download/v0.1.0/cogent-0.1.0-win-x64-shell-sources-${'c'.repeat(12)}.tar`,
      CONTACT: 'Cogent (dev@cogent.example.com)',
      RETENTION_YEARS: COMPLIANCE_RETENTION_YEARS
    }
    const notice = renderNoticeTemplate(template, values)
    expect(notice).toContain(values.RELEASE_URL)
    expect(notice).toContain('Written Offer of Source')
    expect(unresolvedNoticeProblems(notice, { appVersion: '0.1.0', lockId, archiveName: values.ARCHIVE_NAME, releaseUrl: values.RELEASE_URL })).toEqual([])
    expect(() => renderNoticeTemplate(template, { ...values, LOCK_ID: undefined })).toThrow('LOCK_ID')
    expect(() => renderNoticeTemplate('{{UNKNOWN_TOKEN}}', values)).toThrow('未解析')
    expect(unresolvedNoticeProblems(notice.replace(values.RELEASE_URL, 'https://example.com/x.tar'), { appVersion: '0.1.0', lockId, archiveName: values.ARCHIVE_NAME, releaseUrl: values.RELEASE_URL })).toEqual(['NOTICE 缺少长期下载地址 ' + values.RELEASE_URL])
    expect(unresolvedNoticeProblems(notice.replace(values.RELEASE_URL, 'https://example.com/x.tar'), { appVersion: '0.1.0', lockId, archiveName: values.ARCHIVE_NAME, releaseUrl: 'https://example.com/x.tar' })).toEqual(['NOTICE 长期下载地址为占位符或不可用：https://example.com/x.tar'])
    expect(unresolvedNoticeProblems(notice.replaceAll('0.1.0', '9.9.9'), { appVersion: '0.1.0', lockId, archiveName: values.ARCHIVE_NAME, releaseUrl: values.RELEASE_URL })).toContain('NOTICE 未标注应用版本 0.1.0')
    expect(unresolvedNoticeProblems('', { appVersion: '', lockId: '' })).toEqual(['NOTICE 为空'])
  })
})

interface FlatFixture { name: string; version: string; archive: string; url: string; sha256: string; bytes: number; extraSources?: Array<{ archive: string; url: string; sha256: string; bytes: number }> }
function fixtureLock(packages: FlatFixture[]) {
  return { version: 3, shell: { targets: { 'win-x64': { packages: packages.map(item => ({ name: item.name, version: item.version, licenses: [], licenseFiles: [], sources: [{ role: 'upstream', archive: item.archive, url: item.url, sha256: item.sha256, bytes: item.bytes }, ...(item.extraSources ?? []).map(extra => ({ ...extra, role: /PKGBUILD$/.test(extra.archive) ? 'recipe' : 'patch' }))] })) } } } }
}
function fixtureRepo(packages: FlatFixture[]): string {
  const root = mkdtempSync(join(tmpdir(), 'cogent-sources-'))
  roots.push(root)
  mkdirSync(join(root, 'scripts/toolchain'), { recursive: true })
  mkdirSync(join(root, 'licenses/portable-git'), { recursive: true })
  writeFileSync(join(root, 'scripts/toolchain.lock.json'), JSON.stringify(fixtureLock(packages)))
  cpSync(join(repo, NOTICE_TEMPLATE), join(root, NOTICE_TEMPLATE))
  return root
}

describe('fetchComplianceSources / auditComplianceSources 双门禁', () => {
  const lockId = 'd'.repeat(64)
  function tinyRepo() {
    const root = mkdtempSync(join(tmpdir(), 'cogent-compliance-'))
    roots.push(root)
    mkdirSync(join(root, 'scripts/toolchain'), { recursive: true })
    mkdirSync(join(root, 'licenses/portable-git'), { recursive: true })
    cpSync(join(repo, NOTICE_TEMPLATE), join(root, NOTICE_TEMPLATE))
    const cacheDir = join(root, 'cache')
    mkdirSync(cacheDir)
    const archives: Record<string, string> = {
      'bash-5.3.020-1.src.tar.gz': 'bash upstream tarball',
      'xpdf-4.06-1.src.tar.zst': 'xpdf upstream tarball',
      'git-for-windows-xpdf-4.06-1-PKGBUILD': 'pkgname=mingw-w64-ucrt-x86_64-xpdf\n',
      'xpdf-only-tools.patch': '--- a/tools\n+++ b/tools\n'
    }
    for (const [name, content] of Object.entries(archives)) writeFileSync(join(cacheDir, name), content)
    const entry = (archive: string, url: string) => ({ archive, url, sha256: sha(archives[archive]), bytes: Buffer.byteLength(archives[archive]) })
    const lock = {
      version: 1,
      release: 'v2.56.1.windows.2',
      packages: [
        { name: 'bash', version: '5.3.020-1', ...entry('bash-5.3.020-1.src.tar.gz', 'https://repo.msys2.org/msys/sources/bash-5.3.020-1.src.tar.gz') },
        {
          name: 'mingw-w64-ucrt-x86_64-xpdf-tools',
          version: '4.06-1',
          ...entry('xpdf-4.06-1.src.tar.zst', 'https://repo.msys2.org/mingw/sources/xpdf-4.06-1.src.tar.zst'),
          extraSources: [
            entry('git-for-windows-xpdf-4.06-1-PKGBUILD', 'https://raw.githubusercontent.com/git-for-windows/MINGW-packages/abc/PKGBUILD'),
            entry('xpdf-only-tools.patch', 'https://raw.githubusercontent.com/git-for-windows/MINGW-packages/abc/only-tools.patch')
          ]
        }
      ]
    }
    writeFileSync(join(root, 'scripts/toolchain.lock.json'), JSON.stringify(fixtureLock(lock.packages)))
    return { root, cacheDir }
  }

  it('离线复用缓存产出 archives/、index.json、SHA256SUMS 与确定性 .tar，并通过审计', async () => {
    const { root, cacheDir } = tinyRepo()
    const outDir = join(root, 'out')
    const releaseBaseUrl = 'https://github.com/acme/app/releases/download'
    const result = await fetchComplianceSources({ repo: root, target: 'win-x64', outDir, appVersion: '0.1.0', lockId, releaseBaseUrl, cacheDir, offline: true })
    expect(result).toMatchObject({ packages: 2, sources: 4, published: true })
    expect(result.archive?.name).toBe(`cogent-0.1.0-win-x64-shell-sources-${'d'.repeat(12)}.tar`)
    expect(readdirSync(join(outDir, 'archives')).sort()).toEqual(['bash-5.3.020-1.src.tar.gz', 'git-for-windows-xpdf-4.06-1-PKGBUILD', 'xpdf-4.06-1.src.tar.zst', 'xpdf-only-tools.patch'])
    const index = JSON.parse(readFileSync(join(outDir, 'index.json'), 'utf8')) as { packages: Array<{ sources: Array<{ role: string }> }> }
    expect(index).toMatchObject({ version: 1, appVersion: '0.1.0', lockId, target: 'win-x64', release: { name: 'git-for-windows ? + msys2-runtime ? (2 packages)', archive: result.archive?.name, url: `${releaseBaseUrl}/v0.1.0/${result.archive?.name}`, published: true, retentionYears: 3 } })
    expect(index.packages[1].sources.map((source: { role: string }) => source.role)).toEqual(['upstream', 'recipe', 'patch'])
    expect(readFileSync(join(outDir, 'SHA256SUMS'), 'utf8').split('\n').filter(Boolean)).toHaveLength(4)
    expect(readFileSync(join(outDir, `${result.archive?.name}.sha256`), 'utf8').startsWith(result.archive?.sha256 ?? 'missing')).toBe(true)
    const tarList = spawnSync(process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar', ['-tf', join(outDir, result.archive!.name)], { encoding: 'utf8' })
    expect(tarList.status, tarList.stderr).toBe(0)
    expect(tarList.stdout.trim().split(/\r?\n/)).toEqual(['SHA256SUMS', 'archives/bash-5.3.020-1.src.tar.gz', 'archives/git-for-windows-xpdf-4.06-1-PKGBUILD', 'archives/xpdf-4.06-1.src.tar.zst', 'archives/xpdf-only-tools.patch', 'index.json'])

    const template = readFileSync(join(root, NOTICE_TEMPLATE), 'utf8')
    const notice = renderNoticeTemplate(template, {
      APP_VERSION: '0.1.0',
      PROJECT_NAME: 'Cogent',
      LOCK_ID: lockId,
      ARCHIVE_NAME: result.archive!.name,
      RELEASE_URL: result.releaseUrl!,
      CONTACT: 'Cogent (dev@cogent.example.com)',
      RETENTION_YEARS: 3
    })
    const audit = await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir, expectedAppVersion: '0.1.0', expectedLockId: lockId, noticeText: notice })
    expect(audit.problems).toEqual([])
    expect(audit).toMatchObject({ ok: true, packages: 2, sources: 4 })

    const noNotice = await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir })
    expect(noNotice.ok).toBe(true)
    expect(existsSync(join(outDir, 'index.json'))).toBe(true)
  })

  it('tar 产出可复现：两次独立产出摘要一致', async () => {
    const { root, cacheDir } = tinyRepo()
    const a = await fetchComplianceSources({ repo: root, target: 'win-x64', outDir: join(root, 'a'), appVersion: '0.1.0', lockId, releaseBaseUrl: 'https://github.com/acme/app/releases/download', cacheDir, offline: true })
    const b = await fetchComplianceSources({ repo: root, target: 'win-x64', outDir: join(root, 'b'), appVersion: '0.1.0', lockId, releaseBaseUrl: 'https://github.com/acme/app/releases/download', cacheDir, offline: true })
    expect(a.archive?.sha256).toBe(b.archive?.sha256)
  })

  it('未配置发布基址时只产出归档目录并标记未发布；正式审计拒绝，占位 NOTICE 被拦截', async () => {
    const { root, cacheDir } = tinyRepo()
    const outDir = join(root, 'out')
    const result = await fetchComplianceSources({ repo: root, target: 'win-x64', outDir, appVersion: '0.1.0', lockId, releaseBaseUrl: undefined, cacheDir, offline: true, archive: false })
    expect(result.published).toBe(false)
    expect(result.archive).toBeNull()
    expect(existsSync(join(outDir, 'index.json'))).toBe(true)
    const strict = await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir, noticeText: renderNoticeTemplate(readFileSync(join(root, NOTICE_TEMPLATE), 'utf8'), {
      APP_VERSION: '0.1.0', PROJECT_NAME: 'Cogent', LOCK_ID: lockId, ARCHIVE_NAME: result.releaseUrl ? `cogent-0.1.0-win-x64-shell-sources-${'d'.repeat(12)}.tar` : '', RELEASE_URL: result.releaseUrl ?? '', CONTACT: 'Cogent (dev@cogent.example.com)', RETENTION_YEARS: 3
    }) })
    expect(strict.ok).toBe(false)
    expect(strict.problems).toEqual(['合规索引标记为未发布；正式发版必须配置 complianceSourceBaseUrl 后重新 fetch-sources'])
    const lenient = await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir, requirePublished: false })
    expect(lenient.problems).toEqual([])
  })

  it('离线缓存缺失、归档篡改、字节数不符、索引漂移、版本或 lockId 不符均拒绝', async () => {
    const { root, cacheDir } = tinyRepo()
    const outDir = join(root, 'out')
    await expect(fetchComplianceSources({ repo: root, target: 'win-x64', outDir, appVersion: '0.1.0', lockId, releaseBaseUrl: 'https://github.com/acme/app/releases/download', cacheDir: join(root, 'empty-cache'), offline: true })).rejects.toThrow('离线缓存缺少')
    await fetchComplianceSources({ repo: root, target: 'win-x64', outDir, appVersion: '0.1.0', lockId, releaseBaseUrl: 'https://github.com/acme/app/releases/download', cacheDir, offline: true })

    expect((await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir, expectedAppVersion: '9.9.9' })).problems).toContainEqual(expect.stringContaining('应用版本'))
    expect((await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir, expectedLockId: 'e'.repeat(64) })).problems).toContainEqual(expect.stringContaining('lockId'))

    const patchFile = join(outDir, 'archives', 'xpdf-only-tools.patch')
    const original = readFileSync(patchFile)
    writeFileSync(patchFile, Buffer.concat([original, Buffer.from('tampered')]))
    const tampered = await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir })
    expect(tampered.problems).toEqual(expect.arrayContaining([expect.stringContaining('SHA-256 不符：xpdf-only-tools.patch'), expect.stringContaining('字节数不符：xpdf-only-tools.patch')]))
    writeFileSync(patchFile, original)

    rmSync(join(outDir, 'archives', 'bash-5.3.020-1.src.tar.gz'))
    expect((await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir })).problems).toContain('缺少对应源码：bash 5.3.020-1/bash-5.3.020-1.src.tar.gz')
    expect((await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: join(root, 'missing') })).problems[0]).toContain('缺少合规索引')

    const indexPath = join(outDir, 'index.json')
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { packages: Array<{ version: string }> }
    index.packages[0].version = '0.0.0'
    writeFileSync(indexPath, JSON.stringify(index))
    expect((await auditComplianceSources({ repo: root, target: 'win-x64', complianceDir: outDir })).problems).toContain('合规索引 packages 与维护者锁表不一致')
  })

  it('writeUstar 拒绝越界条目名，长文件名走 prefix 字段', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-ustar-'))
    roots.push(root)
    const file = join(root, 'f.bin')
    writeFileSync(file, 'hello')
    await expect(writeUstar(join(root, 'x.tar'), [{ name: '../escape', file }])).rejects.toThrow('归档条目路径非法')
    const longName = `${'dir/'.repeat(20)}${'n'.repeat(80)}.bin`
    await writeUstar(join(root, 'long.tar'), [{ name: longName, file }])
    const tarBin = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
    const listed = spawnSync(tarBin, ['-tf', join(root, 'long.tar')], { encoding: 'utf8' })
    expect(listed.status, listed.stderr).toBe(0)
    expect(listed.stdout.trim()).toBe(longName)
    const bytes = readFileSync(join(root, 'long.tar'))
    expect(bytes.length % 512).toBe(0)
    expect(bytes.subarray(257, 263).toString()).toBe('ustar\0')
  })
})
