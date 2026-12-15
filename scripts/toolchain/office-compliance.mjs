/** Office引擎许可与独立源码制品接线；安装包仅携摘要清单，源码落盘/发布由fetch/audit-sources硬验证。 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { buildBundledSourcesManifest, loadToolchainSourceManifest, normalizeOfficeSourceManifest, complianceArchiveName, ustarHeader, byCodeUnit } from './source-manifest.mjs'

export const OFFICE_SOURCES_REL = 'engines/sources-manifest.json'
export const OFFICE_NOTICE_REL = 'engines/COGENT-NOTICE.txt'
export const OFFICE_RELEASE_REL = 'engines/release-sources.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
function digestFileSync(file, aggregate) {
  const fd = openSync(file, 'r'), hash = createHash('sha256'), chunk = Buffer.alloc(1024 * 1024); let bytes = 0
  try { for (;;) { const read = readSync(fd, chunk, 0, chunk.length, null); if (!read) break; bytes += read; const part = chunk.subarray(0, read); hash.update(part); aggregate?.update(part) } }
  finally { closeSync(fd) }
  return { sha256: hash.digest('hex'), bytes }
}

/** 打包真实入口使用，不能以URL/清单存在代替源码字节；整个合规制品在发行前钉板核验。 */
export function auditOfficeSourceArtifacts({ repo, target, directory, lockId, appVersion, release }) {
  if (!directory) throw new Error('Office正式发行必须配置COGENT_COMPLIANCE_SOURCES_DIR，指向已fetch-sources的真实制品目录')
  const indexFile = join(directory, 'index.json')
  if (!existsSync(indexFile)) throw new Error('Office源码制品缺少index.json；URL登记不代表对应源码已落盘')
  const index = JSON.parse(readFileSync(indexFile, 'utf8')), expected = loadToolchainSourceManifest(repo, target)
  if (index.target !== target || index.lockId !== lockId || index.appVersion !== appVersion || JSON.stringify(index.packages) !== JSON.stringify(expected.packages)) throw new Error('Office源码制品平台/版本/lockId/组件闭包不符')
  const archiveName = complianceArchiveName({ appVersion, target, lockId })
  if (index.version !== 1 || index.release?.archive !== archiveName || index.archive?.name !== archiveName ||
      (release && ['archive', 'url', 'published'].some(key => index.release[key] !== release[key]))) throw new Error('Office源码归档名/发布地址与本次发行不符')
  const unique = new Map(expected.packages.flatMap(pkg => pkg.sources).map(source => [source.archive, source]))
  // 重建生产器的确定性TAR摘要，证明实际长期提供的包包含已验源码及同一索引，而非另一份空包。
  const sources = [...unique.values()].sort((a, b) => byCodeUnit(a.archive, b.archive))
  const sums = Buffer.from(sources.map(source => `${source.sha256}  archives/${source.archive}`).join('\n') + '\n')
  const tarIndex = { ...index }; delete tarIndex.archive
  const entries = [...sources.map(source => ({ name: `archives/${source.archive}`, source })),
    { name: 'SHA256SUMS', data: sums }, { name: 'index.json', data: Buffer.from(JSON.stringify(tarIndex, null, 2) + '\n') }].sort((a, b) => byCodeUnit(a.name, b.name))
  const expectedTar = createHash('sha256')
  for (const entry of entries) {
    const size = entry.source ? entry.source.bytes : entry.data.length
    expectedTar.update(ustarHeader(entry.name, size))
    if (entry.source) {
      const file = join(directory, entry.name)
      if (!existsSync(file)) throw new Error(`Office对应源码未落盘：${entry.source.archive}`)
      const actual = digestFileSync(file, expectedTar)
      if (actual.bytes !== size || actual.sha256 !== entry.source.sha256) throw new Error(`Office对应源码摘要/字节不符：${entry.source.archive}`)
    } else expectedTar.update(entry.data)
    if (size % 512) expectedTar.update(Buffer.alloc(512 - size % 512))
  }
  expectedTar.update(Buffer.alloc(1024))
  if (!index.archive?.name || !existsSync(join(directory, index.archive.name))) throw new Error('Office源码制品缺少用于长期提供的完整归档')
  const archive = digestFileSync(join(directory, index.archive.name))
  if (archive.sha256 !== index.archive.sha256 || archive.bytes !== index.archive.bytes) throw new Error('Office完整源码归档摘要/字节不符')
  if (archive.sha256 !== expectedTar.digest('hex')) throw new Error('Office完整源码归档内容与已验源码闭包不符')
  return { archive: index.archive.name, sha256: archive.sha256, bytes: archive.bytes, sources: unique.size }
}

