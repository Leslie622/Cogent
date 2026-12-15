/**
 * 随包开源源码合规闭包的统一读取、规范化、下载与审计。
 * 原生读取 toolchain.lock.json v3 的 shell.targets.win-x64.packages[].sources[]（upstream/recipe/patch）；安装包只携带
 * buildBundledSourcesManifest 产出的元数据清单与 NOTICE 模板，源码归档由 fetchComplianceSources 独立产出长期合规制品
 * （归档目录 + index.json + SHA256SUMS + 可选 .tar），auditComplianceSources 在发行前逐一核对落盘文件、字节数、SHA-256 以及 NOTICE 中的长期下载地址。
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { copyFile, mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const SOURCE_MANIFEST_VERSION = 1
export const COMPLIANCE_RETENTION_YEARS = 3
export const TOOLCHAIN_LOCK = 'scripts/toolchain.lock.json'
export const NOTICE_TEMPLATE = 'licenses/portable-git/NOTICE.txt'
export const NOTICE_TOKENS = ['APP_VERSION', 'PROJECT_NAME', 'LOCK_ID', 'ARCHIVE_NAME', 'RELEASE_URL', 'CONTACT', 'RETENTION_YEARS']
const ARCHIVE_NAME_RE = /^[A-Za-z0-9._+~-]+$/
const SHA256_RE = /^[a-f0-9]{64}$/
export const UNRESOLVED_TOKEN_RE = /\{\{[A-Z_]+\}\}/
export const PLACEHOLDER_RE = /\{\{|\bexample\.(?:com|org|net|io)\b|\blocalhost\b|\b(?:PENDING|TBD|TODO|placeholder|not-published)\b/i

/** 码元序比较，保证不同平台/区域设置下归档与清单顺序一致。 */
export function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function assertSource(item, where) {
  if (!item || typeof item !== 'object') throw new Error(`${where}：源码条目非法`)
  if (!ARCHIVE_NAME_RE.test(String(item.archive ?? ''))) throw new Error(`${where}：源码归档名非法：${String(item.archive)}`)
  if (!/^https:\/\//.test(String(item.url ?? ''))) throw new Error(`${where}：源码下载地址必须为 HTTPS：${item.archive}`)
  if (!SHA256_RE.test(String(item.sha256 ?? ''))) throw new Error(`${where}：源码归档缺少合法 SHA-256：${item.archive}`)
  if (!Number.isInteger(item.bytes) || item.bytes <= 0) throw new Error(`${where}：源码归档字节数非法：${item.archive}`)
}

/** 读取锁表 v3 的 Shell 钉板闭包：每个组件输出 name/version/licenses/licenseFiles/sources[]，并校验每条源码登记的归档名、HTTPS 地址、SHA-256 与字节数。 */
export function loadShellSourceManifest(repo, target = 'win-x64') {
  const lock = JSON.parse(readFileSync(join(repo, TOOLCHAIN_LOCK), 'utf8'))
  return normalizeShellSourceManifest(lock, target)
}

/** Office/弱copyleft Python 与对应平台Shell共用同一可下载/审计的真实源码制品，不改变旧Shell索引。 */
export function loadToolchainSourceManifest(repo, target = 'win-x64') {
  const lock = JSON.parse(readFileSync(join(repo, TOOLCHAIN_LOCK), 'utf8'))
  if (!lock.officeEngines) return loadShellSourceManifest(repo, target)
  const office = normalizeOfficeSourceManifest(lock, target)
  const shell = target === 'win-x64' ? normalizeShellSourceManifest(lock, target) : undefined
  return { lockVersion: 3, source: `${TOOLCHAIN_LOCK}#officeEngines+python${shell ? '+shell' : ''}`,
    release: [shell?.release, office.release].filter(Boolean).join('; '), packages: [...(shell?.packages ?? []), ...office.packages].sort((a, b) => byCodeUnit(a.name, b.name)) }
}

export function normalizeOfficeSourceManifest(lock, target) {
  const packages = []
  for (const name of ['typst', 'libreoffice']) {
    const item = lock.officeEngines?.[name], platform = item?.targets?.[target]
    if (!item?.version || !platform) throw new Error(`办公源码缺少 ${name}/${target} 对应二进制`)
    if (name === 'libreoffice' && platform.omitted === true) continue
    const version = platform.version ?? item.version
    const rawSources = platform.sources ?? item.sources
    if (!Array.isArray(rawSources) || rawSources.length === 0) throw new Error(`${name} 缺少已钉板对应源码闭包`)
    const licenseFiles = platform.licenseFiles ?? item.licenseFiles
    if (!Array.isArray(licenseFiles) || licenseFiles.length === 0 || !Array.isArray(item.licenses) || item.licenses.length === 0) throw new Error(`${name} 缺少许可正文摘要`)
    const sources = rawSources.map(source => { assertSource(source, name); return { role: source.role ?? 'upstream', archive: source.archive, url: source.url, sha256: source.sha256, bytes: source.bytes } })
    for (const file of licenseFiles) if (!ARCHIVE_NAME_RE.test(file.path?.replaceAll('/', '_') ?? '') || file.path.startsWith('/') || file.path.split('/').includes('..') || !SHA256_RE.test(file.sha256 ?? '') || !Number.isInteger(file.bytes) || file.bytes < 1) throw new Error(`${name} 许可文件非法`)
    packages.push({ name, version, licenses: [...item.licenses], licenseFiles: licenseFiles.map(file => `engines/${name}/${file.path}`), sources,
      note: `对应二进制 ${platform.archive} sha256=${platform.sha256}；许可与构建来源逐组件保留` })
  }
  for (const item of Object.values(lock.python?.packages ?? {})) if (/LGPL|GPL|MPL/.test(item.license ?? '')) {
    if (!item.source) throw new Error(`${item.name} ${item.version} 弱copyleft依赖缺少对应源码`)
    assertSource(item.source, item.name)
    packages.push({ name: item.name, version: item.version, licenses: [item.license], licenseFiles: (item.licenseAssets ?? []).map(asset => asset.path), sources: [{ role: 'upstream', ...item.source }] })
  }
  return { lockVersion: 3, source: `${TOOLCHAIN_LOCK}#officeEngines+python`, release: `Office engines ${packages.map(item => `${item.name} ${item.version}`).join(', ')}`, packages: packages.sort((a, b) => byCodeUnit(a.name, b.name)) }
}

/** 候选锁表在写回前也走同一规范化与合规校验。 */
export function normalizeShellSourceManifest(lock, target = 'win-x64') {
  if (target !== 'win-x64') throw new Error(`锁表 v3 仅为 win-x64 登记 Shell 源码闭包，收到 ${target}`)
  const packages = lock?.version === 3 ? lock.shell?.targets?.[target]?.packages : undefined
  if (!Array.isArray(packages) || packages.length === 0) throw new Error(`${TOOLCHAIN_LOCK} 缺少 v3 shell.targets.${target}.packages`)
  const seen = new Set()
  const normalized = packages.map(item => {
    if (!item?.name || !item?.version) throw new Error(`${TOOLCHAIN_LOCK} shell 包缺少 name/version`)
    const key = `${item.name} ${item.version}`
    if (seen.has(key)) throw new Error(`${TOOLCHAIN_LOCK} shell 包重复：${key}`)
    seen.add(key)
    if (!Array.isArray(item.sources) || item.sources.length === 0) throw new Error(`${key} 缺少对应源码登记`)
    const sources = item.sources.map(source => {
      assertSource(source, key)
      if (!['upstream', 'recipe', 'patch'].includes(source.role)) throw new Error(`${key}：源码角色非法 ${String(source.role)}`)
      return { role: source.role, archive: source.archive, url: source.url, sha256: source.sha256, bytes: source.bytes }
    })
    const archives = new Set()
    for (const source of sources) {
      if (archives.has(source.archive)) throw new Error(`${key}：源码归档重复引用：${source.archive}`)
      archives.add(source.archive)
    }
    return {
      name: item.name,
      version: item.version,
      licenses: Array.isArray(item.licenses) ? [...item.licenses] : [],
      licenseFiles: Array.isArray(item.licenseFiles) ? [...item.licenseFiles] : [],
      sources,
      ...(item.note ? { note: item.note } : {})
    }
  })
  const git = normalized.find(item => item.name === 'mingw-w64-ucrt-x86_64-git')
  const runtime = normalized.find(item => item.name === 'msys2-runtime')
  return {
    lockVersion: 3,
    source: `${TOOLCHAIN_LOCK}#shell.targets.${target}`,
    release: `git-for-windows ${git?.version ?? '?'} + msys2-runtime ${runtime?.version ?? '?'} (${normalized.length} packages)`,
    packages: normalized.sort((a, b) => byCodeUnit(a.name, b.name))
  }
}

/** 实际随包组件必须逐一匹配锁表源码登记；归档落盘由 fetch/audit-sources 验证。 */
export function sourceClosureProblems(manifestPackages, actualPackages) {
  const problems = []
  const entries = new Map(manifestPackages.map(item => [`${item.name} ${item.version}`, item]))
  for (const item of actualPackages) {
    const key = `${item.name} ${item.version}`
    const source = entries.get(key)
    if (!source) { problems.push(`未登记源码来源：${key}`); continue }
    if (!Array.isArray(source.sources) || source.sources.length === 0) { problems.push(`缺少锁定对应源码：${key}`); continue }
    for (const extra of source.sources) {
      if (!extra.archive || !SHA256_RE.test(extra.sha256 ?? '')) problems.push(`缺少对应构建脚本或补丁：${key}/${extra.archive ?? '<unknown>'}`)
    }
  }
  for (const key of entries.keys()) if (!actualPackages.some(item => `${item.name} ${item.version}` === key)) problems.push(`源码索引包含非当前组件：${key}`)
  return problems
}

/** 写入安装包 bash/sources-manifest.json 的轻量清单：仅元数据、校验摘要与上游地址，零源码归档；sourceCount/bytes 按去重后的归档统计。 */
export function buildBundledSourcesManifest(manifest) {
  const unique = new Map()
  for (const pkg of manifest.packages) for (const source of pkg.sources) unique.set(source.archive, source)
  return {
    version: SOURCE_MANIFEST_VERSION,
    lockVersion: manifest.lockVersion,
    release: manifest.release,
    packageCount: manifest.packages.length,
    sourceCount: unique.size,
    sourceEntryCount: manifest.packages.reduce((sum, pkg) => sum + pkg.sources.length, 0),
    bytes: [...unique.values()].reduce((sum, item) => sum + item.bytes, 0),
    retentionYears: COMPLIANCE_RETENTION_YEARS,
    packages: manifest.packages.map(pkg => ({
      name: pkg.name,
      version: pkg.version,
      licenses: pkg.licenses,
      licenseFiles: pkg.licenseFiles,
      ...(pkg.note ? { note: pkg.note } : {}),
      sources: pkg.sources.map(({ role, archive, url, sha256, bytes }) => ({ role, archive, url, sha256, bytes }))
    }))
  }
}

export function complianceArchiveName({ appVersion, target, lockId }) {
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(appVersion ?? ''))) throw new Error(`应用版本非法：${appVersion}`)
  if (!SHA256_RE.test(String(lockId ?? ''))) throw new Error('lockId 非法，无法生成源码合规归档名')
  return `cogent-${appVersion}-${target}-shell-sources-${lockId.slice(0, 12)}.tar`
}

