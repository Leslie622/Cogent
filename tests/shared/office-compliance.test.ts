/** 新办公引擎发行入口：许可按字节钉板、源码必须真实落盘、正式地址/复制闭包不可伪造。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

interface Source { role: string; archive: string; url: string; sha256: string; bytes: number }
interface FakeLock { version: number; officeEngines: Record<string, { version: string; buildId?: string; licenses: string[]; licenseFiles: Array<{ path: string; sha256: string; bytes: number }>; sources: Source[]; targets: Record<string, { archive: string; sha256: string }> }>; python: { packages: object } }
const sourceApi = await import(pathToFileURL(resolve('scripts/toolchain/source-manifest.mjs')).href) as {
  fetchComplianceSources: (args: object) => Promise<{ sources: number; bytes: number }>
  auditComplianceSources: (args: object) => Promise<{ ok: boolean; problems: string[] }>
}
const compliance = await import(pathToFileURL(resolve('scripts/toolchain/office-compliance.mjs')).href) as {
  writeOfficeCompliance: (args: object) => void
  officeComplianceProblems: (args: object) => string[]
}
const { stageToolchainForPack } = await import(pathToFileURL(resolve('packaging/lib/release-staging.mjs')).href) as { stageToolchainForPack: (args: object) => { overlayDir: string; release: { published: boolean } } }
const roots: string[] = [], sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function put(file: string, bytes: string) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes) }
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'cogent-office-compliance-')); roots.push(repo)
  const target = 'linux-x64', lockId = 'a'.repeat(64), runtime = join(repo, 'resources/runtime/toolchain', target), cache = join(repo, 'cache'), out = join(repo, 'compliance')
  const license = 'original complete license\n', lock: FakeLock = { version: 3, officeEngines: {}, python: { packages: {} } }
  for (const name of ['typst', 'libreoffice']) {
    const source = `${name} full source\n`, archive = `${name}-1.tar.gz`
    lock.officeEngines[name] = { version: '1', ...(name === 'libreoffice' ? { buildId: 'revision' } : {}), licenses: ['MPL-2.0'],
      licenseFiles: [{ path: 'LICENSE', sha256: sha(license), bytes: Buffer.byteLength(license) }],
      sources: [{ role: 'upstream', archive, url: `https://sources.cogent.test/${archive}`, sha256: sha(source), bytes: Buffer.byteLength(source) }], targets: { [target]: { archive: `${name}.bin`, sha256: 'b'.repeat(64) } } }
    put(join(cache, archive), source); put(join(runtime, 'engines', name, 'LICENSE'), license)
  }
  put(join(repo, 'scripts/toolchain.lock.json'), JSON.stringify(lock))
  put(join(runtime, 'engines/libreoffice/program/versionrc'), 'buildid=revision\n')
  compliance.writeOfficeCompliance({ repo, lock, target, staging: runtime })
  put(join(runtime, 'runtime.json'), JSON.stringify({ target, lockId, officeEngines: { typst: { version: '1' }, libreoffice: { version: '1' } }, files: {} }))
  const args = { repo, projectConfig: { name: 'Cogent', version: '0.1.0', author: { name: 'Maintainer', email: 'maintainer@cogent.test' }, complianceSourceBaseUrl: 'https://releases.cogent.test' }, targetPlatformKey: target, runtimeDirKey: target, stagingRoot: join(repo, 'stage'), lockId }
  const fetch = () => sourceApi.fetchComplianceSources({ repo, target, outDir: out, appVersion: '0.1.0', lockId, releaseBaseUrl: 'https://releases.cogent.test', cacheDir: cache, offline: true })
  return { repo, runtime, lock, target, lockId, out, args, fetch }
}
describe('Office源码与许可发行门禁', () => {
  it('两平台无Shell时仍生成实际源码制品，正式stage核验归档且仓库模板零写入', async () => {
    const f = fixture(), template = readFileSync(join(f.runtime, 'engines/COGENT-NOTICE.txt'), 'utf8')
    expect((await f.fetch()).sources).toBe(2)
    expect((await sourceApi.auditComplianceSources({ repo: f.repo, target: f.target, complianceDir: f.out, expectedLockId: f.lockId, expectedAppVersion: '0.1.0' })).ok).toBe(true)
    const staged = stageToolchainForPack({ ...f.args, env: { CI: 'true', COGENT_COMPLIANCE_SOURCES_DIR: f.out } })
    expect(staged.release.published).toBe(true)
    expect(existsSync(join(staged.overlayDir, 'engines/release-sources.json'))).toBe(true)
    const release = JSON.parse(readFileSync(join(staged.overlayDir, 'engines/release-sources.json'), 'utf8')) as { artifact: { sources: number; sha256: string } }
    expect(release.artifact.sources).toBe(2); expect(release.artifact.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(readFileSync(join(f.runtime, 'engines/COGENT-NOTICE.txt'), 'utf8')).toBe(template)
  })
  it('正式真实stage拒绝仅URL/清单、源码篡改、错误版本；本地未发布明确保留', async () => {
    const f = fixture()
    expect(() => stageToolchainForPack({ ...f.args, env: { CI: 'true' } })).toThrow('真实制品目录')
    await f.fetch()
    put(join(f.out, 'archives/typst-1.tar.gz'), 'tampered full source')
    expect(() => stageToolchainForPack({ ...f.args, env: { CI: 'true', COGENT_COMPLIANCE_SOURCES_DIR: f.out } })).toThrow('源码摘要/字节不符')
    const result = stageToolchainForPack({ ...f.args, projectConfig: { name: 'Local', version: '0.1.0', author: { name: 'Local' } }, env: {} })
    expect(result.release.published).toBe(false)
  })
  it('许可正文、buildid或源码清单篡改均明确拒绝，不能用文件存在当合规', () => {
    const f = fixture()
    expect(compliance.officeComplianceProblems({ lock: f.lock, target: f.target, root: f.runtime })).toEqual([])
    put(join(f.runtime, 'engines/typst/LICENSE'), 'substituted license')
    put(join(f.runtime, 'engines/libreoffice/program/versionrc'), 'buildid=other\n')
    put(join(f.runtime, 'engines/sources-manifest.json'), '{}')
    const problems = compliance.officeComplianceProblems({ lock: f.lock, target: f.target, root: f.runtime }).join('\n')
    expect(problems).toContain('许可正文摘要不符'); expect(problems).toContain('buildid'); expect(problems).toContain('清单与维护者锁表不符')
  })
  it('真实stage拒绝换发布地址、别名归档与自报摘要正确的空聚合包', async () => {
    const f = fixture()
    await f.fetch()
    const stage = () => stageToolchainForPack({ ...f.args, env: { CI: 'true', COGENT_COMPLIANCE_SOURCES_DIR: f.out } })
    const file = join(f.out, 'index.json'), original = readFileSync(file, 'utf8')
    const index = JSON.parse(original) as { release: { url: string }; archive: { name: string; bytes: number; sha256: string } }
    index.release.url = 'https://other.cogent.test/wrong.tar'
    put(file, JSON.stringify(index)); expect(stage).toThrow('发布地址')
    put(file, original)
    const renamed = JSON.parse(original) as typeof index
    renamed.archive.name = '../outside.tar'
    put(file, JSON.stringify(renamed)); expect(stage).toThrow('归档名')
    put(file, original)
    const empty = 'valid-self-reported-but-empty'
    const forged = JSON.parse(original) as typeof index
    put(join(f.out, forged.archive.name), empty)
    forged.archive.sha256 = sha(empty); forged.archive.bytes = Buffer.byteLength(empty)
    put(file, JSON.stringify(forged)); expect(stage).toThrow('内容与已验源码闭包不符')
  })
})