export function officeComplianceProblems({ lock, target, root }) {
  const problems = []
  let normalized
  try { normalized = normalizeOfficeSourceManifest(lock, target) }
  catch (error) { return [String(error)] }
  for (const [name, engine] of Object.entries(lock.officeEngines)) {
    const spec = engine.targets[target]
    if (name === 'libreoffice' && spec?.omitted === true) continue
    for (const license of spec.licenseFiles ?? engine.licenseFiles) {
      const file = join(root, 'engines', name, license.path)
      if (!existsSync(file)) { problems.push(`Office许可缺失：${name}/${license.path}`); continue }
      const bytes = readFileSync(file)
      if (bytes.length !== license.bytes || sha(bytes) !== license.sha256) problems.push(`Office许可正文摘要不符：${name}/${license.path}`)
    }
    if (name === 'libreoffice') {
      const buildId = spec.buildId ?? engine.buildId
      const versionFile = join(root, 'engines/libreoffice/program', target.startsWith('win') ? 'version.ini' : 'versionrc')
      if (!existsSync(versionFile) || !readFileSync(versionFile, 'utf8').includes(`buildid=${buildId}`)) problems.push('LibreOffice二进制buildid与对应源码不一致')
    }
  }
  for (const item of Object.values(lock.python?.packages ?? {})) for (const asset of item.licenseAssets ?? []) {
    const file = join(root, asset.path)
    if (!existsSync(file)) { problems.push(`Python许可正文缺失：${item.name}/${asset.path}`); continue }
    const bytes = readFileSync(file)
    if (bytes.length !== asset.bytes || sha(bytes) !== asset.sha256) problems.push(`Python许可正文摘要不符：${item.name}/${asset.path}`)
  }
  const file = join(root, OFFICE_SOURCES_REL)
  if (!existsSync(file)) problems.push('Office缺少独立源码清单')
  else try { if (JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) !== JSON.stringify(buildBundledSourcesManifest(normalized))) problems.push('Office源码清单与维护者锁表不符') }
  catch (error) { problems.push(`Office源码清单损坏：${String(error)}`) }
  return problems
}

/** 引擎装配完成后调用；不把metadata写成“对应源码已落盘”，发行前另审计真实源码制品。 */
export function writeOfficeCompliance({ repo, lock, target, staging }) {
  const normalized = normalizeOfficeSourceManifest(lock, target)
  mkdirSync(join(staging, 'engines'), { recursive: true })
  for (const item of Object.values(lock.python?.packages ?? {})) for (const asset of item.licenseAssets ?? []) {
    if (!asset.path.startsWith('engines/licenses/') || asset.path.includes('..') || !asset.file.startsWith('licenses/')) throw new Error('Office Python许可路径非法')
    const bytes = readFileSync(join(repo, asset.file))
    if (bytes.length !== asset.bytes || sha(bytes) !== asset.sha256) throw new Error(`仓库许可正文摘要不符：${asset.file}`)
    mkdirSync(join(staging, 'engines/licenses'), { recursive: true }); writeFileSync(join(staging, asset.path), bytes)
  }
  writeFileSync(join(staging, OFFICE_SOURCES_REL), JSON.stringify(buildBundledSourcesManifest(normalized), null, 2) + '\n')
  const template = `Office Engines and Python Components — Notices and Corresponding Source
Application: {{PROJECT_NAME}} version {{APP_VERSION}} (toolchain lockId {{LOCK_ID}})
Contact: {{CONTACT}}

${normalized.release}
Original license and third-party notices are retained under engines/<name>/ and engines/licenses/.
The separate programs retain their own licenses; their use does not change Cogent's application license.
LGPL Python modules remain inspectable and replaceable in the ordinary Python runtime/overlay; no reverse-engineering prohibition is imposed for debugging modifications to those modules.
Exact binary/source versions and hashes: sources-manifest.json.
This manifest is metadata. The corresponding source archives are a separately audited distribution artifact.
Complete source archive: {{ARCHIVE_NAME}}
Source download: {{RELEASE_URL}}
For at least {{RETENTION_YEARS}} years after distribution, any recipient may request the corresponding sources of bundled GPL/LGPL-covered components from the contact above at no more than reasonable physical distribution cost. MPL-covered source is included in the same artifact. The offer survives loss of the download location.
`
  writeFileSync(join(staging, OFFICE_NOTICE_REL), template)
  const problems = officeComplianceProblems({ lock, target, root: staging })
  if (problems.length) throw new Error(problems.join('\n'))
  return normalized
}
