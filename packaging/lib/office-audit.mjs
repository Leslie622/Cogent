/** 办公分发硬门禁；可在 afterPack 和目标 Linux 宿主机运行。Batch 1 起拒收 bash/sources 源码归档、TypeScript 声明泄漏与 RECORD 不一致的 Python 站点目录。 */
import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FALLBACK_COMMANDS, MSYS2_REQUIRED_FILES, GIT_REQUIRED_FILES, packageVersions, verifyPeDllClosure } from '../../scripts/toolchain/msys2.mjs'
import { buildBundledSourcesManifest, isPlaceholderUrl, loadShellSourceManifest, sourceClosureProblems, unresolvedNoticeProblems } from '../../scripts/toolchain/source-manifest.mjs'
import { verifyPythonRecords } from '../../scripts/toolchain/prune.mjs'
import { isReleaseBuild, RELEASE_SOURCES_REL, SOURCES_MANIFEST_REL, TOOLCHAIN_NOTICE_REL } from './release-staging.mjs'
import { officeComplianceProblems, OFFICE_NOTICE_REL, OFFICE_RELEASE_REL, OFFICE_SOURCES_REL } from '../../scripts/toolchain/office-compliance.mjs'
import { HEADLESS_LIBREOFFICE_PRUNED } from '../../scripts/toolchain/office-engines.mjs'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../..')
/** 按实际文件逐项求和（安装器展开后不依赖硬链接去重）。 */
export const BASH_SIZE_BUDGET_BYTES = 150 * 1024 * 1024
const SOURCE_ARCHIVE_RE = /\.(?:tar(?:\.(?:gz|zst|xz|bz2))?|tgz)$/i

