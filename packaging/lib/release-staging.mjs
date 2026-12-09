/**
 * 打包发布层与 lockId 缓存解耦：仓库 resources/runtime/toolchain/<target> 只绑定 lockId（同 lockId 可被多个应用版本/项目组复用），
 * 当次应用版本、项目组与合规发布地址在隔离暂存目录渲染（COGENT-NOTICE.txt、release-sources.json 与刷新摘要的 runtime.json），
 * 仓库缓存零写入。同时收集分项体积账单 bundle-size-<target>.json，供防回潮预算与发布记录使用。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMPLIANCE_RETENTION_YEARS, digestBytes, renderNoticeTemplate, resolveComplianceRelease } from '../../scripts/toolchain/source-manifest.mjs'
import { auditOfficeSourceArtifacts, OFFICE_NOTICE_REL, OFFICE_RELEASE_REL, OFFICE_SOURCES_REL } from '../../scripts/toolchain/office-compliance.mjs'

export const RELEASE_SOURCES_VERSION = 1
export const TOOLCHAIN_NOTICE_REL = 'bash/COGENT-NOTICE.txt'
export const RELEASE_SOURCES_REL = 'bash/release-sources.json'
export const SOURCES_MANIFEST_REL = 'bash/sources-manifest.json'

/** 正式发版判定：GitHub Actions（含 workflow_dispatch 验证）或 v* tag；此时 NOTICE 必须带真实长期地址。 */
export function isReleaseBuild(env = process.env) {
  return env.CI === 'true' || env.GITHUB_REF_TYPE === 'tag'
}

/** 合规发布基址优先级：环境变量覆盖 > 项目配置 > GitHub 仓库推导（仅 CI 内可用）。 */
export function resolveComplianceBaseUrl(projectConfig, env = process.env) {
  if (env.COGENT_COMPLIANCE_RELEASE_BASE_URL) return env.COGENT_COMPLIANCE_RELEASE_BASE_URL
  if (projectConfig.complianceSourceBaseUrl) return projectConfig.complianceSourceBaseUrl
  if (env.GITHUB_REPOSITORY) return `https://github.com/${env.GITHUB_REPOSITORY}/releases/download`
  return undefined
}

function fileEntry(file) {
  const bytes = readFileSync(file)
  return { sha256: digestBytes(bytes), bytes: bytes.length }
}

/**
 * 在 ${stagingRoot}/${targetPlatformKey}/toolchain-overlay 生成当次发布的三个文件；返回覆盖目录与发布信息。
 * 仓库工具链必须已与 lockId 一致；bash/COGENT-NOTICE.txt 为 licenses/portable-git/NOTICE.txt 的模板原样拷贝（由 lockId 保证一致）。
 */