export function complianceReleaseUrl({ baseUrl, appVersion, archiveName }) {
  if (!/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(String(baseUrl ?? '').replace(/\/$/, ''))) throw new Error(`合规发布基址非法：${baseUrl}`)
  return `${baseUrl.replace(/\/$/, '')}/v${appVersion}/${archiveName}`
}

export function isPlaceholderUrl(url) {
  return typeof url !== 'string' || !/^https:\/\/[^\s/]+\/[^\s]*$/.test(url) || PLACEHOLDER_RE.test(url)
}

/** 正式发版必须有真实基址；本地构建允许标记为未发布，但 afterPack 与 audit-sources 在 CI/tag 下拒绝。 */
export function resolveComplianceRelease({ baseUrl, appVersion, target, lockId, isRelease }) {
  const archive = complianceArchiveName({ appVersion, target, lockId })
  if (baseUrl) return { archive, url: complianceReleaseUrl({ baseUrl, appVersion, archiveName: archive }), published: true }
  if (isRelease) throw new Error(`正式发版必须配置 projects.<key>.complianceSourceBaseUrl（或 COGENT_COMPLIANCE_RELEASE_BASE_URL），否则 NOTICE 中的源码获取地址无法兑现`)
  return { archive, url: `not-published: 本地构建未配置 complianceSourceBaseUrl；对外分发前必须将 ${archive} 发布至 GitHub Release 并写入该地址`, published: false }
}

