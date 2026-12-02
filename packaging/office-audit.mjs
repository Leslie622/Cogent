/** 办公分发硬门禁；可在 afterPack 和目标 Linux 宿主机运行。 */
import { existsSync, readFileSync, readdirSync, openSync, readSync, closeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FALLBACK_COMMANDS, PORTABLE_GIT_REQUIRED_FILES, packageVersions, sourceClosureProblems } from '../scripts/toolchain/portable-git.mjs'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../..')

function readExpectedLock() {
  const lockFile = join(REPO_ROOT, 'scripts/toolchain.lock.json')
  if (!existsSync(lockFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8'))
    return parsed?.version === 2 ? parsed : null
  } catch {
    return null
  }
}

export function auditOfficeBundle(resourcesDir, targetPlatformKey) {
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
    for (const name of PORTABLE_GIT_REQUIRED_FILES) requireFile(`${toolchainRel}/bash/${name}`)
    requireFile(`${toolchainRel}/bash/COGENT-NOTICE.txt`)
    requireFile(`${toolchainRel}/bash/sources/index.json`)
    const sourceIndex = join(resourcesDir, toolchainRel, 'bash/sources/index.json')
    const packageFile = join(resourcesDir, toolchainRel, 'bash/etc/package-versions.txt')
    if (existsSync(sourceIndex) && existsSync(packageFile)) {
      const index = JSON.parse(readFileSync(sourceIndex, 'utf8'))
      const expectedSourcesPath = join(REPO_ROOT, 'scripts/toolchain/portable-git-sources.lock.json')
      if (!existsSync(expectedSourcesPath)) {
        problems.push('发行审计缺少维护者锁定的 PortableGit 对应源码索引')
      } else {
        const expectedSources = JSON.parse(readFileSync(expectedSourcesPath, 'utf8'))
        if (index.release !== expectedSources.release || JSON.stringify(index.packages) !== JSON.stringify(expectedSources.packages)) {
          problems.push('PortableGit 对应源码索引与维护者钉板不符')
        }
      }
      const actualPackages = packageVersions(readFileSync(packageFile, 'utf8'))
      problems.push(...sourceClosureProblems(index, actualPackages, name => safePath(name) && existsSync(join(resourcesDir, toolchainRel, 'bash/sources', name))))
      for (const item of (index.packages ?? []).flatMap(item => [item, ...(item.extraSources ?? [])])) {
        if (!item.archive || !safePath(item.archive)) continue
        const file = join(resourcesDir, toolchainRel, 'bash/sources', item.archive)
        if (existsSync(file) && digest(readFileSync(file)) !== item.sha256) problems.push(`PortableGit 对应源码摘要不符：${item.archive}`)
      }
      if (!index.complete || index.release !== expectedLock?.shell?.targets?.['win-x64']?.release) {
        problems.push('PortableGit 对应源码闭包尚未收齐或与锁定发行版本不符，禁止发布')
      }
    }
  }

  const toolbox = join(resourcesDir, toolchainRel, 'runtime.json')
  if (existsSync(toolbox)) {
    const manifest = JSON.parse(readFileSync(toolbox, 'utf8'))
    const expectedNodeVersion = expectedLock?.node?.version ?? manifest.nodeVersion
    const expectedNodePkgs = expectedLock ? expectedLock.node.packages.map(p => p.name) : ['docx', 'pptxgenjs', 'exceljs', 'pdf-lib']
    for (const name of expectedNodePkgs) {
      if (!manifest.nodePackages?.[name]) problems.push(`Node 工具箱缺少 ${name}`)
    }
    if (!manifest.pythonVersion) problems.push('随包工具链缺少完整 Python 运行时声明')
    if (isWin && (manifest.shell?.sha256 !== expectedLock?.shell?.targets?.['win-x64']?.sha256 || !manifest.shell?.sourceComplete)) {
      problems.push('随包 Bash 来源摘要或源码闭包声明不符')
    }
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
      const unpackedWorker = join(resourcesDir, 'app.asar.unpacked/out/main/office-worker.js')
      if (existsSync(unpackedWorker)) env.COGENT_OFFICE_WORKER = unpackedWorker
      delete env.ELECTRON_RUN_AS_NODE
      if (isWin) {
        const toolchainRoot = join(resourcesDir, toolchainRel)
        const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
        env[pathKey] = [join(toolchainRoot, 'bin'), join(toolchainRoot, 'fallback-bin'), join(toolchainRoot, 'bash/usr/bin'), join(toolchainRoot, 'bash/ucrt64/bin'), join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')].join(';')
        delete env.BASH_ENV
        delete env.ENV
        const bash = spawnSync(join(toolchainRoot, 'bash/usr/bin/bash.exe'), ['--noprofile', '--norc', '-c', 'set -eu; test "$(printf "b\\na\\n" | sort | head -n 1)" = a; find . -maxdepth 0 -type d >/dev/null; python3 -c "import docx, pypdf"; node --version'], {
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

      const canvas = spawnSync(node, ['-e', 'const c=require(process.argv[1]);if(c.createCanvas(1,1).toBuffer("image/png").length<8)process.exit(1)', join(resourcesDir, 'app.asar.unpacked/node_modules/@napi-rs/canvas')], { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
      if (canvas.status !== 0) problems.push(`随包 canvas 原生入口失败：${canvas.stderr || canvas.error}`)
    }
  }

  const nativePackage = `@deepseek-ai/libreoffice-kit-${targetPlatformKey === 'win32-x64' ? targetPlatformKey : `${targetPlatformKey}-glibc`}`
  const nativeRoot = `app.asar.unpacked/node_modules/${nativePackage}`
  for (const file of ['prebuilds.json', 'licenses/LibreOffice-MPL-2.0.txt', 'licenses/LibreOffice-third-party.html', 'sources']) requireFile(`${nativeRoot}/${file}`)
  const prebuilds = join(resourcesDir, nativeRoot, 'prebuilds.json')
  if (existsSync(prebuilds)) verifyFiles(resourcesDir, nativeRoot, JSON.parse(readFileSync(prebuilds, 'utf8')).files, problems)
  if (process.platform === 'linux' && targetPlatformKey.startsWith('linux-')) auditElfAbi(resourcesDir)
  if (problems.length > 0) throw new Error(problems.join('\n'))
}

/** 在目标 Linux 机检查实际 ELF 的版本需求，Windows 上不伪造 ABI 验收。 */
export function auditElfAbi(root, ceiling = '2.28') {
  if (process.platform !== 'linux') throw new Error('ELF ABI 门禁必须在 Linux 上运行')
  const rows = [], failures = []
  const newer = version => { const a = version.split('.').map(Number), b = ceiling.split('.').map(Number); return a[0] > b[0] || a[0] === b[0] && a[1] > b[1] }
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
      const symbols = [...new Set([...probe.stdout.matchAll(/Name: (GLIBC_[A-Za-z0-9_.]+)/g)].map(match => match[1]))]
      const versions = symbols.filter(name => /^GLIBC_\d+\.\d+$/.test(name)).map(name => name.slice(6))
      const unknown = symbols.filter(name => !/^GLIBC_\d+\.\d+$/.test(name))
      rows.push({ file: relative(root, file), versions, unknown })
      if (versions.some(newer) || unknown.length > 0) failures.push(relative(root, file))
    }
  }
  walk(root)
  if (rows.length === 0 || failures.length > 0) throw new Error(`GLIBC <= ${ceiling} 验收失败：${failures.join(', ') || '未发现 ELF'}`)
  console.log(JSON.stringify({ ceiling, elfFiles: rows.length, rows }))
  return rows
}

function digest(bytes) { return createHash('sha256').update(bytes).digest('hex') }
function safePath(name) { return !name.split('/').includes('..') && !name.includes(':') && !name.startsWith('/') && !name.includes('\\') }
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
