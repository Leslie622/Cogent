/**
 * 托管工具链锁表 v3（scripts/toolchain.lock.json）单源模型、离线校验与依赖闭包解析。
 * Windows Shell 采用声明式 MSYS2/Git for Windows pacman 钉板（shell.targets.win-x64.packages[]）。
 * 被 toolchain.mjs、fetch-runtime.mjs、prepare-toolchain.mjs、identity.mjs 与 office-audit.mjs 共用。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDepend, satisfies } from './msys2.mjs'
import { normalizeOfficeSourceManifest } from './source-manifest.mjs'

export const TARGETS = ['win-x64', 'linux-x64', 'linux-arm64']
export const LOCK_VERSION = 3
export const SHELL_TARGET = 'win-x64'

export const TARGET_META = {
  'win-x64': { pythonTarget: 'x86_64-pc-windows-msvc', uvPlatform: 'x86_64-pc-windows-msvc' },
  'linux-x64': { pythonTarget: 'x86_64-unknown-linux-gnu', uvPlatform: 'x86_64-manylinux_2_28' },
  'linux-arm64': { pythonTarget: 'aarch64-unknown-linux-gnu', uvPlatform: 'aarch64-manylinux_2_28' }
}

const SHA256_RE = /^[a-f0-9]{64}$/
const FORBIDDEN_LICENSE_RE = /\b(?:A?GPL|EUPL|SSPL|CPAL)(?:[- ]?[0-9.]+)?\b/i

export const DEFAULT_IMPORT_NAMES = {
  'python-docx': 'docx',
  'python-pptx': 'pptx',
  pillow: 'PIL',
  'python-dateutil': 'dateutil',
  'pdfminer-six': 'pdfminer',
  'typing-extensions': 'typing_extensions',
  'et-xmlfile': 'et_xmlfile',
  'charset-normalizer': 'charset_normalizer',
  fonttools: 'fontTools',
  pyyaml: 'yaml',
  'beautifulsoup4': 'bs4',
  'scikit-learn': 'sklearn',
  xlsxwriter: 'xlsxwriter'
}

export function canonicalPythonName(name) {
  return String(name).trim().toLowerCase().replace(/[-_.]+/g, '-')
}

export function defaultImportName(name) {
  const canonical = canonicalPythonName(name)
  return DEFAULT_IMPORT_NAMES[canonical] ?? canonical.replaceAll('-', '_')
}

export function parsePackageSpec(raw) {
  const match = /^(python|node|shell):([A-Za-z0-9@._/-]+?)(?:@([A-Za-z0-9._+-]+))?$/.exec(String(raw ?? '').trim())
  if (!match) {
    throw new Error(`非法依赖标识 "${raw}"；格式应为 python:<name>[@ver]、node:<name>[@ver] 或 shell:<name>`)
  }
  const [, language, name, version] = match
  return { language, name, canonical: language === 'python' ? canonicalPythonName(name) : name, version }
}

export function readToolchainLock(repo) {
  const raw = JSON.parse(readFileSync(join(repo, 'scripts/toolchain.lock.json'), 'utf8'))
  if (raw?.version !== LOCK_VERSION) {
    throw new Error(`scripts/toolchain.lock.json 版本不受支持：期望 version=${LOCK_VERSION}，实际 ${String(raw?.version)}`)
  }
  return raw
}

/** Shell 钉板包（含 base/direct/传递依赖）。 */
export function shellPackages(lock) {
  return lock?.version === LOCK_VERSION ? (lock.shell?.targets?.[SHELL_TARGET]?.packages ?? []) : []
}

export function getBundledNodeVersion(repo) {
  return readToolchainLock(repo).node.version
}

/**
 * 在根 package-lock.json 的 packages 映射中，从指定根包出发按 Node 标准向上逐级解析可达的完整依赖闭包。
 * 纯锁文件计算，不依赖 node_modules 是否已安装；覆盖全部直接/间接依赖、嵌套路径与 integrity。
 */
