/** 办公分发硬门禁；可在 afterPack 和目标 Linux 宿主机运行。 */
import { existsSync, readFileSync, readdirSync, openSync, readSync, closeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
export function auditOfficeBundle(resourcesDir, targetPlatformKey) {
  resourcesDir = resolve(resourcesDir)
  const problems = []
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
  requireFile(`runtime/toolchain/${target}/runtime.json`)
  const toolbox = join(resourcesDir, `runtime/toolchain/${target}/runtime.json`)
  if (existsSync(toolbox)) {
    const manifest = JSON.parse(readFileSync(toolbox, 'utf8'))
    for (const name of ['docx', 'pptxgenjs', 'exceljs', 'pdf-lib']) if (!manifest.nodePackages[name]) problems.push(`Node 工具箱缺少 ${name}`)
    verifyFiles(resourcesDir, `runtime/toolchain/${target}`, manifest.files, problems)
    if (manifest.nodeVersion !== '22.23.5' || manifest.target !== target) problems.push('工具链平台或 Node 钉板不符')
    const node = join(resourcesDir, `runtime/${target}/bin/${target.startsWith('win') ? 'node.exe' : 'node'}`)
    if (existsSync(node) && ((process.platform === 'win32') === target.startsWith('win')) && target.endsWith(process.arch)) {
      const version = spawnSync(node, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
      if (version.status !== 0 || version.stdout.trim() !== 'v22.23.5') problems.push('随包 Node 冷启动失败或版本不符')
      const entry = join(resourcesDir, `runtime/toolchain/${target}/bin/cogent-node${target.startsWith('win') ? '.exe' : ''}`)
      const env = { ...process.env, COGENT_NODE: node }
      delete env.ELECTRON_RUN_AS_NODE
      for (const args of [['-e', "require('docx');require('exceljs');require('pptxgenjs')"], ['--input-type=module', '-e', "import 'docx';import 'exceljs';import 'pptxgenjs'"]]) {
        const smoke = spawnSync(entry, args, { cwd: resourcesDir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
        if (smoke.status !== 0) problems.push(`随包 Node 工具箱 CJS/ESM 冒烟失败：${smoke.stderr || smoke.error}`)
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
