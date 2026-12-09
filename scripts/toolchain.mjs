#!/usr/bin/env node
/**
 * Cogent 托管依赖体系维护者 CLI（npm run toolchain -- <command>）。
 * 仅供仓库维护者更新锁表与校验，绝不进入桌面产物或用户界面。
 * 方案见 docs/模块/办公运行时.md §4。
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPackConfig, resolveSelectedProjects } from '../packaging/lib/config-schema.mjs'
import { toolchainIdentity } from './toolchain/identity.mjs'
import { auditComplianceSources, fetchComplianceSources } from './toolchain/source-manifest.mjs'
import { verifyPythonRecords } from './toolchain/prune.mjs'
import { assembleMsys2Shell, downloadCached, pruneShellLock, SHELL_BASE, SHELL_DIRECT, updateShellLock, windowsTarBin } from './toolchain/msys2.mjs'
import {
  TARGETS,
  TARGET_META,
  canonicalPythonName,
  collectPackageLockClosure,
  defaultImportName,
  isForbiddenLicense,
  migrateV1ToV2,
  parsePackageSpec,
  parsePylockToml,
  parseUvAnnotations,
  validateToolchainLock
} from './toolchain/lock.mjs'

const REPO = resolve(fileURLToPath(import.meta.url), '../..')
const LOCK_PATH = repo => join(repo, 'scripts/toolchain.lock.json')
const PKG_LOCK_PATH = repo => join(repo, 'package-lock.json')
const PKG_JSON_PATH = repo => join(repo, 'package.json')

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJsonAtomic(file, data) {
  writeBytesAtomic(file, JSON.stringify(data, null, 2) + '\n')
}

function writeBytesAtomic(file, bytes) {
  const tmp = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, bytes)
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 扫描 src/plugins/office/skills 下引用某包的技能文件出处（用于 remove 保护与 why 展示）。 */
export function findSkillReferences(repo, language, name, importName) {
  const skillsRoot = join(repo, 'src/plugins/office/skills')
  if (!existsSync(skillsRoot)) return []
  const tokens = new Set([name])
  if (language === 'python') {
    tokens.add(canonicalPythonName(name))
    if (importName) tokens.add(importName)
  }
  const escaped = [...tokens].filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])(?:${escaped.join('|')})(?![A-Za-z0-9_-])`, 'i')
  const hits = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!/\.(?:md|py|m?js|cjs|ts)$/i.test(entry.name)) continue
      const content = readFileSync(full, 'utf8')
      if (pattern.test(content)) hits.push(relative(repo, full).replaceAll('\\', '/'))
    }
  }
  walk(skillsRoot)
  return hits.sort()
}

/** 扫描主应用（src/ 下除 plugins/office/skills 外）是否直接导入某 npm 包，防止 remove node:<name> 误删主应用依赖。 */
export function findMainAppNpmReferences(repo, pkgName) {
  const srcRoot = join(repo, 'src')
  if (!existsSync(srcRoot)) return []
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`['"]${escaped}(?:/[^'"]*)?['"]`)
  const hits = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(repo, full).replaceAll('\\', '/')
      if (rel.startsWith('src/plugins/office/skills')) continue
      if (entry.isDirectory()) { walk(full); continue }
      if (!/\.(?:ts|tsx|js|mjs|cjs)$/i.test(entry.name)) continue
      if (pattern.test(readFileSync(full, 'utf8'))) hits.push(rel)
    }
  }
  walk(srcRoot)
  return hits.sort()
}

function runUv(args, stdinText) {
  const result = spawnSync('uv', args, {
    input: stdinText,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024
  })
  if (result.error) {
    throw new Error(`执行 uv 失败（请确认已安装 uv）：${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`uv pip compile 失败（退出码 ${result.status}）：\n${result.stderr || result.stdout}`)
  }
  return result.stdout
}