export function renderNoticeTemplate(template, values) {
  const missing = NOTICE_TOKENS.filter(token => values[token] === undefined)
  if (missing.length > 0) throw new Error(`渲染 NOTICE 缺少变量：${missing.join(', ')}`)
  let text = template
  for (const token of NOTICE_TOKENS) text = text.replaceAll(`{{${token}}}`, String(values[token]))
  if (UNRESOLVED_TOKEN_RE.test(text)) throw new Error('NOTICE 仍含未解析占位符')
  return text
}

export function unresolvedNoticeProblems(noticeText, { appVersion, lockId, archiveName, releaseUrl }) {
  const problems = []
  if (typeof noticeText !== 'string' || noticeText.trim() === '') return ['NOTICE 为空']
  if (UNRESOLVED_TOKEN_RE.test(noticeText)) problems.push('NOTICE 含未解析占位符')
  if (!noticeText.includes(`v${appVersion}`) && !noticeText.includes(appVersion)) problems.push(`NOTICE 未标注应用版本 ${appVersion}`)
  if (!noticeText.includes(lockId.slice(0, 12))) problems.push('NOTICE 未标注 lockId')
  if (archiveName && !noticeText.includes(archiveName)) problems.push(`NOTICE 缺少源码归档名 ${archiveName}`)
  if (releaseUrl) {
    if (isPlaceholderUrl(releaseUrl)) problems.push(`NOTICE 长期下载地址为占位符或不可用：${releaseUrl}`)
    if (!noticeText.includes(releaseUrl)) problems.push(`NOTICE 缺少长期下载地址 ${releaseUrl}`)
  }
  return problems
}