export function collectPackageLockClosure(packageLock, rootPackages) {
  const packages = packageLock?.packages
  if (packages === null || typeof packages !== 'object') {
    throw new Error('package-lock.json 缺少 packages 映射')
  }

  const resolveLockKey = (depName, parentKey) => {
    let prefix = parentKey
    while (prefix) {
      const candidate = `${prefix}/node_modules/${depName}`
      if (Object.hasOwn(packages, candidate)) return candidate
      const idx = prefix.lastIndexOf('/node_modules/')
      if (idx < 0) break
      prefix = prefix.slice(0, idx)
    }
    const top = `node_modules/${depName}`
    return Object.hasOwn(packages, top) ? top : null
  }

  const visited = new Map()
  const visit = (depName, parentKey, optional) => {
    const key = resolveLockKey(depName, parentKey)
    if (key === null) {
      if (optional) return
      throw new Error(`package-lock.json 无法解析依赖 "${depName}"（父级：${parentKey || '<root>'}）`)
    }
    if (visited.has(key)) return
    const entry = packages[key] ?? {}
    visited.set(key, {
      path: key,
      name: entry.name ?? depName,
      version: String(entry.version ?? ''),
      resolved: entry.resolved ?? null,
      integrity: entry.integrity ?? null,
      license: entry.license ?? null,
      os: entry.os ?? null,
      cpu: entry.cpu ?? null,
      dependencies: entry.dependencies ? Object.fromEntries(Object.entries(entry.dependencies).sort(([a], [b]) => a.localeCompare(b))) : null,
      optionalDependencies: entry.optionalDependencies ? Object.fromEntries(Object.entries(entry.optionalDependencies).sort(([a], [b]) => a.localeCompare(b))) : null
    })
    for (const child of Object.keys(entry.dependencies ?? {}).sort()) {
      visit(child, key, false)
    }
    for (const child of Object.keys(entry.optionalDependencies ?? {}).sort()) {
      visit(child, key, true)
    }
  }

  for (const rootPkg of [...new Set(rootPackages)].sort()) {
    visit(rootPkg, '', false)
  }

  return [...visited.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * 解析 uv pip compile --format pylock.toml 输出（PEP 751 子集）。
 */
export function parsePylockToml(text) {
  const packages = []
  const blocks = text.split(/^\[\[packages\]\]\s*$/m).slice(1)
  for (const block of blocks) {
    const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(block)
    const versionMatch = /^version\s*=\s*"([^"]+)"/m.exec(block)
    const wheelsMatch = /^wheels\s*=\s*\[([\s\S]*?)\]\s*$/m.exec(block)
    if (!nameMatch || !versionMatch || !wheelsMatch) {
      throw new Error(`无法解析 pylock.toml 包块：\n${block.slice(0, 200)}`)
    }
    const wheelBody = wheelsMatch[1]
    const urlMatch = /url\s*=\s*"([^"]+)"/.exec(wheelBody)
    const shaMatch = /sha256\s*=\s*"([a-f0-9]{64})"/.exec(wheelBody)
    const sizeMatch = /size\s*=\s*(\d+)/.exec(wheelBody)
    if (!urlMatch || !shaMatch) {
      throw new Error(`包 ${nameMatch[1]}==${versionMatch[1]} 缺少二进制 wheel URL 或 SHA-256`)
    }
    const url = urlMatch[1]
    const filename = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '')
    packages.push({
      name: canonicalPythonName(nameMatch[1]),
      rawName: nameMatch[1],
      version: versionMatch[1],
      filename,
      url,
      sha256: shaMatch[1],
      size: sizeMatch ? Number(sizeMatch[1]) : 0
    })
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 解析 uv pip compile --annotate 输出，提取每个包的直接来源（# via ...）。
 */
export function parseUvAnnotations(text) {
  const requiredBy = new Map()
  let current = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line || line.startsWith('#')) continue
    const pkgMatch = /^([A-Za-z0-9._-]+)==([^\s#]+)(?:\s+#\s*via\s+(.+))?$/.exec(line)
    if (pkgMatch) {
      current = canonicalPythonName(pkgMatch[1])
      if (!requiredBy.has(current)) requiredBy.set(current, new Set())
      if (pkgMatch[3]) {
        for (const item of pkgMatch[3].split(',').map(s => s.trim()).filter(Boolean)) {
          if (!item.startsWith('-')) requiredBy.get(current).add(canonicalPythonName(item))
        }
      }
      continue
    }
    const viaMatch = /^\s+#\s*(?:via\s+)?(.+)$/.exec(line)
    if (current && viaMatch) {
      const value = viaMatch[1].trim()
      if (value && !value.startsWith('-')) {
        for (const item of value.split(',').map(s => s.trim()).filter(Boolean)) {
          if (!item.startsWith('-')) requiredBy.get(current).add(canonicalPythonName(item))
        }
      }
    }
  }
  const result = {}
  for (const [pkg, deps] of requiredBy.entries()) {
    result[pkg] = [...deps].sort()
  }
  return result
}