export function stageToolchainForPack({ repo, projectConfig, targetPlatformKey, runtimeDirKey, stagingRoot, lockId, env = process.env }) {
  const target = runtimeDirKey
  const sourceDir = join(repo, 'resources', 'runtime', 'toolchain', target)
  const manifestFile = join(sourceDir, 'runtime.json')
  if (!existsSync(manifestFile)) throw new Error(`仓库工具链未就绪：${manifestFile}`)
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  if (manifest.lockId !== lockId) throw new Error(`仓库工具链 lockId=${manifest.lockId} 与当前 ${lockId} 不一致，请先执行 npm run prepare:toolchain -- --replace`)
  const overlayDir = join(stagingRoot, targetPlatformKey, 'toolchain-overlay')
  rmSync(overlayDir, { recursive: true, force: true })
  if (!manifest.shell && !manifest.officeEngines) return { overlayDir: null, release: null, notice: null }
  if (manifest.officeEngines) {
    mkdirSync(join(overlayDir, 'engines'), { recursive: true })
    const release = resolveComplianceRelease({ baseUrl: resolveComplianceBaseUrl(projectConfig, env), appVersion: projectConfig.version, target, lockId, isRelease: isReleaseBuild(env) })
    const artifacts = isReleaseBuild(env) || env.COGENT_COMPLIANCE_SOURCES_DIR
      ? auditOfficeSourceArtifacts({ repo, target, directory: env.COGENT_COMPLIANCE_SOURCES_DIR, lockId, appVersion: projectConfig.version, release }) : undefined
    const template = readFileSync(join(sourceDir, OFFICE_NOTICE_REL), 'utf8')
    if (!existsSync(join(sourceDir, OFFICE_SOURCES_REL))) throw new Error('Office工具链缺少来源索引')
    const notice = renderNoticeTemplate(template, { APP_VERSION: projectConfig.version, PROJECT_NAME: projectConfig.name, LOCK_ID: lockId,
      ARCHIVE_NAME: release.archive, RELEASE_URL: release.url, CONTACT: `${projectConfig.author.name} (${projectConfig.author.email ?? projectConfig.homepage})`, RETENTION_YEARS: COMPLIANCE_RETENTION_YEARS })
    const releaseSources = { version: RELEASE_SOURCES_VERSION, appVersion: projectConfig.version, projectName: projectConfig.name, target, lockId,
      sourcesManifest: OFFICE_SOURCES_REL, release: { ...release, retentionYears: COMPLIANCE_RETENTION_YEARS }, ...(artifacts ? { artifact: artifacts } : {}) }
    writeFileSync(join(overlayDir, OFFICE_NOTICE_REL), notice); writeFileSync(join(overlayDir, OFFICE_RELEASE_REL), JSON.stringify(releaseSources, null, 2) + '\n')
    const files = { ...manifest.files, [OFFICE_NOTICE_REL]: fileEntry(join(overlayDir, OFFICE_NOTICE_REL)), [OFFICE_RELEASE_REL]: fileEntry(join(overlayDir, OFFICE_RELEASE_REL)) }
    const staged = { ...manifest, files, officeEngines: { ...manifest.officeEngines, compliance: releaseSources } }
    if (manifest.shell) {
      mkdirSync(join(overlayDir, 'bash'), { recursive: true })
      // 同一源码归档含Shell+Office；保持旧消费者路径与发布事实一致。
      const shellTemplate = readFileSync(join(sourceDir, TOOLCHAIN_NOTICE_REL), 'utf8')
      const shellNotice = renderNoticeTemplate(shellTemplate, { APP_VERSION: projectConfig.version, PROJECT_NAME: projectConfig.name, LOCK_ID: lockId,
        ARCHIVE_NAME: release.archive, RELEASE_URL: release.url, CONTACT: `${projectConfig.author.name} (${projectConfig.author.email ?? projectConfig.homepage})`, RETENTION_YEARS: COMPLIANCE_RETENTION_YEARS })
      writeFileSync(join(overlayDir, TOOLCHAIN_NOTICE_REL), shellNotice)
      writeFileSync(join(overlayDir, RELEASE_SOURCES_REL), JSON.stringify({ ...releaseSources, shellRelease: manifest.shell.release, sourcesManifest: SOURCES_MANIFEST_REL }, null, 2) + '\n')
      files[TOOLCHAIN_NOTICE_REL] = fileEntry(join(overlayDir, TOOLCHAIN_NOTICE_REL)); files[RELEASE_SOURCES_REL] = fileEntry(join(overlayDir, RELEASE_SOURCES_REL))
      staged.shell = { ...manifest.shell, compliance: { archive: release.archive, url: release.url, published: release.published } }
    }
    writeFileSync(join(overlayDir, 'runtime.json'), JSON.stringify(staged, null, 2) + '\n')
    return { overlayDir, release, notice }
  }
  mkdirSync(join(overlayDir, 'bash'), { recursive: true })
  const release = resolveComplianceRelease({
    baseUrl: resolveComplianceBaseUrl(projectConfig, env),
    appVersion: projectConfig.version,
    target,
    lockId,
    isRelease: isReleaseBuild(env)
  })
  const template = readFileSync(join(sourceDir, TOOLCHAIN_NOTICE_REL), 'utf8')
  const notice = renderNoticeTemplate(template, {
    APP_VERSION: projectConfig.version,
    PROJECT_NAME: projectConfig.name,
    LOCK_ID: lockId,
    ARCHIVE_NAME: release.archive,
    RELEASE_URL: release.url,
    CONTACT: `${projectConfig.author.name} (${projectConfig.author.email ?? projectConfig.homepage})`,
    RETENTION_YEARS: COMPLIANCE_RETENTION_YEARS
  })
  const sourcesManifestFile = join(sourceDir, SOURCES_MANIFEST_REL)
  if (!existsSync(sourcesManifestFile)) throw new Error(`仓库工具链缺少 ${SOURCES_MANIFEST_REL}`)
  const releaseSources = {
    version: RELEASE_SOURCES_VERSION,
    appVersion: projectConfig.version,
    projectName: projectConfig.name,
    target,
    lockId,
    shellRelease: manifest.shell.release,
    sourcesManifest: SOURCES_MANIFEST_REL,
    release: { ...release, retentionYears: COMPLIANCE_RETENTION_YEARS }
  }
  writeFileSync(join(overlayDir, TOOLCHAIN_NOTICE_REL), notice)
  writeFileSync(join(overlayDir, RELEASE_SOURCES_REL), JSON.stringify(releaseSources, null, 2) + '\n')
  const files = { ...manifest.files }
  files[TOOLCHAIN_NOTICE_REL] = fileEntry(join(overlayDir, TOOLCHAIN_NOTICE_REL))
  files[RELEASE_SOURCES_REL] = fileEntry(join(overlayDir, RELEASE_SOURCES_REL))
  const staged = { ...manifest, files, shell: { ...manifest.shell, compliance: { archive: release.archive, url: release.url, published: release.published } } }
  writeFileSync(join(overlayDir, 'runtime.json'), JSON.stringify(staged, null, 2) + '\n')
  return { overlayDir, release, notice }
}