export function digestBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
export async function digestFile(file) {
  const hash = createHash('sha256'); let bytes = 0
  for await (const part of createReadStream(file)) { hash.update(part); bytes += part.length }
  return { sha256: hash.digest('hex'), bytes }
}

/** 带缓存与镜像的下载；缓存命中须摘要一致，offline 下缺失即报错。 */
export async function downloadVerified({ url, sha256, fileName, bytes, cacheDir, offline = false, mirror }) {
  if (!ARCHIVE_NAME_RE.test(fileName)) throw new Error(`下载文件名非法：${fileName}`)
  const file = join(cacheDir, fileName)
  if (existsSync(file)) {
    const cached = await digestFile(file)
    if (cached.sha256 === sha256 && (!bytes || cached.bytes === bytes)) return file
  }
  if (offline) throw new Error(`离线缓存缺少 ${fileName}`)
  const target = mirror ? `${mirror.replace(/\/$/, '')}/${encodeURIComponent(fileName)}` : url
  const response = await fetch(target, { redirect: 'follow', signal: AbortSignal.timeout(600_000) })
  if (!response.ok) throw new Error(`下载 ${fileName}: HTTP ${response.status}`)
  await mkdir(cacheDir, { recursive: true })
  let actual = 0; const hash = createHash('sha256')
  await pipeline(Readable.fromWeb(response.body), new Transform({ transform(part, _encoding, done) { hash.update(part); actual += part.length; done(null, part) } }), createWriteStream(`${file}.tmp`))
  if (hash.digest('hex') !== sha256) throw new Error(`SHA-256 不符：${fileName}`)
  if (bytes && actual !== bytes) throw new Error(`字节数不符：${fileName}（期望 ${bytes}，实际 ${actual}）`)
  await rename(`${file}.tmp`, file)
  return file
}

/** 确定性 ustar 归档：uid/gid 0、mtime 0、0644、按名称排序，便于复现与校验。 */
export async function writeUstar(outFile, entries) {
  const handle = await open(`${outFile}.tmp`, 'w')
  const writeBlock = async buffer => { await handle.write(buffer) }
  const padTo512 = async size => { const rest = size % 512; if (rest) await writeBlock(Buffer.alloc(512 - rest)) }
  try {
    for (const { name, file } of [...entries].sort((a, b) => byCodeUnit(a.name, b.name))) {
      if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`归档条目路径非法：${name}`)
      const header = ustarHeader(name, (await stat(file)).size)
      await writeBlock(header)
      let written = 0
      for await (const chunk of createReadStream(file)) { await handle.write(chunk); written += chunk.length }
      await padTo512(written)
    }
    await writeBlock(Buffer.alloc(1024))
  } finally {
    await handle.close()
  }
  await rename(`${outFile}.tmp`, outFile)
}

