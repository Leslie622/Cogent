/** 完整办公引擎装配：官方固定摘要的 Typst 与 LibreOffice（含匹配 ABI 的私有 Python/PyUNO）。 */
import { spawnSync } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { unzipSync } from 'fflate'

function run(command, args) {
  const result = spawnSync(command, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`办公引擎解包失败：${command} (${result.status}) ${result.stderr ?? ''}`)
  return result.stdout
}
function safeEntry(name) {
  return !name.startsWith('/') && !name.includes('\\') && !name.includes(':') && !name.split('/').includes('..')
}
async function unpackZip(archive, output) {
  for (const [name, bytes] of Object.entries(unzipSync(await readFile(archive)))) {
    if (!safeEntry(name)) throw new Error(`引擎归档路径非法：${name}`)
    const path = join(output, name)
    if (name.endsWith('/')) await mkdir(path, { recursive: true })
    else { await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes) }
  }
}
/** Debian ar 只提取其 data 成员；不执行 maintainer 安装脚本，不触及系统目录。 */
export function debData(bytes) {
  if (bytes.subarray(0, 8).toString() !== '!<arch>\n') throw new Error('LibreOffice DEB 不是 ar 归档')
  for (let offset = 8; offset + 60 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 60)
    const name = header.subarray(0, 16).toString().trim().replace(/\/$/, '')
    const size = Number(header.subarray(48, 58).toString().trim())
    if (!Number.isSafeInteger(size) || size < 0 || offset + 60 + size > bytes.length || header.subarray(58).toString() !== '`\n') throw new Error('LibreOffice DEB 成员损坏')
    if (/^data\.tar\.(xz|gz|zst)$/.test(name)) return { name, bytes: bytes.subarray(offset + 60, offset + 60 + size) }
    offset += 60 + size + size % 2
  }
  throw new Error('LibreOffice DEB 缺少 data 成员')
}
function checkTar(tarBin, archive) {
  for (const raw of run(tarBin, ['-tf', archive]).split(/\r?\n/).filter(Boolean)) {
    if (!safeEntry(raw.replace(/^\.\//, ''))) throw new Error(`引擎归档路径非法：${raw}`)
  }
}
const KEEP_LOCALES = new Set(['common', 'en-US', 'en_US', 'en-GB', 'en_GB', 'zh-CN', 'zh_CN'])
export const HEADLESS_LIBREOFFICE_PRUNED = [
  'Fonts',
  'help',
  'readmes',
  'CREDITS.fodt',
  'program/shlxthdl',
  'share/extensions',
  'share/gallery',
  'share/template',
  'share/wizards',
  'share/basic',
  'share/autotext',
  'share/config/wizard'
]

/** 无头办公只需过滤器、PyUNO与核心排版注册表；剔除57国拼写词典、百国UI语言包与桌面图标/示例，保留合规许可与version文件。 */
export async function pruneHeadlessLibreOffice(destination) {
  for (const rel of HEADLESS_LIBREOFFICE_PRUNED) {
    const target = join(destination, rel)
    if (existsSync(target)) await rm(target, { recursive: true, force: true })
  }
  const resDir = join(destination, 'program/resource')
  if (existsSync(resDir)) {
    for (const entry of await readdir(resDir)) {
      if (!KEEP_LOCALES.has(entry)) await rm(join(resDir, entry), { recursive: true, force: true })
    }
  }
  const cfgDir = join(destination, 'share/config')
  if (existsSync(cfgDir)) {
    for (const entry of await readdir(cfgDir)) {
      if (/^images_.*\.zip$/i.test(entry)) await rm(join(cfgDir, entry), { force: true })
    }
  }
  const regDir = join(destination, 'share/registry')
  if (existsSync(regDir)) {
    for (const entry of await readdir(regDir)) {
      const match = /^Langpack-(.+)\.xcd$/i.exec(entry)
      if (match && !KEEP_LOCALES.has(match[1])) await rm(join(regDir, entry), { force: true })
    }
    const regRes = join(regDir, 'res')
    if (existsSync(regRes)) {
      for (const entry of await readdir(regRes)) {
        const match = /^(?:registry|fcfg_langpack)_(.+)\.xcd$/i.exec(entry)
        if (match && !KEEP_LOCALES.has(match[1])) await rm(join(regRes, entry), { force: true })
      }
    }
  }
}

export async function assembleOfficeEngines({ lock, target, staging, download, tarBin }) {
  const engines = lock.officeEngines
  if (!engines) throw new Error('锁表缺少 officeEngines')
  const scratch = join(staging, '.office-unpack')
  await mkdir(scratch, { recursive: true })
  const manifest = {}
  try {
    for (const name of ['typst', 'libreoffice']) {
      const item = engines[name], spec = item?.targets?.[target]
      if (!spec) throw new Error(`办公引擎 ${name} 缺少平台 ${target}`)
      if (name === 'libreoffice' && spec.omitted === true) {
        manifest[name] = { omitted: true, reason: spec.omittedReason }
        continue
      }
      const mirrors = Array.isArray(spec.mirrors) ? spec.mirrors.filter(u => /^https:\/\//.test(u) && u.includes(spec.archive)) : []
      const archive = await download(spec.url, spec.sha256, spec.archive, mirrors)
      const directory = join(scratch, name)
      await mkdir(directory, { recursive: true })
      const destination = join(staging, 'engines', name)
      await mkdir(destination, { recursive: true })
      if (name === 'typst') {
        if (spec.format === 'zip') await unpackZip(archive, directory)
        else { checkTar(tarBin, archive); run(tarBin, ['-xf', archive, '-C', directory]) }
        const root = dirname(join(directory, spec.executable))
        await cp(root, destination, { recursive: true, dereference: false })
        if (!target.startsWith('win')) await chmod(join(destination, 'typst'), 0o755)
      } else if (target.startsWith('win')) {
        if (process.platform !== 'win32') throw new Error('Windows LibreOffice MSI 行政解包需要 Windows 构建机')
        // /a 仅展开到隔离 staging，不安装、不注册文件关联、不启动 UI。
        run('msiexec.exe', ['/a', archive, '/qn', `TARGETDIR=${resolve(directory)}`])
        const roots = [directory, ...await readdir(directory, { withFileTypes: true }).then(entries => entries.filter(x => x.isDirectory()).map(x => join(directory, x.name)))]
        const root = roots.find(path => existsSync(join(path, 'program', 'soffice.exe')))
        if (!root) throw new Error('LibreOffice MSI 缺少 program/soffice.exe')
        await cp(root, destination, { recursive: true, filter: path => !path.endsWith('.msi') })
      } else {
        checkTar(tarBin, archive); run(tarBin, ['-xf', archive, '-C', directory])
        const top = (await readdir(directory)).find(name => name.startsWith('LibreOffice_'))
        if (!top) throw new Error('LibreOffice Linux 归档缺少 DEBS')
        const debs = join(directory, top, 'DEBS'), expanded = join(directory, 'expanded')
        await mkdir(expanded, { recursive: true })
        for (const name of (await readdir(debs)).filter(name => name.endsWith('.deb')).sort()) {
          const data = debData(await readFile(join(debs, name)))
          const member = join(directory, data.name)
          await writeFile(member, data.bytes)
          checkTar(tarBin, member); run(tarBin, ['-xf', member, '-C', expanded])
        }
        const opt = join(expanded, 'opt')
        const root = (await readdir(opt)).find(name => /^libreoffice\d/.test(name))
        if (!root) throw new Error('LibreOffice DEBS 缺少可重定位 opt 引擎')
        await cp(join(opt, root), destination, { recursive: true, dereference: false })
      }
      if (name === 'libreoffice') await pruneHeadlessLibreOffice(destination)
      manifest[name] = { version: spec.version ?? item.version, archiveSha256: spec.sha256, directory: `engines/${name}` }
    }
    if (!manifest.libreoffice?.omitted) {
      const program = join(staging, 'engines', 'libreoffice', 'program')
      for (const file of [target.startsWith('win') ? 'soffice.exe' : 'soffice', target.startsWith('win') ? 'python.exe' : 'python', 'uno.py']) {
        if (!existsSync(join(program, file))) throw new Error(`完整 LibreOffice 缺少 ${file}`)
      }
    }
    return manifest
  } finally {
    const checked = resolve(scratch)
    if (!checked.startsWith(resolve(staging) + sep)) throw new Error('引擎解包清理越界')
    await rm(checked, { recursive: true, force: true })
  }
}