export function isForbiddenLicense(licenseText) {
  if (!licenseText) return false
  return FORBIDDEN_LICENSE_RE.test(String(licenseText))
}

/**
 * 离线校验 toolchain.lock.json v2 结构、三平台一致性、许可与 package-lock.json 对齐。
 */
export function validateToolchainLock(lock, packageLock) {
  const errors = []
  const warnings = []

  if (lock?.version !== LOCK_VERSION) {
    errors.push(`锁表 version 必须为 ${LOCK_VERSION}，当前为 ${String(lock?.version)}`)
    return { ok: false, errors, warnings }
  }

  if (!/^\d+\.\d+\.\d+$/.test(String(lock.node?.version ?? ''))) {
    errors.push(`node.version 非法：${String(lock.node?.version)}`)
  }
  errors.push(...validateShellLockV3(lock.shell))
  for (const name of ['typst', 'libreoffice']) {
    const engine = lock.officeEngines?.[name]
    if (!engine?.version) { errors.push(`officeEngines 缺少 ${name}`); continue }
    for (const target of TARGETS) {
      const spec = engine.targets?.[target]
      if (name === 'libreoffice' && spec?.omitted === true) {
        if (typeof spec.omittedReason !== 'string' || !spec.omittedReason.trim()) {
          errors.push(`officeEngines ${name}/${target} 省略必须说明原因`)
        }
        continue
      }
      const safe = path => typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.includes(':') && !path.split('/').some(part => part === '..' || part === '')
      if (!spec || !/^https:\/\//.test(String(spec.url ?? '')) || !SHA256_RE.test(String(spec.sha256 ?? '')) || !Number.isSafeInteger(spec.bytes) || spec.bytes < 1 || !safe(spec.archive) || spec.archive.includes('/')) errors.push(`officeEngines ${name}/${target} 下载身份非法`)
      if (name === 'typst' && (!safe(spec?.executable) || !['zip', 'tar.xz'].includes(spec?.format))) errors.push(`officeEngines ${name}/${target} 解包入口非法`)
    }
  }
  for (const target of TARGETS) {
    try { normalizeOfficeSourceManifest(lock, target) }
    catch (error) { errors.push(`officeEngines ${target}：${error instanceof Error ? error.message : String(error)}`) }
  }
  const nodePkgs = Array.isArray(lock.node?.packages) ? lock.node.packages : []
  if (nodePkgs.length === 0) {
    errors.push('node.packages 不能为空')
  } else {
    const names = nodePkgs.map(p => p.name)
    if (new Set(names).size !== names.length) errors.push('node.packages 存在重复包名')
    try {
      const closure = collectPackageLockClosure(packageLock, names)
      if (closure.length === 0) errors.push('node.packages 在 package-lock.json 中解析结果为空')
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  const nativePkgs = lock.native?.packages ?? {}
  for (const [pkg, expectedVer] of Object.entries(nativePkgs)) {
    const locked = packageLock?.packages?.[`node_modules/${pkg}`]?.version
    if (locked !== expectedVer) {
      errors.push(`native.packages["${pkg}"] 版本 ${expectedVer} 与 package-lock.json (${String(locked)}) 不一致`)
    }
  }

  const py = lock.python
  if (!py || typeof py !== 'object') {
    errors.push('缺少 python 段')
    return { ok: false, errors, warnings }
  }
  if (!/^\d+\.\d+\.\d+$/.test(String(py.version ?? ''))) errors.push(`python.version 非法：${String(py.version)}`)
  if (!/^\d{8}$/.test(String(py.release ?? ''))) errors.push(`python.release 非法：${String(py.release)}`)

  const directList = Array.isArray(py.direct) ? py.direct : []
  const directSet = new Set()
  for (const item of directList) {
    const canon = canonicalPythonName(item.name)
    if (directSet.has(canon)) errors.push(`python.direct 存在重复包：${item.name}`)
    directSet.add(canon)
  }

  const pkgMap = py.packages ?? {}
  const pkgNames = Object.keys(pkgMap).sort()
  if (pkgNames.length === 0) errors.push('python.packages 不能为空')

  for (const canon of directSet) {
    if (!Object.hasOwn(pkgMap, canon)) errors.push(`直接依赖 ${canon} 未出现在 python.packages 中`)
    else if (pkgMap[canon].direct !== true) errors.push(`直接依赖 ${canon} 的 direct 标志应为 true`)
  }

  for (const [canon, meta] of Object.entries(pkgMap)) {
    if (canonicalPythonName(canon) !== canon) errors.push(`python.packages 键名未归一化：${canon}`)
    if (!meta?.version) errors.push(`python.packages["${canon}"] 缺少 version`)
    if (!meta?.importName) errors.push(`python.packages["${canon}"] 缺少 importName`)
    if (!meta?.license) warnings.push(`python.packages["${canon}"] 未声明 license`)
    if (isForbiddenLicense(meta?.license)) errors.push(`python.packages["${canon}"] 包含受限许可：${meta.license}`)
    if (!directSet.has(canon) && (!Array.isArray(meta?.requiredBy) || meta.requiredBy.length === 0)) {
      errors.push(`传递依赖 ${canon} 缺少 requiredBy 来源记录（可能为孤儿包）`)
    }
    for (const parent of meta?.requiredBy ?? []) {
      if (!Object.hasOwn(pkgMap, parent)) errors.push(`传递依赖 ${canon} 引用了不存在的父包 ${parent}`)
    }
  }

  for (const target of TARGETS) {
    const spec = py.targets?.[target]
    if (!spec) {
      errors.push(`python.targets 缺少平台 ${target}`)
      continue
    }
    if (!SHA256_RE.test(String(spec.pythonSha256 ?? ''))) {
      errors.push(`python.targets["${target}"].pythonSha256 非法`)
    }
    const wheels = Array.isArray(spec.wheels) ? spec.wheels : []
    const wheelNames = new Map()
    for (const wheel of wheels) {
      const canon = canonicalPythonName(wheel.name)
      if (wheelNames.has(canon)) errors.push(`平台 ${target} 存在重复 wheel：${canon}`)
      wheelNames.set(canon, wheel)
      if (!SHA256_RE.test(String(wheel.sha256 ?? ''))) errors.push(`平台 ${target} 的 ${canon} 缺少合法 sha256`)
      if (!String(wheel.url ?? '').startsWith('https://')) errors.push(`平台 ${target} 的 ${canon} 缺少 HTTPS url`)
      if (!String(wheel.filename ?? '').endsWith('.whl')) errors.push(`平台 ${target} 的 ${canon} 必须是二进制 .whl`)
      if (!Object.hasOwn(pkgMap, canon)) {
        errors.push(`平台 ${target} 包含未登记在 python.packages 的多余 wheel：${canon}`)
      } else if (pkgMap[canon].version !== wheel.version) {
        errors.push(`平台 ${target} 的 ${canon} 版本 ${wheel.version} 与 python.packages (${pkgMap[canon].version}) 不一致`)
      }
    }
    for (const canon of pkgNames) {
      if (!wheelNames.has(canon)) errors.push(`平台 ${target} 缺少已锁定包 ${canon} 的二进制 wheel`)
    }
  }

  const fonts = Array.isArray(lock.fonts) ? lock.fonts : []
  if (fonts.length === 0) {
    errors.push('fonts 随包字体清单不能为空')
  } else {
    let ttfCount = 0
    for (const item of fonts) {
      if (!String(item.url ?? '').startsWith('https://')) errors.push(`字体资产缺少 HTTPS url：${item.file ?? item.archive}`)
      if (!SHA256_RE.test(String(item.sha256 ?? ''))) errors.push(`字体资产缺少合法 sha256：${item.file ?? item.archive}`)
      if (!Number.isInteger(item.bytes) || item.bytes <= 0) errors.push(`字体资产 bytes 非法：${item.file ?? item.archive}`)
      if (!item.license || isForbiddenLicense(item.license)) errors.push(`字体资产许可非法：${item.file ?? item.archive}`)
      if (item.kind === 'file') {
        if (!String(item.file ?? '').toLowerCase().endsWith('.ttf')) errors.push(`随包字体必须为 .ttf 格式：${item.file}`)
        ttfCount++
      } else if (item.kind === 'tar.gz') {
        if (!Array.isArray(item.extract) || item.extract.length === 0) errors.push(`字体归档缺少 extract 列表：${item.archive}`)
        for (const ex of item.extract ?? []) {
          if (String(ex.to ?? '').toLowerCase().endsWith('.ttf')) ttfCount++
        }
      }
    }
    if (ttfCount === 0) errors.push('fonts 清单必须包含至少一个 .ttf 字体文件')
  }

  return { ok: errors.length === 0, errors, warnings }
}

const ARCHIVE_NAME_RE = /^[A-Za-z0-9._+~-]+$/

/** v3 shell 段：仓库 DB 钉板、base/direct 声明、禁止包/豁免边、postExtract 与每个包的 URL/SHA-256/字节数/许可文件/源码闭包。 */
export function validateShellLockV3(shell) {
  const errors = []
  if (shell?.provider !== 'msys2-pacman') { errors.push('shell.provider 必须为 msys2-pacman'); return errors }
  if (!Number.isFinite(Date.parse(shell.caTrustDate))) errors.push('shell.caTrustDate 必须登记证书信任快照日期')
  const repos = shell.repos ?? {}
  if (!Array.isArray(shell.repoOrder) || shell.repoOrder.length === 0) errors.push('shell.repoOrder 不能为空')
  for (const key of shell.repoOrder ?? []) {
    const repo = repos[key]
    if (!repo || !/^https:\/\//.test(String(repo.dbUrl ?? '')) || !SHA256_RE.test(String(repo.dbSha256 ?? '')) || !/^https:\/\//.test(String(repo.pkgBaseUrl ?? ''))) {
      errors.push(`shell.repos["${key}"] 缺少 dbUrl/dbSha256/pkgBaseUrl`)
    }
  }
  const packages = shell.targets?.[SHELL_TARGET]?.packages
  if (!Array.isArray(packages) || packages.length === 0) { errors.push(`shell.targets["${SHELL_TARGET}"].packages 不能为空`); return errors }
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]))
  if (byName.size !== packages.length) errors.push('shell 包重复')
  const providers = name => packages.filter(pkg => pkg.name === name || (pkg.provides ?? []).some(spec => parseDepend(spec).name === name))
  for (const pkg of packages) {
    const repo = repos[pkg.repo]
    if (!repo) errors.push(`shell 包 ${pkg.name} 的仓库 ${pkg.repo} 未登记`)
    else if (!String(pkg.url ?? '').startsWith(repo.pkgBaseUrl)) errors.push(`shell 包 ${pkg.name} 的 url 不在 ${pkg.repo} 基址下`)
    if (!ARCHIVE_NAME_RE.test(String(pkg.filename ?? '')) || !/\.pkg\.tar\.(?:zst|xz)$/.test(String(pkg.filename ?? ''))) errors.push(`shell 包 ${pkg.name} 的 filename 非法`)
    if (!SHA256_RE.test(String(pkg.sha256 ?? '')) || !Number.isInteger(pkg.bytes) || pkg.bytes <= 0) errors.push(`shell 包 ${pkg.name} 缺少合法 sha256/bytes`)
    if (!Array.isArray(pkg.licenses) || pkg.licenses.length === 0) errors.push(`shell 包 ${pkg.name} 未声明 license`)
    if (!Array.isArray(pkg.licenseFiles)) errors.push(`shell 包 ${pkg.name} 未登记许可文件清单`)
    for (const path of pkg.licenseFiles ?? []) {
      if (typeof path !== 'string' || path.startsWith('/') || path.includes('\\') || path.includes(':') || path.split('/').some(part => part === '..' || part === '')) errors.push(`shell 包 ${pkg.name} 的许可路径非法：${path}`)
    }
    for (const asset of pkg.licenseAssets ?? []) {
      if (!/^licenses\/msys2\/[a-f0-9]{64}\.txt$/.test(String(asset.file ?? '')) || !SHA256_RE.test(String(asset.sha256 ?? '')) || !pkg.licenseFiles?.includes(asset.path)) errors.push(`shell 包 ${pkg.name} 的补充许可资产非法`)
    }
    if (pkg.licenseFiles?.length === 0 && !pkg.licenseNote) errors.push(`shell 包 ${pkg.name} 未发现许可文件且未说明上游许可位置`)
    if (!Array.isArray(pkg.sources) || pkg.sources.length === 0) errors.push(`shell 包 ${pkg.name} 缺少对应源码登记`)
    for (const source of pkg.sources ?? []) {
      if (!ARCHIVE_NAME_RE.test(String(source.archive ?? '')) || !SHA256_RE.test(String(source.sha256 ?? '')) || !/^https:\/\//.test(String(source.url ?? '')) || !Number.isInteger(source.bytes) || source.bytes <= 0) {
        errors.push(`shell 包 ${pkg.name} 的源码 ${source.archive} 缺少合法归档名/URL/SHA-256/字节数`)
      }
      if (!['upstream', 'recipe', 'patch'].includes(source.role)) errors.push(`shell 包 ${pkg.name} 的源码 ${source.archive} 角色非法`)
    }
    for (const spec of pkg.depends ?? []) {
      const dep = typeof spec === 'string' ? parseDepend(spec) : spec
      if ((shell.ignoreDependencies ?? []).some(rule => rule.dependency === dep.name && rule.package === pkg.name && rule.reason)) continue
      if (!providers(dep.name).some(provider => satisfies(provider, dep))) errors.push(`shell 包 ${pkg.name} 依赖的 ${dep.name}${dep.op ?? ''}${dep.version ?? ''} 不在钉板闭包中或版本不符`)
    }
  }
  for (const item of [...(shell.base ?? []), ...(shell.direct ?? [])]) {
    if (!byName.has(item.name)) errors.push(`shell 声明的 ${item.name} 不在钉板闭包中`)
    else if (item.repo && byName.get(item.name).repo !== item.repo) errors.push(`shell 声明的 ${item.name} 仓库不符`)
    else if (item.spec && !satisfies(byName.get(item.name), parseDepend(item.name + item.spec))) errors.push(`shell 声明的 ${item.name}${item.spec} 版本不符`)
  }
  for (const pkg of packages) {
    if ((shell.forbiddenPackages ?? []).includes(pkg.name)) errors.push(`shell 钉板闭包含禁止包 ${pkg.name}`)
  }
  for (const step of shell.postExtract ?? []) {
    if (!['msys2-fstab', 'ucrt64-ca-bundle', 'ucrt64-default-gitconfig'].includes(step)) errors.push(`未知的 postExtract 步骤 ${step}`)
  }
  return errors
}

