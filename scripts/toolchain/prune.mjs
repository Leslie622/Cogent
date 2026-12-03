/**
 * 三平台 Python 无头裁剪与独立 RECORD 完整性校验。
 * 裁剪规则集中在声明式 PYTHON_PRUNE_RULES：装配期 applyPythonPruneRules 执行删除并同步重写受影响 wheel 的 .dist-info/RECORD；
 * 发行期 verifyPythonRecords 不依赖 pip check，逐条核对每份 RECORD 的存在性、SHA-256 与字节数，拒绝悬空记录、孤儿文件与裁剪目录残留。
 * 规则表与实现本身经 identity.mjs 纳入 lockId，任何裁剪变化都使旧工具链缓存失效。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

export const PRUNE_TARGETS = ['win-x64', 'linux-x64', 'linux-arm64']

/**
 * 路径模板相对 python 根目录；占位符 {py}=Python 主次版本（如 3.12），{site}=site-packages 相对路径。
 * 仅末段允许 `*`（受控文件名通配，不支持 `**`）。pruneDirsNamed 在 paths 列出的目录下递归删除同名子目录（不含根本身）；
 * prunePaths 为整体删除的字面目录；syncRecord=true 的规则删除后同步重写 RECORD，发行期也按同一规则表复核残留。
 */
export const PYTHON_PRUNE_RULES = [
  {
    id: 'python-tcltk',
    targets: PRUNE_TARGETS,
    purpose: '无头 Agent 禁用 Tk GUI，Matplotlib 固定 Agg 后端',
    paths: {
      'win-x64': ['tcl', 'DLLs/tcl86t.dll', 'DLLs/tk86t.dll', 'DLLs/_tkinter.pyd', 'Lib/tkinter'],
      linux: ['lib/tcl*', 'lib/tk*', 'lib/libtcl*', 'lib/libtk*', 'lib/python{py}/tkinter', 'lib/python{py}/lib-dynload/_tkinter*.so']
    }
  },
  {
    id: 'python-idle-docs',
    targets: PRUNE_TARGETS,
    purpose: '交互教学与离线帮助零运行引用；idlelib 删除后 idle3 启动器随之失效，一并移除',
    paths: {
      'win-x64': ['Lib/idlelib', 'Lib/pydoc_data', 'Lib/turtledemo'],
      linux: ['lib/python{py}/idlelib', 'lib/python{py}/pydoc_data', 'lib/python{py}/turtledemo', 'bin/idle3*']
    }
  },
  {
    id: 'python-ensurepip',
    targets: PRUNE_TARGETS,
    purpose: 'site-packages 已锁定 pip，overlay 以 venv --without-pip 创建',
    paths: { 'win-x64': ['Lib/ensurepip'], linux: ['lib/python{py}/ensurepip'] }
  },
  {
    id: 'python-c-headers-tests',
    targets: PRUNE_TARGETS,
    purpose: '无 C 编译器，长尾扩展不走源码编译；_test*/_ctypes_test 为解释器自测模块',
    paths: {
      'win-x64': ['include', 'libs', 'DLLs/_test*.pyd', 'DLLs/_ctypes_test.pyd'],
      linux: ['include', 'lib/python{py}/lib-dynload/_test*.so']
    }
  },
  {
    id: 'wheel-tests-and-samples',
    targets: PRUNE_TARGETS,
    purpose: '科学计算包自带测试与示例数据，删除后同步重写对应 .dist-info/RECORD',
    paths: { all: ['{site}/numpy', '{site}/pandas', '{site}/matplotlib'] },
    pruneDirsNamed: ['tests'],
    prunePaths: ['{site}/matplotlib/mpl-data/sample_data'],
    syncRecord: true
  },
  {
    id: 'wheel-pycache',
    targets: PRUNE_TARGETS,
    purpose: '随包 wheel 不含字节码；python-build-standalone 自带 pip 的 .pyc 一并剥离，保持 site-packages 与 RECORD 逐文件一致',
    paths: { all: ['{site}'] },
    pruneDirsNamed: ['__pycache__'],
    syncRecord: true
  }
]

/** python-build-standalone 在 site-packages 根放置的占位说明，不属于任何 dist-info。 */
export const RECORD_ALLOW_ORPHANS = ['README.txt']

export function isWindowsTarget(target) {
  return String(target).startsWith('win')
}

function rulePathsForTarget(rule, target) {
  const key = rule.paths[target] ? target : isWindowsTarget(target) ? 'win-x64' : 'linux'
  return rule.paths[key] ?? rule.paths.all ?? []
}