function listFiles(dir) {
  const out = []
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out.push(full)
    }
  }
  if (existsSync(dir)) walk(dir)
  return out
}

export function directoryBytes(dir) {
  if (!existsSync(dir)) return 0
  return listFiles(dir).reduce((sum, file) => sum + statSync(file).size, 0)
}

/** 分项体积账单：out/、app.asar、unpacked node_modules（含 Top 10 包）、随包 Node、工具链各子目录、插件。 */
export function collectBundleSizeReport({ appOutDir, target, runtimeDirKey, projectKey, version, lockId }) {
  const resourcesDir = join(appOutDir, 'resources')
  const unpackedModules = join(resourcesDir, 'app.asar.unpacked', 'node_modules')
  const packages = existsSync(unpackedModules)
    ? readdirSync(unpackedModules, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => {
        const dir = join(unpackedModules, entry.name)
        const nested = entry.name.startsWith('@') || entry.name.startsWith('scoped:')
          ? readdirSync(dir, { withFileTypes: true }).filter(child => child.isDirectory()).map(child => ({ name: `${entry.name}/${child.name}`, bytes: directoryBytes(join(dir, child.name)) }))
          : [{ name: entry.name, bytes: directoryBytes(dir) }]
        return nested
      }).flat().sort((a, b) => b.bytes - a.bytes)
    : []
  const toolchainRoot = join(resourcesDir, 'runtime', 'toolchain', runtimeDirKey)
  const toolchainSections = existsSync(toolchainRoot)
    ? readdirSync(toolchainRoot, { withFileTypes: true }).map(entry => ({
        name: entry.name,
        bytes: entry.isDirectory() ? directoryBytes(join(toolchainRoot, entry.name)) : statSync(join(toolchainRoot, entry.name)).size
      })).sort((a, b) => b.bytes - a.bytes)
    : []
  const asarFile = join(resourcesDir, 'app.asar')
  return {
    version: 1,
    projectKey,
    appVersion: version,
    target,
    lockId,
    sections: {
      appAsar: existsSync(asarFile) ? statSync(asarFile).size : 0,
      unpackedOut: directoryBytes(join(resourcesDir, 'app.asar.unpacked', 'out')),
      unpackedNodeModules: directoryBytes(unpackedModules),
      unpackedNodeModulesTop: packages.slice(0, 10),
      bundledNode: directoryBytes(join(resourcesDir, 'runtime', runtimeDirKey)),
      toolchain: toolchainSections.reduce((sum, item) => sum + item.bytes, 0),
      toolchainSections,
      plugins: directoryBytes(join(resourcesDir, 'plugins'))
    }
  }
}