/**
 * 将 v1 格式 toolchain.lock.json 无损转换为 v2 结构骨架（便于 migrate 命令与单测）。
 */
export function migrateV1ToV2(v1, { nodeVersion = '22.23.5', nodePackages = ['docx', 'pptxgenjs', 'exceljs', 'pdf-lib'], nativePackages = { '@napi-rs/canvas': '1.2.1' }, fonts = [] } = {}) {
  if (v1?.version === 2) return v1
  if (v1?.version !== 1) throw new Error(`仅支持从 v1 迁移，当前 version=${String(v1?.version)}`)
  const pkgMap = {}
  const direct = []
  for (const [name, version] of Object.entries(v1.pythonPackages ?? {})) {
    const canon = canonicalPythonName(name)
    pkgMap[canon] = {
      name,
      version: String(version),
      importName: defaultImportName(canon),
      license: 'See dist-info',
      direct: true,
      requiredBy: []
    }
    direct.push({ name, layer: 'office-core', purpose: 'migrated from v1', importName: defaultImportName(canon) })
  }
  const commonWheels = (v1.wheels ?? []).map(w => {
    const filename = decodeURIComponent(new URL(w.url).pathname.split('/').at(-1) ?? '')
    const [rawName, version] = filename.split('-')
    return { name: canonicalPythonName(rawName), version, filename, url: w.url, sha256: w.sha256, size: 0 }
  })
  const targets = {}
  for (const target of TARGETS) {
    const old = v1.targets?.[target]
    if (!old) continue
    const targetWheels = (old.wheels ?? []).map(w => {
      const filename = decodeURIComponent(new URL(w.url).pathname.split('/').at(-1) ?? '')
      const [rawName, version] = filename.split('-')
      return { name: canonicalPythonName(rawName), version, filename, url: w.url, sha256: w.sha256, size: 0 }
    })
    targets[target] = {
      pythonTarget: old.pythonTarget,
      uvPlatform: TARGET_META[target].uvPlatform,
      pythonSha256: old.pythonSha256,
      wheels: [...targetWheels, ...commonWheels].sort((a, b) => a.name.localeCompare(b.name))
    }
  }
  return {
    version: 2,
    node: {
      version: nodeVersion,
      packages: nodePackages.map(name => ({ name, layer: 'office-core', purpose: 'Node 办公工具箱' }))
    },
    native: { packages: nativePackages },
    python: {
      version: v1.pythonVersion,
      release: v1.pythonRelease,
      direct,
      packages: pkgMap,
      targets
    },
    fonts
  }
}