/** 将规则路径模板展开为相对 python 根目录的 posix 路径列表（通配不展开）。 */
export function expandRulePaths(rule, target, { pythonVersion, siteRel }) {
  const py = pythonVersion.split('.').slice(0, 2).join('.')
  return rulePathsForTarget(rule, target).map(template => template.replaceAll('{py}', py).replaceAll('{site}', siteRel))
}

function expandTemplate(template, { pythonVersion, siteRel }) {
  const py = pythonVersion.split('.').slice(0, 2).join('.')
  return template.replaceAll('{py}', py).replaceAll('{site}', siteRel)
}

function listFiles(abs) {
  const out = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out.push({ file: full, bytes: statSync(full).size })
    }
  }
  walk(abs)
  return out
}

/** 受控通配：仅末段允许 `*`，在父目录内按字面匹配，不递归；无论是否存在，路径都必须位于 root 内。 */
function resolvePattern(root, relPattern) {
  if (!relPattern.includes('*')) {
    const abs = assertInside(root, resolve(root, relPattern))
    return existsSync(abs) ? [abs] : []
  }
  const parts = relPattern.split('/')
  if (parts.slice(0, -1).some(part => part.includes('*'))) throw new Error(`裁剪规则只允许末段通配：${relPattern}`)
  const namePattern = parts.pop()
  const dir = assertInside(root, resolve(root, ...parts))
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  const regex = new RegExp(`^${namePattern.split('*').map(segment => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return readdirSync(dir).filter(name => regex.test(name)).map(name => join(dir, name))
}

function assertInside(root, abs) {
  const resolved = resolve(abs)
  if (resolved === root || !resolved.startsWith(root + sep)) throw new Error(`裁剪路径越出 pythonRoot：${abs}`)
  return resolved
}

function dirsNamedUnder(root, names) {
  const dirs = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (names.includes(entry.name)) dirs.push(full)
      else walk(full)
    }
  }
  walk(root)
  return dirs
}

/**
 * 按规则表裁剪 pythonRoot；sitePackages 必须位于 pythonRoot 内。返回被删文件（相对 python 根的 posix 路径）、字节数与逐规则明细。
 * 同步 RECORD 时以“解析后的绝对路径命中被删文件”为准，不依赖包元数据推断归属。
 */
export function applyPythonPruneRules({ pythonRoot, sitePackages, target, pythonVersion }) {
  if (!PRUNE_TARGETS.includes(target)) throw new Error(`不支持的裁剪平台：${target}`)
  const root = resolve(pythonRoot)
  const site = resolve(sitePackages)
  if (!site.startsWith(root + sep)) throw new Error('sitePackages 必须位于 pythonRoot 内')
  const siteRel = relative(root, site).split(sep).join('/')
  const removedFiles = new Map()
  const ruleBreakdown = []
  let syncRecord = false

  const removeAbs = (abs, breakdown) => {
    const checked = assertInside(root, abs)
    if (!existsSync(checked)) return
    const stat = statSync(checked)
    const files = stat.isDirectory() ? listFiles(checked) : [{ file: checked, bytes: stat.size }]
    for (const item of files) {
      removedFiles.set(item.file, item.bytes)
      breakdown.files += 1
      breakdown.bytes += item.bytes
    }
    rmSync(checked, { recursive: true, force: true })
  }

  for (const rule of PYTHON_PRUNE_RULES) {
    if (!rule.targets.includes(target)) continue
    const breakdown = { id: rule.id, files: 0, bytes: 0 }
    for (const rel of expandRulePaths(rule, target, { pythonVersion, siteRel })) {
      for (const abs of resolvePattern(root, rel)) {
        if (rule.pruneDirsNamed && statSync(abs).isDirectory()) {
          for (const dir of dirsNamedUnder(abs, rule.pruneDirsNamed)) removeAbs(dir, breakdown)
          continue
        }
        removeAbs(abs, breakdown)
      }
    }
    for (const template of rule.prunePaths ?? []) {
      for (const abs of resolvePattern(root, expandTemplate(template, { pythonVersion, siteRel }))) removeAbs(abs, breakdown)
    }
    if (rule.syncRecord && breakdown.files > 0) syncRecord = true
    ruleBreakdown.push(breakdown)
  }

  if (syncRecord) pruneRecordEntries(site, { pythonRoot: root, target, removedFiles })

  return {
    removedFiles: [...removedFiles.keys()].map(abs => relative(root, abs).split(sep).join('/')),
    removedBytes: [...removedFiles.values()].reduce((sum, bytes) => sum + bytes, 0),
    ruleBreakdown
  }
}

/** RFC 4180 子集：解析整份 RECORD 文本为记录数组，每条保留字段；引号内的逗号、双引号与换行按规范还原。 */
export function parseRecordCsv(text) {
  const rows = []
  let fields = []
  let field = ''
  let quoted = false
  const endField = () => { fields.push(field); field = '' }
  const endRecord = () => {
    endField()
    rows.push(fields)
    fields = []
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"') { quoted = true; continue }
    if (ch === ',') { endField(); continue }
    if (ch === '\r' && text[i + 1] === '\n') { i++; endRecord(); continue }
    if (ch === '\n') { endRecord(); continue }
    field += ch
  }
  if (field.length > 0 || fields.length > 0) endRecord()
  return rows.filter(rowFields => rowFields.length > 1 || rowFields[0] !== '')
}

function csvField(value) {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

export function serializeRecordRows(rows) {
  return rows.map(fields => fields.map(csvField).join(',')).join('\n') + '\n'
}

/** PEP 427：wheel 内 `.data/<scheme>/` 条目与 `..` 相对条目映射为安装后的绝对路径；headers 不安装返回 null。 */
export function recordEntryAbsolute(path, { sitePackages, pythonRoot, target }) {
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\\') || path.split('/').includes('')) {
    throw new Error(`RECORD 路径非法：${path}`)
  }
  const data = /^([^.\/]+)-[^/]+\.data\/(purelib|platlib|data|scripts|headers)\/(.+)$/.exec(path)
  if (data) {
    const [, , scheme, rest] = data
    if (scheme === 'purelib' || scheme === 'platlib') return resolve(sitePackages, rest)
    if (scheme === 'data') return resolve(pythonRoot, rest)
    if (scheme === 'scripts') return resolve(pythonRoot, isWindowsTarget(target) ? 'Scripts' : 'bin', rest)
    return null
  }
  return resolve(sitePackages, path)
}

function readRecordRows(file) {
  return parseRecordCsv(readFileSync(file, 'utf8'))
}

/** 删除 RECORD 中指向已删文件的条目；保留行按原文重写，不触碰无关条目的引号与格式。 */
function pruneRecordEntries(site, { pythonRoot, target, removedFiles }) {
  for (const distInfo of listDistInfos(site)) {
    const recordFile = join(site, distInfo, 'RECORD')
    if (!existsSync(recordFile)) continue
    const rows = readRecordRows(recordFile)
    const kept = rows.filter(fields => {
      const abs = recordEntryAbsolute(fields[0], { sitePackages: site, pythonRoot, target })
      return abs === null || !removedFiles.has(abs)
    })
    if (kept.length !== rows.length) writeFileSync(recordFile, serializeRecordRows(kept), 'utf8')
  }
}

export function sha256RecordHash(bytes) {
  return createHash('sha256').update(bytes).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function listDistInfos(site) {
  return readdirSync(site, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.dist-info'))
    .map(entry => entry.name)
    .sort()
}

/** 列出 site-packages 下某相对目录内全部普通文件（相对 site-packages 的 posix 路径）。 */
function listSiteFiles(site, relRoot) {
  const absRoot = resolve(site, relRoot)
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) return []
  return listFiles(absRoot).map(item => ({ path: relative(site, item.file).split(sep).join('/'), bytes: item.bytes, file: item.file }))
}

/**
 * python-build-standalone 自带的 dist-info（当前为 pip）由上游安装器生成 RECORD，实测与落盘不一致：
 * Windows 缺少 Scripts/pip*.exe 启动器、distlib 启动器哈希不同。装配期按实际落盘重建这些 RECORD，
 * 保留上游 RECORD 引用的全部位置（含 `..` 外部脚本），缺失者剔除；完整性根为已校验 SHA-256 的 python 归档。
 */
export function rebuildBundledDistRecords(sitePackages, { pythonRoot, target, only } = {}) {
  const site = resolve(sitePackages)
  const rebuilt = []
  for (const distInfo of listDistInfos(site)) {
    if (only && !only.includes(distInfo)) continue
    const recordFile = join(site, distInfo, 'RECORD')
    if (!existsSync(recordFile)) continue
    const files = new Map()
    const topLevel = new Set([distInfo])
    const external = []
    for (const fields of readRecordRows(recordFile)) {
      if (fields[0] === `${distInfo}/RECORD`) continue
      const abs = recordEntryAbsolute(fields[0], { sitePackages: site, pythonRoot, target })
      if (abs === null) continue
      if (!abs.startsWith(site + sep)) external.push(abs)
      else if (existsSync(abs) && statSync(abs).isFile()) files.set(relative(site, abs).split(sep).join('/'), abs)
      else topLevel.add(relative(site, abs).split(sep)[0])
    }
    for (const name of topLevel) {
      for (const item of listSiteFiles(site, name)) {
        if (item.path !== `${distInfo}/RECORD`) files.set(item.path, item.file)
      }
    }
    for (const abs of external) {
      if (existsSync(abs) && statSync(abs).isFile()) files.set(relative(site, abs).split(sep).join('/'), abs)
    }
    const rows = [...files]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, file]) => {
        const bytes = readFileSync(file)
        return [path, `sha256=${sha256RecordHash(bytes)}`, String(bytes.length)]
      })
    rows.push([`${distInfo}/RECORD`, '', ''])
    writeFileSync(recordFile, serializeRecordRows(rows), 'utf8')
    rebuilt.push({ distInfo, entries: rows.length })
  }
  return rebuilt
}

/** syncRecord 规则对应的目录在成品中必须不存在；返回仍存在的残留路径（相对 python 根）。 */
function residualPrunedPaths(pythonRoot, site, target, pythonVersion) {
  const siteRel = relative(pythonRoot, site).split(sep).join('/')
  const residuals = []
  for (const rule of PYTHON_PRUNE_RULES) {
    if (!rule.syncRecord || !rule.targets.includes(target)) continue
    for (const template of rule.prunePaths ?? []) {
      for (const abs of resolvePattern(pythonRoot, expandTemplate(template, { pythonVersion, siteRel }))) {
        residuals.push(relative(pythonRoot, abs).split(sep).join('/'))
      }
    }
    for (const rel of expandRulePaths(rule, target, { pythonVersion, siteRel })) {
      for (const abs of resolvePattern(pythonRoot, rel)) {
        if (!statSync(abs).isDirectory()) continue
        for (const dir of dirsNamedUnder(abs, rule.pruneDirsNamed ?? [])) residuals.push(relative(pythonRoot, dir).split(sep).join('/'))
      }
    }
  }
  return residuals
}

/**
 * 独立 RECORD 完整性校验：每条记录（除 RECORD 自身）的文件必须真实存在，sha256 与字节数与重算值一致；
 * site-packages 内除 RECORD_ALLOW_ORPHANS 外的每个文件都必须被某份 RECORD 登记；被裁剪目录不得残留。problems 为空即通过。
 */
export function verifyPythonRecords(sitePackages, { pythonRoot, target, pythonVersion, allowOrphans = RECORD_ALLOW_ORPHANS }) {
  const site = resolve(sitePackages)
  const root = resolve(pythonRoot ?? dirname(site))
  const problems = []
  const registered = new Set()
  let entries = 0
  let unverified = 0
  const distInfos = listDistInfos(site)
  if (distInfos.length === 0) problems.push('site-packages 中没有任何 .dist-info/RECORD')
  for (const distInfo of distInfos) {
    const recordFile = join(site, distInfo, 'RECORD')
    if (!existsSync(recordFile)) { problems.push(`${distInfo} 缺少 RECORD`); continue }
    const seen = new Set()
    for (const [path, hash, size] of readRecordRows(recordFile)) {
      entries += 1
      if (seen.has(path)) problems.push(`${distInfo} RECORD 重复记录：${path}`)
      seen.add(path)
      let abs
      try {
        abs = recordEntryAbsolute(path, { sitePackages: site, pythonRoot: root, target })
      } catch (error) {
        problems.push(`${distInfo} ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (abs === null) { problems.push(`${distInfo} RECORD 含未安装的 headers 条目：${path}`); continue }
      if (path === `${distInfo}/RECORD`) {
        if (hash || size) problems.push(`${distInfo} RECORD 自身条目不应带摘要或字节数`)
        registered.add(abs)
        continue
      }
      if (!existsSync(abs) || !statSync(abs).isFile()) { problems.push(`${distInfo} RECORD 悬空记录（文件不存在）：${path}`); continue }
      registered.add(abs)
      if (!hash && !size) { unverified += 1; continue }
      if (!/^sha256=[A-Za-z0-9_-]{43}$/.test(hash ?? '')) { problems.push(`${distInfo} RECORD 条目缺少合法 sha256：${path}`); continue }
      const bytes = readFileSync(abs)
      if (sha256RecordHash(bytes) !== hash.slice('sha256='.length)) problems.push(`${distInfo} RECORD 摘要不符：${path}`)
      if (size && Number(size) !== bytes.length) problems.push(`${distInfo} RECORD 字节数不符（记录 ${size}，实际 ${bytes.length}）：${path}`)
    }
  }
  for (const rel of allowOrphans) {
    const abs = resolve(site, rel)
    if (existsSync(abs)) registered.add(abs)
  }
  const orphans = listSiteFiles(site, '.').filter(item => !registered.has(item.file)).map(item => item.path).sort()
  for (const orphan of orphans) problems.push(`site-packages 存在未被任何 RECORD 登记的孤儿文件：${orphan}`)
  for (const residual of residualPrunedPaths(root, site, target, pythonVersion)) problems.push(`已裁剪目录残留：${residual}`)
  return { ok: problems.length === 0, packages: distInfos.length, entries, unverified, problems }
}