/** 打包结束后合并安装器字节数写入 dist/<project>/bundle-size-<target>.json；返回写入路径。 */
export function writeBundleSizeReport(outputDir, { report, artifacts }) {
  const [os, arch] = report.target.split('-')
  const selected = artifacts.filter(item => os === 'win'
    ? item.file.endsWith(`-win-${arch}.exe`) || item.file.endsWith(`-win-${arch}.zip`)
    : os === 'linux' && item.file.endsWith(`_${arch === 'x64' ? 'amd64' : arch}.deb`))
  const payload = {
    ...report,
    artifacts: selected.map(item => ({ file: item.file, bytes: item.bytes })),
    installerBytes: selected.reduce((sum, item) => sum + item.bytes, 0),
    totalUncompressed: Object.values(report.sections).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0)
  }
  mkdirSync(outputDir, { recursive: true })
  const file = join(outputDir, `bundle-size-${report.target}.json`)
  writeFileSync(file, JSON.stringify(payload, null, 2) + '\n')
  return file
}

/** WSL 无构建期 Node 时以 GNU du 计量；scope 目录只展开子包，避免同时统计 scope 与子包。 */
export function createWslSizeProbe(runtimeDirKey) {
  return [
    'size_report() {',
    '  local r="$1" d name',
    `  for d in app.asar app.asar.unpacked/out app.asar.unpacked/node_modules runtime/${runtimeDirKey} runtime/toolchain/${runtimeDirKey} plugins; do printf '%s\\t%s\\n' "$d" "$(du -sb "$r/$d" 2>/dev/null | cut -f1)"; done`,
    '  for d in "$r"/app.asar.unpacked/node_modules/*/ "$r"/app.asar.unpacked/node_modules/@*/*/; do',
    '    [ -d "$d" ] || continue',
    '    name=${d%/}; name=${name##*/}',
    '    case "$name" in @*) continue ;; esac',
    '    printf \'pkg:%s\\t%s\\n\' "${d%/}" "$(du -sb "$d" | cut -f1)"',
    '  done',
    `  for d in "$r"/runtime/toolchain/${runtimeDirKey}/*; do [ -e "$d" ] || continue; printf 'toolchain:%s\\t%s\\n' "\${d##*/}" "$(du -sb "$d" | cut -f1)"; done`,
    '}'
  ].join('\n')
}

/** 读取并删除当次 WSL 探针文件，与本机账单保持同形，包大小仅保留 Top 10。 */
export function parseWslSizeProbe(probeFile) {
  const sections = { appAsar: 0, unpackedOut: 0, unpackedNodeModules: 0, unpackedNodeModulesTop: [], bundledNode: 0, toolchain: 0, toolchainSections: [], plugins: 0 }
  const packages = []
  if (!existsSync(probeFile)) return sections
  const runtimeKey = /bundle-size-probe-(linux-[a-z0-9]+)\.tsv$/.exec(probeFile)?.[1] ?? ''
  const rows = readFileSync(probeFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => line.split('\t'))
  for (const [key, value] of rows) {
    const bytes = Number(value) || 0
    if (key === 'app.asar') sections.appAsar = bytes
    else if (key === 'app.asar.unpacked/out') sections.unpackedOut = bytes
    else if (key === 'app.asar.unpacked/node_modules') sections.unpackedNodeModules = bytes
    else if (key.startsWith('pkg:')) packages.push({ name: key.slice(4).replace(/^.*\/node_modules\//, '').replace(/\/$/, ''), bytes })
    else if (key === `runtime/${runtimeKey}`) sections.bundledNode = bytes
    else if (key.startsWith('toolchain:')) sections.toolchainSections.push({ name: key.slice(10), bytes })
    else if (key === 'plugins') sections.plugins = bytes
    else if (key.startsWith('runtime/toolchain/')) sections.toolchain = bytes
  }
  sections.toolchainSections.sort((a, b) => b.bytes - a.bytes)
  sections.unpackedNodeModulesTop = packages.sort((a, b) => b.bytes - a.bytes).slice(0, 10)
  rmSync(probeFile, { force: true })
  return sections
}