function readExpectedLock() {
  const lockFile = join(REPO_ROOT, 'scripts/toolchain.lock.json')
  if (!existsSync(lockFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8'))
    return parsed?.version === 3 ? parsed : null
  } catch {
    return null
  }
}

export function auditOfficeBundle(resourcesDir, targetPlatformKey, { pluginRoot } = {}) {
  resourcesDir = resolve(resourcesDir)
  const problems = []
  const expectedLock = readExpectedLock()
  const requireFile = path => { if (!existsSync(join(resourcesDir, path))) problems.push(`办公分发缺少 ${path}`) }

  for (const [name, skill] of [['pdf', 'pdf'], ['documents', 'docx'], ['presentations', 'pptx'], ['spreadsheets', 'xlsx']]) {
    const root = `plugins/${name}`
    for (const file of ['plugin.json', 'mcp.json', `skills/${skill}/SKILL.md`, `skills/${skill}-viewer/SKILL.md`, 'dist/server.mjs', 'dist/ui/panel.html', 'dist/ui/assets.json', 'THIRD_PARTY_NOTICES.txt']) requireFile(`${root}/${file}`)
    const assetsFile = join(resourcesDir, root, 'dist/ui/assets.json')
    if (!existsSync(assetsFile)) continue
    const manifest = JSON.parse(readFileSync(assetsFile, 'utf8'))
    for (const asset of manifest.assets) {
      if (!safePath(asset.path)) { problems.push('办公 UI 资产路径非法'); continue }
      const bytes = readFileSync(join(resourcesDir, root, 'dist/ui', asset.path))
      if (digest(bytes) !== asset.sha256) problems.push(`${root} UI 资产摘要不符`)
    }
    const source = readFileSync(join(resourcesDir, root, 'dist/server.mjs'), 'utf8')
    if (source.includes('/reference/') || source.includes('\\reference\\')) problems.push(`${root} 依赖只读参照仓`)
    const skillsDir = join(resourcesDir, root, 'skills')
    if (existsSync(skillsDir)) {
      const walkSkills = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            if (entry.name === '__pycache__') problems.push(`${root} 技能包泄漏 __pycache__：${relative(resourcesDir, full)}`)
            else walkSkills(full)
          } else if (/\.pyc$/i.test(entry.name)) {
            problems.push(`${root} 技能包泄漏 .pyc：${relative(resourcesDir, full)}`)
          }
        }
      }
      walkSkills(skillsDir)
    }
  }

  const target = targetPlatformKey === 'win32-x64' ? 'win-x64' : targetPlatformKey
  const isWin = target.startsWith('win')
  const ext = isWin ? '.exe' : ''
  const toolchainRel = `runtime/toolchain/${target}`
  requireFile(`${toolchainRel}/runtime.json`)
  requireFile(`${toolchainRel}/bin/cogent-node${ext}`)
  requireFile(`${toolchainRel}/bin/cogent-python${ext}`)
  requireFile(`${toolchainRel}/bin/cogent-office${ext}`)
  requireFile(`${toolchainRel}/office-entry.mjs`)
  requireFile(`${toolchainRel}/constraints.txt`)
  requireFile(`${toolchainRel}/lock-id`)
  requireFile(`${toolchainRel}/python/${isWin ? 'python.exe' : 'bin/python3'}`)
  for (const command of FALLBACK_COMMANDS) requireFile(`${toolchainRel}/fallback-bin/${command}${ext}`)
  if (isWin) {
    for (const name of MSYS2_REQUIRED_FILES) requireFile(`${toolchainRel}/bash/${name}`)
    if (expectedLock?.shell.targets['win-x64'].packages.some(pkg => pkg.name === 'mingw-w64-ucrt-x86_64-git')) for (const name of GIT_REQUIRED_FILES) requireFile(`${toolchainRel}/bash/${name}`)
    for (const rel of [TOOLCHAIN_NOTICE_REL, SOURCES_MANIFEST_REL, RELEASE_SOURCES_REL]) requireFile(`${toolchainRel}/${rel}`)
    const bashDir = join(resourcesDir, toolchainRel, 'bash')
    if (existsSync(join(bashDir, 'sources'))) problems.push('安装包携带 bash/sources/ 源码归档目录，禁止发布')
    if (existsSync(bashDir)) {
      let bashBytes = 0
      const walk = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) { walk(full); continue }
          bashBytes += statSync(full).size
          if (SOURCE_ARCHIVE_RE.test(entry.name)) problems.push(`安装包携带源码归档文件：${relative(resourcesDir, full)}`)
        }
      }
      walk(bashDir)
      problems.push(...verifyPeDllClosure(bashDir).problems)
      const caFile = join(bashDir, 'ucrt64/etc/ssl/certs/ca-bundle.crt')
      if (!existsSync(caFile) || (readFileSync(caFile, 'utf8').match(/-----BEGIN CERTIFICATE-----/g) ?? []).length < 100) problems.push('随包 CA 证书束缺失或不足 100 个证书')
      for (const pkg of expectedLock?.shell.targets['win-x64'].packages ?? []) for (const file of pkg.licenseFiles) requireFile(`${toolchainRel}/bash/${file}`)
      if (bashBytes > BASH_SIZE_BUDGET_BYTES) problems.push(`Windows bash/ 解包体积 ${(bashBytes / 1048576).toFixed(2)} MiB 超出预算 ${BASH_SIZE_BUDGET_BYTES / 1048576} MiB`)
    }
    const sourcesManifestFile = join(resourcesDir, toolchainRel, SOURCES_MANIFEST_REL)
    const packageFile = join(bashDir, 'etc/package-versions.txt')
    if (existsSync(sourcesManifestFile) && existsSync(packageFile)) {
      const bundled = JSON.parse(readFileSync(sourcesManifestFile, 'utf8'))
      const expected = loadShellSourceManifest(REPO_ROOT, 'win-x64')
      if (JSON.stringify(bundled) !== JSON.stringify(buildBundledSourcesManifest(expected))) problems.push('sources-manifest.json 与维护者锁表不符')
      problems.push(...sourceClosureProblems(expected.packages, packageVersions(readFileSync(packageFile, 'utf8'))))
    }
    const noticeFile = join(resourcesDir, toolchainRel, TOOLCHAIN_NOTICE_REL)
    const releaseFile = join(resourcesDir, toolchainRel, RELEASE_SOURCES_REL)
    if (existsSync(noticeFile) && existsSync(releaseFile)) {
      const notice = readFileSync(noticeFile, 'utf8')
      const release = JSON.parse(readFileSync(releaseFile, 'utf8'))
      const manifest = JSON.parse(readFileSync(join(resourcesDir, toolchainRel, 'runtime.json'), 'utf8'))
      if (release.lockId !== manifest.lockId) problems.push('release-sources.json 与 runtime.json 的 lockId 不符')
      problems.push(...unresolvedNoticeProblems(notice, {
        appVersion: release.appVersion,
        lockId: release.lockId,
        archiveName: release.release?.archive,
        releaseUrl: release.release?.published ? release.release.url : undefined
      }))
      if (release.release?.published && isPlaceholderUrl(release.release.url)) problems.push('release-sources.json 的长期源码地址为占位符')
      if (isReleaseBuild() && !release.release?.published) problems.push('正式发版的 NOTICE 未配置长期源码获取地址（projects.<key>.complianceSourceBaseUrl）')
    }
  }

  const toolbox = join(resourcesDir, toolchainRel, 'runtime.json')
  if (existsSync(toolbox)) {
    const manifest = JSON.parse(readFileSync(toolbox, 'utf8'))
    if (expectedLock?.officeEngines) {
      const root = join(resourcesDir, toolchainRel)
      problems.push(...officeComplianceProblems({ lock: expectedLock, target, root }))
      for (const rel of [OFFICE_NOTICE_REL, OFFICE_RELEASE_REL, OFFICE_SOURCES_REL]) requireFile(`${toolchainRel}/${rel}`)
      for (const name of ['typst', 'libreoffice']) {
        const expectedSpec = expectedLock.officeEngines[name].targets[target]
        if (name === 'libreoffice' && expectedSpec?.omitted === true) {
          if (manifest.officeEngines?.libreoffice?.omitted !== true) problems.push('Office引擎省略标记与锁表不符：libreoffice')
          continue
        }
        const expectedVersion = expectedSpec?.version ?? expectedLock.officeEngines[name].version
        if (manifest.officeEngines?.[name]?.version !== expectedVersion || manifest.officeEngines?.[name]?.archiveSha256 !== expectedSpec?.sha256) problems.push(`Office引擎平台/版本/来源摘要不符：${name}`)
      }
      const releaseFile = join(root, OFFICE_RELEASE_REL), noticeFile = join(root, OFFICE_NOTICE_REL)
      if (existsSync(releaseFile) && existsSync(noticeFile)) {
        const release = JSON.parse(readFileSync(releaseFile, 'utf8'))
        if (release.lockId !== manifest.lockId || release.target !== target) problems.push('Office源码发行元数据平台/lockId不符')
        problems.push(...unresolvedNoticeProblems(readFileSync(noticeFile, 'utf8'), { appVersion: release.appVersion, lockId: release.lockId,
          archiveName: release.release?.archive, releaseUrl: release.release?.published ? release.release.url : undefined }))
        if (isReleaseBuild() && (!release.release?.published || !release.artifact?.sha256)) problems.push('Office正式发行缺少实际已审计源码归档与长期地址')
      }
    }
    const expectedNodeVersion = expectedLock?.node?.version ?? manifest.nodeVersion
    const expectedNodePkgs = expectedLock ? expectedLock.node.packages.map(p => p.name) : ['docx', 'pptxgenjs', 'exceljs', 'pdf-lib']
    for (const name of expectedNodePkgs) {
      if (!manifest.nodePackages?.[name]) problems.push(`Node 工具箱缺少 ${name}`)
    }
    if (!manifest.pythonVersion) problems.push('随包工具链缺少完整 Python 运行时声明')
    if (isWin && (manifest.shell?.provider !== 'msys2-pacman' || manifest.shell?.packages !== expectedLock?.shell.targets['win-x64'].packages.length || !manifest.shell?.sourceComplete)) {
      problems.push('随包 Bash 来源摘要或源码闭包声明不符')
    }
    // 独立 RECORD 校验：每条记录存在、SHA-256 与字节数吻合、无悬空记录与孤儿文件
    const pythonRoot = join(resourcesDir, toolchainRel, 'python')
    const pyMinor = String(manifest.pythonVersion).split('.').slice(0, 2).join('.')
    const sitePackages = join(pythonRoot, isWin ? 'Lib/site-packages' : `lib/python${pyMinor}/site-packages`)
    const records = verifyPythonRecords(sitePackages, { pythonRoot, target, pythonVersion: String(manifest.pythonVersion) })
    if (!records.ok) problems.push(`随包 Python RECORD 校验失败（${records.problems.length} 处）：${records.problems.slice(0, 10).join('；')}`)
    const expectedPythonPkgs = expectedLock
      ? Object.values(expectedLock.python.packages).map(p => p.name)
      : Object.keys(manifest.pythonPackages ?? {})
    if (expectedPythonPkgs.length === 0) problems.push('随包 Python 核心依赖清单为空')
    for (const name of expectedPythonPkgs) {
      if (!manifest.pythonPackages?.[name]) problems.push(`随包 Python 缺少锁定依赖 ${name}`)
    }
    verifyFiles(resourcesDir, toolchainRel, manifest.files, problems)
    if (manifest.nodeVersion !== expectedNodeVersion || manifest.target !== target) {
      problems.push(`工具链平台或 Node 钉板不符（期望 ${target}/${expectedNodeVersion}，实际 ${manifest.target}/${manifest.nodeVersion}）`)
    }

    // 随包字体校验：必须存在 TrueType 轮廓 .ttf
    const fontsDir = join(resourcesDir, toolchainRel, 'fonts')
    const ttfFiles = existsSync(fontsDir) ? readdirSync(fontsDir).filter(f => f.toLowerCase().endsWith('.ttf')) : []
    if (ttfFiles.length === 0) {
      problems.push(`缺少随包 TrueType 字体：${toolchainRel}/fonts`)
    } else {
      for (const ttf of ttfFiles) {
        const magic = readFileSync(join(fontsDir, ttf)).subarray(0, 4).toString('hex')
        if (magic !== '00010000' && magic !== '74727565') {
          problems.push(`随包字体 ${ttf} 非 TrueType 轮廓（magic=${magic}），ReportLab TTFont 无法嵌入`)
        }
      }
    }

    const node = join(resourcesDir, `runtime/${target}/bin/node${ext}`)
    if (existsSync(node) && ((process.platform === 'win32') === isWin) && target.endsWith(process.arch)) {
      const version = spawnSync(node, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
      if (version.status !== 0 || version.stdout.trim() !== `v${expectedNodeVersion}`) {
        problems.push(`随包 Node 冷启动失败或版本不符（期望 v${expectedNodeVersion}，实际 ${version.stdout.trim()}）`)
      }
      const env = {
        ...process.env,
        COGENT_NODE: node,
        COGENT_OFFICE_FONTS_DIR: fontsDir
      }
      const unpackedWorker = pluginRoot ? join(pluginRoot, 'out/main/office-worker.js') : join(resourcesDir, 'app.asar.unpacked/out/main/office-worker.js')
      if (existsSync(unpackedWorker)) env.COGENT_OFFICE_WORKER = unpackedWorker
      delete env.ELECTRON_RUN_AS_NODE
      if (expectedLock?.officeEngines) {
        const engineRoot = join(resourcesDir, toolchainRel, 'engines')
        const typst = spawnSync(join(engineRoot, 'typst', `typst${ext}`), ['--version'], { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 })
        if (typst.status !== 0 || !typst.stdout.startsWith(`typst ${expectedLock.officeEngines.typst.version} `)) problems.push(`随包Typst冷启动失败或版本不符：${typst.stderr || typst.stdout || typst.error}`)
        const loRoot = join(engineRoot, 'libreoffice')
        if (expectedLock.officeEngines.libreoffice.targets[target]?.omitted === true) {
          if (existsSync(loRoot)) problems.push('按锁表省略 LibreOffice 的平台不得随包携带 engines/libreoffice')
        } else {
          for (const prunedRel of HEADLESS_LIBREOFFICE_PRUNED) {
            if (existsSync(join(loRoot, prunedRel))) problems.push(`随包LibreOffice保留了应裁剪的无头冗余目录：${prunedRel}`)
          }
          const privatePython = join(loRoot, 'program', isWin ? 'python.exe' : 'python')
          const uno = spawnSync(privatePython, ['-c', 'import uno;from com.sun.star.beans import PropertyValue;assert uno.getComponentContext() is not None;print("uno-ready")'], { cwd: resourcesDir, env: { ...env, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
          if (uno.status !== 0 || uno.stdout.trim() !== 'uno-ready') problems.push(`随包LibreOffice私有PyUNO冷启动失败：${uno.stderr || uno.stdout || uno.error}`)
        }
      }
      if (isWin) {
        const toolchainRoot = join(resourcesDir, toolchainRel)
        const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
        env[pathKey] = [join(toolchainRoot, 'bin'), join(toolchainRoot, 'fallback-bin'), join(toolchainRoot, 'bash/usr/bin'), join(toolchainRoot, 'bash/ucrt64/bin'), join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')].join(';')
        delete env.BASH_ENV
        delete env.ENV
        const bash = spawnSync(join(toolchainRoot, 'bash/usr/bin/bash.exe'), ['--noprofile', '--norc', '-c', 'set -eu; test "$(printf "b\\na\\n" | sort | head -n 1)" = a; find . -maxdepth 0 -type d >/dev/null; printf ok | sed s/ok/yes/ | awk \'{print $1}\' | grep yes; tar --version >/dev/null; gzip --version >/dev/null; python3 -c "import docx, pypdf"; node --version'], {
          cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000
        })
        if (bash.status !== 0) problems.push(`随包 Bash 干净 PATH 冒烟失败：${bash.error ?? bash.stderr}`)
      }

      const nodeEntry = join(resourcesDir, toolchainRel, `bin/cogent-node${ext}`)
      for (const args of [
        ['-e', "require('docx');require('exceljs');require('pptxgenjs');require('pdf-lib')"],
        ['--input-type=module', '-e', "import 'docx';import 'exceljs';import 'pptxgenjs';import 'pdf-lib'"]
      ]) {
        const smoke = spawnSync(nodeEntry, args, { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
        if (smoke.status !== 0) problems.push(`随包 Node 工具箱 CJS/ESM 冒烟失败：${smoke.stderr || smoke.error}`)
      }

      const pyEntry = join(resourcesDir, toolchainRel, `bin/cogent-python${ext}`)
      const importNames = expectedLock
        ? Object.values(expectedLock.python.packages).map(p => p.importName)
        : ['docx', 'pptx', 'openpyxl', 'xlsxwriter', 'pypdf', 'lxml', 'PIL', 'defusedxml', 'pdfplumber', 'pikepdf', 'pypdfium2', 'reportlab', 'matplotlib', 'pandas', 'numpy']
      const pyScript = [
        'import importlib, os, pathlib',
        `for m in ${JSON.stringify(importNames)}: importlib.import_module(m)`,
        'from reportlab.pdfbase import pdfmetrics',
        'from reportlab.pdfbase.ttfonts import TTFont',
        'ttfs = sorted(pathlib.Path(os.environ["COGENT_OFFICE_FONTS_DIR"]).glob("*.ttf"))',
        'assert len(ttfs) > 0, "no bundled ttf"',
        'for idx, f in enumerate(ttfs): pdfmetrics.registerFont(TTFont(f"audit_{idx}", str(f)))'
      ].join('\n')
      const pySmoke = spawnSync(pyEntry, ['-c', pyScript], { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
      if (pySmoke.status !== 0) problems.push(`随包 Python 与字体 ReportLab 冒烟失败：${pySmoke.stderr || pySmoke.error}`)

      if (existsSync(unpackedWorker)) {
        const officeEntry = join(resourcesDir, toolchainRel, `bin/cogent-office${ext}`)
        const officeSmoke = spawnSync(officeEntry, ['capabilities'], { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
        if (officeSmoke.status !== 0 || !officeSmoke.stdout.includes('"ok":true')) {
          problems.push(`随包 cogent-office 能力探针失败：${officeSmoke.stderr || officeSmoke.stdout || officeSmoke.error}`)
        }
      }

      const canvas = spawnSync(node, ['-e', 'const c=require(process.argv[1]);if(c.createCanvas(1,1).toBuffer("image/png").length<8)process.exit(1)', pluginRoot ? join(pluginRoot, 'node_modules/@napi-rs/canvas') : join(resourcesDir, 'app.asar.unpacked/node_modules/@napi-rs/canvas')], { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
      if (canvas.status !== 0) problems.push(`随包 canvas 原生入口失败：${canvas.stderr || canvas.error}`)
    }
  }

  problems.push(...findDeclarationLeaks(pluginRoot ? join(pluginRoot, 'node_modules') : join(resourcesDir, 'app.asar.unpacked/node_modules')))
  if (process.platform === 'linux' && targetPlatformKey.startsWith('linux-')) auditElfAbi(resourcesDir)
  if (problems.length > 0) throw new Error(problems.join('\n'))
}

function compareVersionTuple(left, right) {
  const a = left.split('.').map(Number), b = right.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** 解析 `readelf -V` 中的 GLIBC 版本需求：兼容两段（GLIBC_2.28）与三段基线（GLIBC_2.2.5 / GLIBC_2.3.4）。 */
export function parseGlibcRequirements(readelfOutput, ceiling = '2.28') {
  const symbols = [...new Set([...String(readelfOutput).matchAll(/Name: (GLIBC_[A-Za-z0-9_.]+)/g)].map(match => match[1]))]
  const versions = symbols.filter(name => /^GLIBC_\d+\.\d+(?:\.\d+)?$/.test(name)).map(name => name.slice(6))
  const unknown = symbols.filter(name => !/^GLIBC_\d+\.\d+(?:\.\d+)?$/.test(name))
  const exceeded = versions.filter(version => compareVersionTuple(version, ceiling) > 0).map(version => `GLIBC_${version}`)
  return { versions, exceeded, unknown }
}

/** 在目标 Linux 机检查实际 ELF 的版本需求，Windows 上不伪造 ABI 验收。 */
export function auditElfAbi(root, ceiling = '2.28') {
  if (process.platform !== 'linux') throw new Error('ELF ABI 门禁必须在 Linux 上运行')
  const rows = [], failures = []
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) { walk(file); continue }
      if (!entry.isFile()) continue
      const fd = openSync(file, 'r'), magic = Buffer.alloc(4)
      try { readSync(fd, magic, 0, 4, 0) } finally { closeSync(fd) }
      if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) continue
      const probe = spawnSync('readelf', ['-V', file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
      if (probe.status !== 0) throw new Error(`readelf 失败：${file}: ${probe.error ?? probe.stderr}`)
      const { versions, exceeded, unknown } = parseGlibcRequirements(probe.stdout, ceiling)
      const rel = relative(root, file)
      rows.push({ file: rel, versions, unknown })
      const bad = [...exceeded, ...unknown]
      if (bad.length > 0) failures.push(`${rel} (${bad.join(', ')})`)
    }
  }
  walk(root)
  if (rows.length === 0 || failures.length > 0) throw new Error(`GLIBC <= ${ceiling} 验收失败：${failures.join(', ') || '未发现 ELF'}`)
  console.log(JSON.stringify({ ceiling, elfFiles: rows.length, rows }))
  return rows
}

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex') }
function safePath(name) { return !name.split('/').includes('..') && !name.includes(':') && !name.startsWith('/') && !name.includes('\\') }
/** TypeScript 声明与 @types 不得进入 unpacked 闭包。 */
export function findDeclarationLeaks(nodeModulesDir) {
  const leaks = []
  if (!existsSync(nodeModulesDir)) return leaks
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '@types') { leaks.push(relative(nodeModulesDir, full).replaceAll('\\', '/')); continue }
        walk(full)
      } else if (/\.(?:d\.[cm]?ts)$/i.test(entry.name)) {
        leaks.push(relative(nodeModulesDir, full).replaceAll('\\', '/'))
      }
    }
  }
  walk(nodeModulesDir)
  return leaks.length === 0 ? [] : [`app.asar.unpacked/node_modules 泄漏 TypeScript 声明（${leaks.length} 处）: ${leaks.slice(0, 5).join(', ')}`]
}
function verifyFiles(root, relativeRoot, files, problems) {
  for (const [name, item] of Object.entries(files)) {
    if (!safePath(name)) { problems.push(`资产路径非法：${name}`); continue }
    const file = join(root, relativeRoot, name), expected = typeof item === 'string' ? item : item.sha256
    if (!existsSync(file) || digest(readFileSync(file)) !== expected) problems.push(`资产缺失或摘要不符：${relativeRoot}/${name}`)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv[2]) {
  if (process.argv[2] === '--abi') auditElfAbi(process.argv[3])
  else auditOfficeBundle(process.argv[2], process.argv[3])
}