async function fetchPypiLicense(name, version) {
  try {
    const response = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`, {
      signal: AbortSignal.timeout(20_000)
    })
    if (!response.ok) return 'Unknown'
    const data = await response.json()
    const info = data?.info ?? {}
    if (info.license_expression) return String(info.license_expression).trim()
    if (info.license && String(info.license).trim().length > 0 && String(info.license).trim().length <= 80 && !String(info.license).includes('\n')) {
      return String(info.license).trim()
    }
    const classifiers = Array.isArray(info.classifiers) ? info.classifiers.filter(c => c.startsWith('License ::')) : []
    if (classifiers.length > 0) {
      return classifiers.map(c => c.split('::').at(-1).trim()).join(' / ')
    }
    return 'See dist-info'
  } catch {
    return 'See dist-info'
  }
}

/**
 * 使用 uv pip compile 跨三平台解析 Python 完整二进制 wheel 闭包，并核验三平台版本对齐与许可。
 */
export async function resolvePythonLockWithUv(lock, directSpecs, { fetchLicense = fetchPypiLicense, execUv = runUv } = {}) {
  const pyVersion = lock.python.version.split('.').slice(0, 2).join('.')
  const reqInput = directSpecs.map(d => (d.spec ? `${d.name}${d.spec}` : d.name)).join('\n') + '\n'
  const directByCanon = new Map(directSpecs.map(d => [canonicalPythonName(d.name), d]))

  const targetsOut = {}
  const versionMatrix = new Map()
  let annotations = {}

  for (const target of TARGETS) {
    const uvPlatform = TARGET_META[target].uvPlatform
    const pylockOut = execUv([
      'pip', 'compile', '-',
      '--python-version', pyVersion,
      '--python-platform', uvPlatform,
      '--only-binary', ':all:',
      '--format', 'pylock.toml',
      '--quiet'
    ], reqInput)
    const wheels = parsePylockToml(pylockOut)
    if (target === TARGETS[0]) {
      const annotatedOut = execUv([
        'pip', 'compile', '-',
        '--python-version', pyVersion,
        '--python-platform', uvPlatform,
        '--only-binary', ':all:',
        '--annotate',
        '--no-header',
        '--quiet'
      ], reqInput)
      annotations = parseUvAnnotations(annotatedOut)
    }

    const oldTarget = lock.python.targets?.[target]
    if (!oldTarget?.pythonSha256) throw new Error(`锁表缺少平台 ${target} 的 pythonSha256`)
    targetsOut[target] = {
      pythonTarget: TARGET_META[target].pythonTarget,
      uvPlatform,
      pythonSha256: oldTarget.pythonSha256,
      wheels: wheels.map(({ name, version, filename, url, sha256, size }) => ({
        name, version, filename, url, sha256, size
      }))
    }
    for (const w of wheels) {
      if (!versionMatrix.has(w.name)) versionMatrix.set(w.name, new Map())
      versionMatrix.get(w.name).set(target, w.version)
    }
  }

  // 核验三平台版本一致；若存在某平台滞后，报错并提示固定公共版本，避免隐式漂移。
  const mismatches = []
  for (const [pkg, perTarget] of versionMatrix.entries()) {
    const versions = new Set(perTarget.values())
    if (perTarget.size !== TARGETS.length || versions.size !== 1) {
      const detail = TARGETS.map(t => `${t}=${perTarget.get(t) ?? 'MISSING'}`).join(', ')
      mismatches.push(`${pkg}: ${detail}`)
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`三平台二进制 wheel 解析结果不一致，已中止并保留原锁表：\n  - ${mismatches.join('\n  - ')}`)
  }

  const prevPackages = lock.python.packages ?? {}
  const packagesOut = {}
  const sortedNames = [...versionMatrix.keys()].sort()
  for (const canon of sortedNames) {
    const version = versionMatrix.get(canon).get(TARGETS[0])
    const prev = prevPackages[canon]
    const directMeta = directByCanon.get(canon)
    const license = prev?.version === version && prev?.license && prev.license !== 'Unknown'
      ? prev.license
      : await fetchLicense(canon, version)
    if (isForbiddenLicense(license)) {
      throw new Error(`拒绝引入受限许可依赖 ${canon}==${version}（license: ${license}）`)
    }
    const reqBy = (annotations[canon] ?? []).filter(p => p !== canon && versionMatrix.has(p))
    packagesOut[canon] = {
      name: directMeta?.name ?? prev?.name ?? canon,
      version,
      importName: directMeta?.importName ?? prev?.importName ?? defaultImportName(canon),
      license,
      direct: Boolean(directMeta),
      requiredBy: reqBy
    }
  }

  return {
    ...lock,
    python: {
      ...lock.python,
      direct: directSpecs.map(({ name, layer, purpose, importName, spec }) => ({
        name,
        layer: layer ?? 'office-core',
        purpose: purpose ?? 'office runtime dependency',
        importName: importName ?? defaultImportName(name),
        ...(spec ? { spec } : {})
      })),
      packages: packagesOut,
      targets: targetsOut
    }
  }
}

export function explainWhy(repo, lock, packageLock, rawSpec) {
  const parsed = parsePackageSpec(rawSpec)
  if (parsed.language === 'shell') {
    const pkg = lock.shell.targets['win-x64'].packages.find(item => item.name === parsed.name)
    if (!pkg) throw new Error(`Shell 锁表中未找到依赖：${parsed.name}`)
    const declaration = [...lock.shell.base, ...lock.shell.direct].find(item => item.name === parsed.name)
    return { language: 'shell', ...pkg, direct: Boolean(declaration), purpose: declaration?.purpose ?? null }
  }
  if (parsed.language === 'python') {
    const meta = lock.python.packages?.[parsed.canonical]
    if (!meta) throw new Error(`Python 锁表中未找到依赖：${parsed.name}`)
    const skillRefs = findSkillReferences(repo, 'python', meta.name, meta.importName)
    const directMeta = lock.python.direct.find(d => canonicalPythonName(d.name) === parsed.canonical)
    const chains = []
    const buildChain = (pkg, path) => {
      const m = lock.python.packages[pkg]
      if (!m || m.direct || m.requiredBy.length === 0) {
        chains.push([...path].reverse().join(' -> '))
        return
      }
      for (const parent of m.requiredBy) {
        if (path.includes(parent)) continue
        buildChain(parent, [...path, parent])
      }
    }
    buildChain(parsed.canonical, [parsed.canonical])
    return {
      language: 'python',
      name: meta.name,
      canonical: parsed.canonical,
      version: meta.version,
      direct: meta.direct,
      layer: directMeta?.layer ?? 'transitive',
      purpose: directMeta?.purpose ?? null,
      license: meta.license,
      importName: meta.importName,
      chains,
      skillRefs
    }
  }

  const rootNames = lock.node.packages.map(p => p.name)
  const closure = collectPackageLockClosure(packageLock, rootNames)
  const matched = closure.filter(entry => entry.name === parsed.name)
  if (matched.length === 0) throw new Error(`Node 工具箱闭包中未找到依赖：${parsed.name}`)
  const directMeta = lock.node.packages.find(p => p.name === parsed.name)
  const skillRefs = findSkillReferences(repo, 'node', parsed.name)
  const mainRefs = findMainAppNpmReferences(repo, parsed.name)
  return {
    language: 'node',
    name: parsed.name,
    version: matched[0].version,
    direct: Boolean(directMeta),
    layer: directMeta?.layer ?? 'transitive',
    purpose: directMeta?.purpose ?? null,
    paths: matched.map(m => `${m.path}@${m.version}`),
    skillRefs,
    mainRefs
  }
}

export function checkRemovalAllowed(repo, lock, rawSpec, { force = false } = {}) {
  const parsed = parsePackageSpec(rawSpec)
  if (parsed.language === 'shell') {
    if (lock.shell.base.some(item => item.name === parsed.name)) throw new Error(`拒绝删除 shell:${parsed.name}：Shell 基础包不可删除`)
    const direct = lock.shell.direct.find(item => item.name === parsed.name)
    if (!direct) throw new Error(`shell:${parsed.name} 是传递依赖或不存在，不能直接删除`)
    if (SHELL_DIRECT.some(item => item.name === parsed.name && item.layer === 'shell-core')) throw new Error(`拒绝删除 shell:${parsed.name}：被核心命令审计引用`)
    const skillRefs = findSkillReferences(repo, 'shell', parsed.name)
    if (skillRefs.length && !force) throw new Error(`拒绝删除 shell:${parsed.name}：仍被技能引用（${skillRefs.slice(0, 5).join(', ')}）`)
    return { parsed, skillRefs }
  }
  if (parsed.language === 'python') {
    const meta = lock.python.packages?.[parsed.canonical]
    if (!meta) throw new Error(`Python 锁表中不存在：${parsed.name}`)
    if (!meta.direct) {
      throw new Error(`${parsed.name} 是传递依赖（被 ${meta.requiredBy.join(', ')} 依赖），不能直接删除`)
    }
    const dependents = Object.entries(lock.python.packages)
      .filter(([k, v]) => k !== parsed.canonical && (v.requiredBy ?? []).includes(parsed.canonical))
      .map(([k]) => k)
    // 检查其它直接依赖是否需要当前包（即别人通过 requiredBy 引用当前包作为上游的情况，实际在 uv 语义里 requiredBy 记录的是"谁需要我"，所以检查当前包是否被别的直接包需要）
    const neededBy = (meta.requiredBy ?? []).filter(p => p !== parsed.canonical)
    if (neededBy.length > 0 && !force) {
      throw new Error(`拒绝删除 python:${parsed.name}：仍被 ${neededBy.join(', ')} 依赖`)
    }
    const skillRefs = findSkillReferences(repo, 'python', meta.name, meta.importName)
    if (skillRefs.length > 0 && !force) {
      throw new Error(`拒绝删除 python:${parsed.name}：仍被技能引用（${skillRefs.slice(0, 5).join(', ')}${skillRefs.length > 5 ? ' …' : ''}）`)
    }
    return { parsed, dependents, skillRefs }
  }

  const directIdx = lock.node.packages.findIndex(p => p.name === parsed.name)
  if (directIdx < 0) throw new Error(`node-tools 根包列表中不存在：${parsed.name}`)
  const skillRefs = findSkillReferences(repo, 'node', parsed.name)
  if (skillRefs.length > 0 && !force) {
    throw new Error(`拒绝删除 node:${parsed.name}：仍被技能引用（${skillRefs.slice(0, 5).join(', ')}）`)
  }
  const mainRefs = findMainAppNpmReferences(repo, parsed.name)
  return { parsed, skillRefs, mainRefs, keepInRootPackageJson: mainRefs.length > 0 }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '-'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`
}

function cmdList(repo, args) {
  const lock = readJson(LOCK_PATH(repo))
  const pkgLock = readJson(PKG_LOCK_PATH(repo))
  const langIdx = args.indexOf('--language')
  const lang = (langIdx >= 0 ? args[langIdx + 1] : undefined) ?? process.env.npm_config_language ?? null
  if (lang && !['python', 'node', 'shell'].includes(lang)) throw new Error('--language 仅支持 python、node 或 shell')

  if (!lang || lang === 'shell') {
    const shell = lock.shell
    console.log(`=== Windows Shell (${shell.provider}) ===`)
    for (const pkg of shell.targets['win-x64'].packages) console.log(`  [${pkg.layer}/${pkg.repo}] ${pkg.name}@${pkg.version} ${formatBytes(pkg.bytes)}`)
  }

  if (!lang || lang === 'node') {
    const roots = lock.node.packages.map(p => p.name)
    const closure = collectPackageLockClosure(pkgLock, roots)
    console.log(`=== Node 托管运行时 (Node ${lock.node.version}) ===`)
    console.log(`直接根包 (${roots.length})，完整闭包 (${closure.length} 条锁记录)：`)
    for (const item of lock.node.packages) {
      const entry = pkgLock.packages[`node_modules/${item.name}`]
      console.log(`  [direct/${item.layer}] ${item.name}@${entry?.version ?? '?'}  (${entry?.license ?? 'unknown'}) — ${item.purpose}`)
    }
    console.log('原生引擎（app.asar.unpacked 唯一份）：')
    for (const [name, version] of Object.entries(lock.native.packages)) {
      console.log(`  [native] ${name}@${version}`)
    }
  }

  if (!lang || lang === 'python') {
    console.log(`\n=== Python 托管运行时 (CPython ${lock.python.version}+${lock.python.release}) ===`)
    const entries = Object.entries(lock.python.packages).sort(([a], [b]) => a.localeCompare(b))
    for (const [canon, meta] of entries) {
      const sizes = TARGETS.map(t => {
        const w = lock.python.targets[t].wheels.find(item => item.name === canon)
        return `${t}:${formatBytes(w?.size ?? 0)}`
      }).join(' | ')
      const tag = meta.direct ? 'direct' : `transitive via ${meta.requiredBy.join(',')}`
      console.log(`  [${tag}] ${meta.name}==${meta.version} (import ${meta.importName}, ${meta.license})  ${sizes}`)
    }
    console.log(`\n=== 随包开源字体 (${lock.fonts.length} 项资产) ===`)
    for (const f of lock.fonts) {
      console.log(`  [${f.kind}] ${f.file ?? f.archive} (${f.license}, ${formatBytes(f.bytes)})`)
    }
  }
}

export function cmdCheckConfig(repo) {
  const lock = readJson(LOCK_PATH(repo))
  const pkgLock = readJson(PKG_LOCK_PATH(repo))
  const result = validateToolchainLock(lock, pkgLock)
  for (const w of result.warnings) console.warn(`[warn] ${w}`)
  if (!result.ok) {
    for (const e of result.errors) console.error(`[error] ${e}`)
    throw new Error(`锁表配置校验失败：共 ${result.errors.length} 处错误`)
  }
  console.log(`[toolchain check --config] 通过：Node ${lock.node.version}（${lock.node.packages.length} 根包）、Python ${lock.python.version}（${Object.keys(lock.python.packages).length} 包 × 3 平台）、字体 ${lock.fonts.length} 项。`)
  return result
}

function cmdCheckRuntime(repo, args) {
  const targetIdx = args.indexOf('--target')
  const target = (targetIdx >= 0 ? args[targetIdx + 1] : undefined) ?? process.env.npm_config_target ?? (process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`)
  if (!TARGETS.includes(target)) throw new Error(`不支持的目标平台：${target}`)

  const lock = readJson(LOCK_PATH(repo))
  const root = join(repo, 'resources/runtime/toolchain', target)
  const manifestFile = join(root, 'runtime.json')
  if (!existsSync(manifestFile)) throw new Error(`未找到已装配工具链清单：${manifestFile}`)
  const manifest = readJson(manifestFile)
  if (manifest.target !== target) throw new Error(`manifest.target=${manifest.target} 与 --target ${target} 不符`)

  for (const [rel, expected] of Object.entries(manifest.files ?? {})) {
    const abs = join(root, rel)
    if (!existsSync(abs)) throw new Error(`运行时缺少清单文件：${rel}`)
    if (sha256File(abs) !== expected.sha256) throw new Error(`运行时文件哈希不符：${rel}`)
  }

  const fontsDir = join(root, 'fonts')
  const ttfFiles = existsSync(fontsDir) ? readdirSync(fontsDir).filter(f => f.toLowerCase().endsWith('.ttf')) : []
  if (ttfFiles.length === 0) throw new Error(`缺少随包 .ttf 字体：${fontsDir}`)
  for (const ttf of ttfFiles) {
    const magic = readFileSync(join(fontsDir, ttf)).subarray(0, 4).toString('hex')
    if (magic !== '00010000' && magic !== '74727565') {
      throw new Error(`字体 ${ttf} 不是 TrueType 轮廓（magic=${magic}），ReportLab TTFont 无法嵌入`)
    }
  }

  // 独立 RECORD 校验：每条记录存在、SHA-256 与字节数吻合、无悬空记录与孤儿文件
  const pythonRoot = join(root, 'python')
  const pyMinor = lock.python.version.split('.').slice(0, 2).join('.')
  const sitePackages = join(pythonRoot, target.startsWith('win') ? 'Lib/site-packages' : `lib/python${pyMinor}/site-packages`)
  const records = verifyPythonRecords(sitePackages, { pythonRoot, target, pythonVersion: lock.python.version })
  if (!records.ok) throw new Error(`随包 Python RECORD 校验失败：\n  - ${records.problems.join('\n  - ')}`)
  console.log(`[toolchain check --runtime] RECORD 校验通过：${records.packages} 个 dist-info、${records.entries} 条记录。`)

  const hostTarget = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
  if (target !== hostTarget) {
    console.log(`[toolchain check --runtime] 静态哈希与字体校验通过（目标 ${target} 非当前宿主 ${hostTarget}，跳过本机执行冒烟）。`)
    return
  }

  const ext = process.platform === 'win32' ? '.exe' : ''
  const binDir = join(root, 'bin')
  const nodeBin = join(repo, 'resources/runtime', target, 'bin', `node${ext}`)
  const officeWorker = join(repo, 'out/main/office-worker.js')
  const env = {
    ...process.env,
    COGENT_NODE: nodeBin,
    COGENT_NODE_TOOLS: join(root, 'node-tools'),
    COGENT_OFFICE_FONTS_DIR: fontsDir,
    ...(existsSync(officeWorker) ? { COGENT_OFFICE_WORKER: officeWorker } : {})
  }

  // 1. cogent-node 冒烟
  const nodeImports = lock.node.packages.map(p => `await import(${JSON.stringify(p.name)})`).join('; ')
  execFileSync(join(binDir, `cogent-node${ext}`), ['-e', `${nodeImports}; console.log("node-tools OK")`], { env, stdio: 'inherit', windowsHide: true })

  // 2. cogent-python 全包 import + ReportLab TTFont 嵌入冒烟
  const importNames = Object.values(lock.python.packages).map(p => p.importName)
  const pyCode = [
    'import importlib, os, pathlib',
    `for m in ${JSON.stringify(importNames)}: importlib.import_module(m)`,
    'from reportlab.pdfbase import pdfmetrics',
    'from reportlab.pdfbase.ttfonts import TTFont',
    'fonts_dir = pathlib.Path(os.environ["COGENT_OFFICE_FONTS_DIR"])',
    'ttfs = sorted(fonts_dir.glob("*.ttf"))',
    'assert len(ttfs) > 0, "no bundled ttf"',
    'for idx, f in enumerate(ttfs): pdfmetrics.registerFont(TTFont(f"cogent_smoke_{idx}", str(f)))',
    'print(f"python-tools OK ({len(ttfs)} TTF fonts verified in ReportLab)")'
  ].join('\n')
  execFileSync(join(binDir, `cogent-python${ext}`), ['-c', pyCode], { env, stdio: 'inherit', windowsHide: true })

  // 3. cogent-office 冒烟（若 out/main/office-worker.js 已构建）
  if (existsSync(officeWorker) && existsSync(join(binDir, `cogent-office${ext}`))) {
    execFileSync(join(binDir, `cogent-office${ext}`), ['--version'], { env, stdio: 'inherit', windowsHide: true })
  }
  console.log(`[toolchain check --runtime] 目标 ${target} 静态校验与本机冒烟全部通过。`)
}

async function cmdAddOrUpdate(repo, mode, rawSpec, args) {
  const lock = readJson(LOCK_PATH(repo))
  if ((mode === 'update' && rawSpec === 'shell') || rawSpec.startsWith('shell:')) {
    const direct = [...(lock.version === 3 ? lock.shell.direct : SHELL_DIRECT)]
    if (rawSpec !== 'shell') {
      const parsed = parsePackageSpec(rawSpec)
      const idx = direct.findIndex(item => item.name === parsed.name)
      if (mode === 'add' && idx >= 0) throw new Error(`shell:${parsed.name} 已是直接依赖，请使用 update`)
      if (mode === 'update' && idx < 0) throw new Error(`shell:${parsed.name} 不是直接依赖，请使用 add`)
      const declaration = { ...(idx >= 0 ? direct[idx] : { name: parsed.name, layer: 'shell-extra', purpose: '维护者扩展命令' }), ...(parsed.version ? { spec: '=' + parsed.version } : {}), ...(flagValue(args, '--purpose') ? { purpose: flagValue(args, '--purpose') } : {}), ...(flagValue(args, '--layer') ? { layer: flagValue(args, '--layer') } : {}) }
      if (!parsed.version) delete declaration.spec
      if (idx >= 0) direct[idx] = declaration
      else direct.push(declaration)
    }
    const { shell, licenseTexts } = await updateShellLock({ lock, cacheDir: join(repo, 'tmp/toolchain-downloads/pacman'), tarBin: windowsTarBin(), direct, base: lock.version === 3 ? lock.shell.base : SHELL_BASE, log: console.log })
    await commitShellChange(repo, lock, shell, { licenseTexts })
    return
  }
  if (mode === 'update' && rawSpec === 'python') {
    const next = await resolvePythonLockWithUv(lock, lock.python.direct)
    const pkgLock = readJson(PKG_LOCK_PATH(repo))
    const check = validateToolchainLock(next, pkgLock)
    if (!check.ok) throw new Error(`更新后校验失败：\n${check.errors.join('\n')}`)
    printPythonDiff(lock, next)
    writeJsonAtomic(LOCK_PATH(repo), next)
    console.log('[toolchain] 已更新 scripts/toolchain.lock.json')
    return
  }

  const parsed = parsePackageSpec(rawSpec)
  const layerIdx = args.indexOf('--layer')
  const purposeIdx = args.indexOf('--purpose')
  const layer = layerIdx >= 0 ? args[layerIdx + 1] : 'office-core'
  const purpose = purposeIdx >= 0 ? args[purposeIdx + 1] : undefined

  if (parsed.language === 'python') {
    const direct = [...lock.python.direct]
    const idx = direct.findIndex(d => canonicalPythonName(d.name) === parsed.canonical)
    const spec = parsed.version ? `==${parsed.version}` : undefined
    if (mode === 'add') {
      if (idx >= 0) throw new Error(`python:${parsed.name} 已在直接依赖列表中，请使用 update`)
      direct.push({ name: parsed.name, layer, purpose: purpose ?? 'office runtime dependency', importName: defaultImportName(parsed.name), ...(spec ? { spec } : {}) })
    } else {
      if (idx < 0) throw new Error(`python:${parsed.name} 不在直接依赖列表中，请使用 add`)
      direct[idx] = { ...direct[idx], ...(spec ? { spec } : {}), ...(purpose ? { purpose } : {}) }
      if (!spec) delete direct[idx].spec
    }
    const next = await resolvePythonLockWithUv(lock, direct)
    const pkgLock = readJson(PKG_LOCK_PATH(repo))
    const check = validateToolchainLock(next, pkgLock)
    if (!check.ok) throw new Error(`解析后锁表校验失败，保持原锁表不变：\n${check.errors.join('\n')}`)
    printPythonDiff(lock, next)
    writeJsonAtomic(LOCK_PATH(repo), next)
    console.log(`[toolchain] 已${mode === 'add' ? '添加' : '更新'} python:${parsed.name}`)
    return
  }

  // Node 包：更新根 npm 依赖与锁文件，登记进 node.packages
  const npmSpec = parsed.version ? `${parsed.name}@${parsed.version}` : parsed.name
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const res = spawnSync(npmCmd, ['install', '--save-exact', npmSpec], { cwd: repo, stdio: 'inherit', windowsHide: true })
  if (res.status !== 0) throw new Error(`npm install ${npmSpec} 失败`)
  const nextNodePkgs = [...lock.node.packages]
  const idx = nextNodePkgs.findIndex(p => p.name === parsed.name)
  if (idx < 0) nextNodePkgs.push({ name: parsed.name, layer, purpose: purpose ?? 'Node 办公工具箱' })
  else if (purpose) nextNodePkgs[idx] = { ...nextNodePkgs[idx], purpose }
  const next = { ...lock, node: { ...lock.node, packages: nextNodePkgs } }
  const pkgLock = readJson(PKG_LOCK_PATH(repo))
  const check = validateToolchainLock(next, pkgLock)
  if (!check.ok) throw new Error(`Node 锁表校验失败：\n${check.errors.join('\n')}`)
  writeJsonAtomic(LOCK_PATH(repo), next)
  console.log(`[toolchain] 已${mode === 'add' ? '添加' : '更新'} node:${parsed.name}`)
}

function printPythonDiff(prevLock, nextLock) {
  const prev = prevLock.python.packages ?? {}
  const next = nextLock.python.packages ?? {}
  const all = [...new Set([...Object.keys(prev), ...Object.keys(next)])].sort()
  let changed = 0
  for (const name of all) {
    if (!prev[name]) { console.log(`  + ${name}==${next[name].version} (${next[name].license})`); changed++ }
    else if (!next[name]) { console.log(`  - ${name}==${prev[name].version}`); changed++ }
    else if (prev[name].version !== next[name].version) { console.log(`  ~ ${name}: ${prev[name].version} -> ${next[name].version}`); changed++ }
  }
  if (changed === 0) console.log('  （Python 锁定版本无变化）')
}

async function cmdRemove(repo, rawSpec, args) {
  const force = args.includes('--force')
  const lock = readJson(LOCK_PATH(repo))
  const decision = checkRemovalAllowed(repo, lock, rawSpec, { force })
  if (decision.parsed.language === 'shell') {
    const shell = pruneShellLock(lock.shell, lock.shell.direct.filter(item => item.name !== decision.parsed.name))
    await commitShellChange(repo, lock, shell)
    return
  }
  if (decision.parsed.language === 'python') {
    const direct = lock.python.direct.filter(d => canonicalPythonName(d.name) !== decision.parsed.canonical)
    const next = await resolvePythonLockWithUv(lock, direct)
    const pkgLock = readJson(PKG_LOCK_PATH(repo))
    const check = validateToolchainLock(next, pkgLock)
    if (!check.ok) throw new Error(`删除后锁表校验失败：\n${check.errors.join('\n')}`)
    printPythonDiff(lock, next)
    writeJsonAtomic(LOCK_PATH(repo), next)
    console.log(`[toolchain] 已移除 python:${decision.parsed.name}`)
    return
  }

  const next = { ...lock, node: { ...lock.node, packages: lock.node.packages.filter(p => p.name !== decision.parsed.name) } }
  writeJsonAtomic(LOCK_PATH(repo), next)
  if (decision.keepInRootPackageJson) {
    console.log(`[toolchain] 已从 node-tools 移除 ${decision.parsed.name}；因主应用仍引用（${decision.mainRefs.slice(0, 3).join(', ')}），保留在根 package.json。`)
  } else {
    const pkgJson = readJson(PKG_JSON_PATH(repo))
    if (pkgJson.dependencies?.[decision.parsed.name]) {
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      const res = spawnSync(npmCmd, ['uninstall', decision.parsed.name], { cwd: repo, stdio: 'inherit', windowsHide: true })
      if (res.status !== 0) throw new Error(`npm uninstall ${decision.parsed.name} 失败`)
    }
    console.log(`[toolchain] 已移除 node:${decision.parsed.name}`)
  }
}

async function cmdMigrate(repo) {
  const raw = readJson(LOCK_PATH(repo))
  if (raw.version === 3) {
    console.log('[toolchain migrate] scripts/toolchain.lock.json 已是 v3，无需迁移。')
    return
  }
  const legacy = raw.version === 1 ? migrateV1ToV2(raw) : raw
  const { shell, licenseTexts } = await updateShellLock({ lock: legacy, cacheDir: join(repo, 'tmp/toolchain-downloads/pacman'), tarBin: windowsTarBin(), log: console.log })
  await commitShellChange(repo, legacy, shell, { licenseTexts })
}

/** 候选许可仅供试装配；成功后先发布新文本再原子切锁，切锁失败回收新文件，成功后回收旧锁独占许可。 */
export async function commitShellChange(repo, previous, shell, { licenseTexts = new Map(), assemble = assembleMsys2Shell } = {}) {
  const next = { ...previous, version: 3, shell }
  const check = validateToolchainLock(next, readJson(PKG_LOCK_PATH(repo)))
  if (!check.ok) throw new Error(`Shell 锁表校验失败：\n${check.errors.join('\n')}`)
  const staging = join(repo, 'tmp', `shell-check-${process.pid}`)
  const cacheDir = join(repo, 'tmp/toolchain-downloads/pacman')
  const old = previous.version === 3 ? previous.shell.targets['win-x64'].packages : []
  const packages = shell.targets['win-x64'].packages
  const assets = new Map(packages.flatMap(pkg => (pkg.licenseAssets ?? []).map(asset => [asset.file, asset.sha256])))
  const created = []
  try {
    await assemble({ repo, lock: next, staging, licenseTexts, tarBin: windowsTarBin(), download: (url, sha256, fileName) => downloadCached({ url, sha256, fileName, cacheDir }) })
    try {
      for (const [file, sha256] of assets) {
        const full = join(repo, file)
        if (existsSync(full)) {
          if (sha256File(full) !== sha256) throw new Error(`仓库许可正文摘要不符，拒绝覆盖：${file}`)
          continue
        }
        const bytes = licenseTexts.get(file)
        if (!bytes || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`候选许可正文缺失或摘要不符：${file}`)
        mkdirSync(dirname(full), { recursive: true })
        writeBytesAtomic(full, bytes)
        created.push(file)
      }
      writeJsonAtomic(LOCK_PATH(repo), next)
    } catch (error) {
      for (const file of created) if (existsSync(join(repo, file)) && sha256File(join(repo, file)) === assets.get(file)) rmSync(join(repo, file))
      throw error
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  // 只回收旧锁登记且原文未被改动的文件；共享许可、用户文件和人工修改均保留。
  for (const asset of new Map(old.flatMap(pkg => (pkg.licenseAssets ?? []).map(asset => [asset.file, asset]))).values()) {
    if (assets.has(asset.file) || !/^licenses\/msys2\/[a-f0-9]{64}\.txt$/.test(asset.file)) continue
    const full = join(repo, asset.file)
    try {
      if (existsSync(full) && sha256File(full) === asset.sha256) rmSync(full)
    } catch (error) {
      console.warn(`[toolchain] 锁表已更新，旧许可清理失败：${asset.file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const pkg of packages) {
    const before = old.find(item => item.name === pkg.name)
    if (!before) console.log(`  + ${pkg.name}@${pkg.version} (${formatBytes(pkg.bytes)})`)
    else if (before.version !== pkg.version) console.log(`  ~ ${pkg.name}: ${before.version} → ${pkg.version}`)
  }
  for (const pkg of old) if (!packages.some(item => item.name === pkg.name)) console.log(`  - ${pkg.name}`)
  const delta = packages.reduce((sum, pkg) => sum + pkg.bytes, 0) - old.reduce((sum, pkg) => sum + pkg.bytes, 0)
  console.log(`[toolchain] Shell ${packages.length} 包，下载字节变化 ${delta >= 0 ? '+' : ''}${delta}`)
}

function flagValue(args, name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

/** 合规发布基址：显式参数 > 环境变量 > 默认项目配置 > GitHub 仓库推导。 */
export function resolveReleaseBaseUrl(explicit, project) {
  if (explicit) return explicit
  if (process.env.COGENT_COMPLIANCE_RELEASE_BASE_URL) return process.env.COGENT_COMPLIANCE_RELEASE_BASE_URL
  if (project?.complianceSourceBaseUrl) return project.complianceSourceBaseUrl
  if (process.env.GITHUB_REPOSITORY) return `https://github.com/${process.env.GITHUB_REPOSITORY}/releases/download`
  return undefined
}

function defaultProject(repo) {
  const config = loadPackConfig(join(repo, 'packaging', 'pack.config.json'))
  const [[, project]] = resolveSelectedProjects(config)
  return project
}

async function cmdFetchSources(repo, args) {
  const target = flagValue(args, '--target') ?? 'win-x64'
  if (!['win-x64', 'linux-x64', 'linux-arm64'].includes(target)) throw new Error('不支持的源码目标平台')
  const out = flagValue(args, '--out')
  if (!out) throw new Error('用法：npm run toolchain -- fetch-sources --out <dir> [--target win-x64] [--version <ver>] [--release-base-url <url>] [--offline] [--no-tar]')
  const project = defaultProject(repo)
  const appVersion = flagValue(args, '--version') ?? project.version
  const lockId = await toolchainIdentity(repo)
  const result = await fetchComplianceSources({
    repo,
    target,
    outDir: resolve(out),
    appVersion,
    lockId,
    releaseBaseUrl: resolveReleaseBaseUrl(flagValue(args, '--release-base-url'), project),
    cacheDir: join(repo, 'tmp/toolchain-downloads'),
    offline: args.includes('--offline'),
    archive: !args.includes('--no-tar')
  })
  console.log(JSON.stringify(result, null, 2))
  if (!result.published) console.warn('[toolchain fetch-sources] 未配置合规发布基址：仅产出归档目录，正式发版必须传 --release-base-url 或设置 COGENT_COMPLIANCE_RELEASE_BASE_URL。')
}

async function cmdAuditSources(repo, args) {
  const target = flagValue(args, '--target') ?? 'win-x64'
  const dir = flagValue(args, '--dir')
  if (!dir) throw new Error('用法：npm run toolchain -- audit-sources --dir <dir> [--target win-x64] [--notice <path>] [--expected-lock-id <id>] [--expected-version <ver>] [--allow-unpublished]')
  const noticePath = flagValue(args, '--notice')
  const noticeText = noticePath ? readFileSync(resolve(noticePath), 'utf8') : undefined
  const result = await auditComplianceSources({
    repo,
    target,
    complianceDir: resolve(dir),
    expectedAppVersion: flagValue(args, '--expected-version'),
    expectedLockId: flagValue(args, '--expected-lock-id'),
    noticeText,
    requirePublished: !args.includes('--allow-unpublished')
  })
  if (!result.ok) throw new Error(`合规源码审计失败：\n  - ${result.problems.join('\n  - ')}`)
  console.log(`[toolchain audit-sources] 通过：${result.packages} 个组件、${result.sources} 个源码归档、${(result.bytes / 1048576).toFixed(2)} MiB${noticeText ? '，NOTICE 与长期地址匹配' : ''}。`)
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  switch (command) {
    case 'list':
      cmdList(REPO, rest)
      break
    case 'add':
      if (!rest[0]) throw new Error('用法：npm run toolchain -- add <python|node|shell>:<name>[@ver]')
      await cmdAddOrUpdate(REPO, 'add', rest[0], rest.slice(1))
      break
    case 'update':
      if (!rest[0]) throw new Error('用法：npm run toolchain -- update <python|node|shell>:<name>[@ver] | update python|shell')
      await cmdAddOrUpdate(REPO, 'update', rest[0], rest.slice(1))
      break
    case 'remove':
      if (!rest[0]) throw new Error('用法：npm run toolchain -- remove <python|node|shell>:<name>')
      await cmdRemove(REPO, rest[0], rest.slice(1))
      break
    case 'why': {
      if (!rest[0]) throw new Error('用法：npm run toolchain -- why <python|node|shell>:<name>')
      const info = explainWhy(REPO, readJson(LOCK_PATH(REPO)), readJson(PKG_LOCK_PATH(REPO)), rest[0])
      console.log(JSON.stringify(info, null, 2))
      break
    }
    case 'check': {
      const wantConfig = rest.includes('--config') || rest.includes('config') || process.env.npm_config_config === 'true'
      const wantRuntime = rest.includes('--runtime') || rest.includes('runtime') || process.env.npm_config_runtime === 'true'
      if (wantConfig) cmdCheckConfig(REPO)
      else if (wantRuntime) cmdCheckRuntime(REPO, rest)
      else throw new Error('用法：npm run toolchain -- check --config | check --runtime [--target <t>]')
      break
    }
    case 'migrate':
      await cmdMigrate(REPO)
      break
    case 'fetch-sources':
      await cmdFetchSources(REPO, rest)
      break
    case 'audit-sources':
      await cmdAuditSources(REPO, rest)
      break
    default:
      throw new Error(`未知子命令 "${command ?? ''}"。支持：list | add | update | remove | why | check | migrate | fetch-sources | audit-sources`)
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  main().catch(error => {
    console.error(`[toolchain] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