export function ustarHeader(name, size) {
  const header = Buffer.alloc(512)
  let prefix = ''
  let base = name
  if (Buffer.byteLength(name) > 100) {
    const index = name.lastIndexOf('/', 155)
    if (index < 0 || Buffer.byteLength(name) - index - 1 > 100) throw new Error(`归档条目名过长：${name}`)
    prefix = name.slice(0, index)
    base = name.slice(index + 1)
  }
  header.write(base, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  header.write('cogent\0', 265)
  header.write('cogent\0', 297)
  header.write('0000000\0', 329)
  header.write('0000000\0', 337)
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return header
}

/**
 * 下载/复用全部 sources[] 到 outDir/archives/，逐文件校验 SHA-256 与字节数，生成 index.json 与 SHA256SUMS；
 * 提供 releaseBaseUrl 时同时产出长期归档 cogent-<version>-<target>-shell-sources-<lockId12>.tar 及其 .sha256。
 */
export async function fetchComplianceSources({ repo, target, outDir, appVersion, lockId, releaseBaseUrl, cacheDir, offline = false, archive = true }) {
  const manifest = loadToolchainSourceManifest(repo, target)
  if (!SHA256_RE.test(String(lockId ?? ''))) throw new Error('fetch-sources 需要 64 位十六进制 lockId')
  const archivesDir = join(outDir, 'archives')
  const indexPath = join(outDir, 'index.json')
  await mkdir(archivesDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  const mirror = process.env.COGENT_RUNTIME_MIRROR
  const copied = new Map()
  for (const pkg of manifest.packages) {
    for (const source of pkg.sources) {
      if (copied.has(source.archive)) continue
      const cached = await downloadVerified({ ...source, fileName: source.archive, cacheDir, offline, mirror })
      await copyFile(cached, join(archivesDir, source.archive))
      copied.set(source.archive, source)
    }
  }
  const sources = [...copied.values()].sort((a, b) => byCodeUnit(a.archive, b.archive))
  const release = resolveComplianceRelease({ baseUrl: releaseBaseUrl, appVersion, target, lockId, isRelease: false })
  const index = {
    version: SOURCE_MANIFEST_VERSION,
    appVersion,
    lockId,
    target,
    lockVersion: manifest.lockVersion,
    release: { name: manifest.release, archive: release.archive, url: release.url, published: release.published, retentionYears: COMPLIANCE_RETENTION_YEARS },
    packages: manifest.packages
  }
  await writeFile(join(outDir, 'SHA256SUMS'), sources.map(item => `${item.sha256}  archives/${item.archive}`).join('\n') + '\n')
  await writeFile(join(outDir, 'index.json'), JSON.stringify(index, null, 2) + '\n')
  if (archive && release.published) {
    const tarEntries = [
      ...sources.map(item => ({ name: `archives/${item.archive}`, file: join(archivesDir, item.archive) })),
      { name: 'SHA256SUMS', file: join(outDir, 'SHA256SUMS') },
      { name: 'index.json', file: indexPath }
    ]
    await writeUstar(join(outDir, release.archive), tarEntries)
    const tar = await digestFile(join(outDir, release.archive)), tarSha = tar.sha256
    index.archive = { name: release.archive, sha256: tarSha, bytes: tar.bytes }
    await writeFile(join(outDir, `${release.archive}.sha256`), `${tarSha}  ${release.archive}\n`)
    await writeFile(indexPath, JSON.stringify(index, null, 2) + '\n')
  }
  return { outDir, packages: manifest.packages.length, sources: sources.length, bytes: sources.reduce((sum, item) => sum + item.bytes, 0), archive: index.archive ?? null, releaseUrl: release.url, published: release.published }
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** 强校验合规目录：索引与锁表一致、全部归档真实落盘且摘要/字节数吻合、SHA256SUMS 完整、NOTICE 地址真实可用。 */
export async function auditComplianceSources({ repo, target, complianceDir, expectedAppVersion, expectedLockId, noticeText, requirePublished = true }) {
  const problems = []
  const manifest = loadToolchainSourceManifest(repo, target)
  const indexPath = join(complianceDir, 'index.json')
  if (!existsSync(indexPath)) return { ok: false, problems: [`缺少合规索引：${indexPath}`], packages: 0, sources: 0, bytes: 0 }
  let index
  try {
    index = JSON.parse(await readFile(indexPath, 'utf8'))
  } catch (error) {
    return { ok: false, problems: [`合规索引解析失败：${error instanceof Error ? error.message : String(error)}`], packages: 0, sources: 0, bytes: 0 }
  }
  if (index.version !== SOURCE_MANIFEST_VERSION) problems.push(`合规索引版本不符：${index.version}`)
  if (index.target !== target) problems.push(`合规索引目标平台不符：${index.target}`)
  if (!sameJson(index.packages, manifest.packages)) problems.push('合规索引 packages 与维护者锁表不一致')
  if (expectedAppVersion !== undefined && index.appVersion !== expectedAppVersion) problems.push(`合规索引应用版本 ${index.appVersion} 与本次发布 ${expectedAppVersion} 不符`)
  if (expectedLockId !== undefined && index.lockId !== expectedLockId) problems.push(`合规索引 lockId 与本次发布不符`)
  if (index.release?.retentionYears !== COMPLIANCE_RETENTION_YEARS) problems.push(`合规索引保留年限应为 ${COMPLIANCE_RETENTION_YEARS} 年`)
  if (index.release?.name !== manifest.release) problems.push(`合规索引发行版本与锁表不符：${String(index.release?.name)}`)
  if (requirePublished && index.release?.published !== true) problems.push('合规索引标记为未发布；正式发版必须配置 complianceSourceBaseUrl 后重新 fetch-sources')
  if (!index.release?.archive || (index.release?.published === true && (!index.release.url || isPlaceholderUrl(index.release.url)))) problems.push('合规索引缺少真实可用的长期发布地址')
  if (index.release?.archive) {
    const expectedName = complianceArchiveName({ appVersion: index.appVersion, target, lockId: index.lockId })
    if (index.release.archive !== expectedName) problems.push(`合规归档名应为 ${expectedName}，实际 ${index.release.archive}`)
    if (index.release?.published === true && index.release.url && !index.release.url.endsWith(`/${index.release.archive}`)) problems.push('合规索引下载地址与归档名不匹配')
  }
  const sums = []
  const sumsPath = join(complianceDir, 'SHA256SUMS')
  if (!existsSync(sumsPath)) problems.push('缺少 SHA256SUMS')
  else sums.push(...(await readFile(sumsPath, 'utf8')).split(/\r?\n/).filter(Boolean))
  let sources = 0
  let bytes = 0
  const seen = new Set()
  for (const pkg of manifest.packages) {
    for (const source of pkg.sources) {
      if (seen.has(source.archive)) continue
      seen.add(source.archive)
      sources += 1
      const file = join(complianceDir, 'archives', source.archive)
      if (!existsSync(file)) { problems.push(`缺少对应源码：${pkg.name} ${pkg.version}/${source.archive}`); continue }
      const data = await digestFile(file)
      bytes += data.bytes
      if (data.sha256 !== source.sha256) problems.push(`源码归档 SHA-256 不符：${source.archive}`)
      if (data.bytes !== source.bytes) problems.push(`源码归档字节数不符：${source.archive}（期望 ${source.bytes}，实际 ${data.bytes}）`)
      if (!sums.includes(`${source.sha256}  archives/${source.archive}`)) problems.push(`SHA256SUMS 缺少条目：${source.archive}`)
    }
  }
  for (const line of sums) {
    const name = line.split('  ')[1]
    if (!name || !seen.has(name.replace(/^archives\//, ''))) problems.push(`SHA256SUMS 含非锁定归档：${line}`)
  }
  for (const entry of await readdir(complianceDir)) {
    if (!/^archives$|^index\.json$|^SHA256SUMS$|\.tar(?:\.sha256)?$/.test(entry)) problems.push(`合规目录含未声明文件：${entry}`)
  }
  if (index.archive) {
    const tarFile = join(complianceDir, index.archive.name)
    if (!existsSync(tarFile)) problems.push(`缺少长期归档：${index.archive.name}`)
    else {
      const data = await digestFile(tarFile)
      if (data.sha256 !== index.archive.sha256 || data.bytes !== index.archive.bytes) problems.push('长期归档 SHA-256 或字节数与索引不符')
      const sidecar = `${tarFile}.sha256`
      if (!existsSync(sidecar) || !(await readFile(sidecar, 'utf8')).startsWith(index.archive.sha256)) problems.push('长期归档缺少匹配的 .sha256')
    }
  }
  if (noticeText !== undefined) {
    problems.push(...unresolvedNoticeProblems(noticeText, {
      appVersion: index.appVersion,
      lockId: index.lockId,
      archiveName: index.release?.archive,
      releaseUrl: index.release?.published ? index.release.url : undefined
    }))
  }
  return { ok: problems.length === 0, problems, packages: manifest.packages.length, sources, bytes, index }
}
