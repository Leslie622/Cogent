/** 办公复用身份：实读 worker/依赖/随包字体闭包摘要，大二进制按纳秒 stat 记忆防每单重复读盘，小文件每单实算不误命中。 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileDigest } from '../../../../node/file-digest'
import { libreOfficeFontAliasesDigest } from '../engines/full-office'
import type { OfficeJobResult } from '../engine'

const DEPENDENCIES = ['exceljs', 'fflate', '@xmldom/xmldom', 'pdfjs-dist', '@napi-rs/canvas']
const LARGE_FILE_THRESHOLD = 64 * 1024
interface CachedDigest { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; sha256: string }
const largeDigestCache = new Map<string, CachedDigest>()

async function smartFileDigest(path: string, maxBytes: number, signal: AbortSignal): Promise<string> {
  const realPath = resolve(path)
  const info = await stat(realPath, { bigint: true })
  if (!info.isFile()) throw new Error(`非常规文件：${path}`)
  if (info.size > BigInt(LARGE_FILE_THRESHOLD)) {
    const cached = largeDigestCache.get(realPath)
    if (cached !== undefined && cached.size === info.size && cached.mtimeNs === info.mtimeNs && cached.ctimeNs === info.ctimeNs && cached.ino === info.ino) {
      return cached.sha256
    }
    const { sha256 } = await fileDigest(realPath, maxBytes, signal)
    if (largeDigestCache.size >= 128) largeDigestCache.delete(largeDigestCache.keys().next().value!)
    largeDigestCache.set(realPath, { size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino, sha256 })
    return sha256
  }
  return (await fileDigest(realPath, maxBytes, signal)).sha256
}

async function packageIdentity(require: NodeRequire, name: string, signal: AbortSignal): Promise<string> {
  let entry: string
  try { entry = require.resolve(`${name}/package.json`) }
  catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    try { entry = require.resolve(name) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return 'unavailable'; throw error }
    let directory = dirname(entry)
    for (;;) {
      try {
        const candidate = join(directory, 'package.json')
        const data = JSON.parse(await readFile(candidate, { encoding: 'utf8', signal })) as { name?: string }
        if (data.name === name) { entry = candidate; break }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const parent = dirname(directory)
      if (parent === directory) throw new Error(`无法定位办公依赖版本：${name}`)
      directory = parent
    }
  }
  return smartFileDigest(entry, 1_048_576, signal)
}

async function bundledFontsDigest(fontsDirRaw: string | undefined, signal: AbortSignal): Promise<string | undefined> {
  const fontsDir = fontsDirRaw?.trim()
  if (!fontsDir) return undefined
  let entries
  try { entries = await readdir(fontsDir, { withFileTypes: true }) }
  catch { return undefined }
  const files = entries.filter(entry => entry.isFile() && !entry.name.startsWith('.')).map(entry => entry.name).sort()
  if (files.length === 0) return undefined
  const pairs: Array<[string, string]> = []
  for (const name of files) {
    pairs.push([name, await smartFileDigest(join(fontsDir, name), 64 * 1024 * 1024, signal)])
  }
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex')
}

export interface OfficeCacheIdentityResult {
  key: string
  bundledFontsIdentity?: string
}

export async function officeCacheIdentity(options: { workerPath: string; nodeBin?: string }, env: Record<string, string>, signal: AbortSignal): Promise<OfficeCacheIdentityResult | undefined> {
  if (options.nodeBin !== undefined && resolve(options.nodeBin) !== resolve(process.execPath)) return undefined
  try {
    const workerSha = await smartFileDigest(options.workerPath, 32 * 1024 * 1024, signal)
    const workerRequire = createRequire(resolve(options.workerPath))
    const dependencies: Array<[string, string]> = []
    for (const name of DEPENDENCIES) dependencies.push([name, await packageIdentity(workerRequire, name, signal)])
    if (Object.hasOwn(env, 'COGENT_TYPST')) dependencies.push(['typst', await smartFileDigest(env.COGENT_TYPST, 128 * 1024 * 1024, signal)])
    if (Object.hasOwn(env, 'COGENT_LIBREOFFICE_ROOT')) dependencies.push(['libreoffice', await smartFileDigest(join(env.COGENT_LIBREOFFICE_ROOT, 'program', process.platform === 'win32' ? 'version.ini' : 'versionrc'), 1_048_576, signal)])
    const fontsIdentity = await bundledFontsDigest(env.COGENT_OFFICE_FONTS_DIR, signal)
    const key = createHash('sha256').update(JSON.stringify({
      adapter: 'office-runtime-owner/2',
      worker: workerSha,
      node: process.versions,
      platform: process.platform,
      arch: process.arch,
      dependencies,
      fontAliases: libreOfficeFontAliasesDigest(),
      bundledFonts: fontsIdentity ?? null,
      environment: Object.entries(env).sort(([a], [b]) => a.localeCompare(b))
    })).digest('hex')
    return { key, ...(fontsIdentity !== undefined && { bundledFontsIdentity: fontsIdentity }) }
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

export function resolveOfficeCacheMeta(op: string, result: OfficeJobResult, fontsIdentity: string | undefined): { fontIdentity?: string; cacheable: boolean } {
  const inspection = result.details?.inspection as { calculationEvidence?: unknown } | undefined
  if (result.backend === 'javascript') {
    if (op === 'render') {
      return fontsIdentity === undefined ? { cacheable: false } : { fontIdentity: `bundled:${fontsIdentity}`, cacheable: true }
    }
    const ok = inspection?.calculationEvidence === undefined && (op === 'inspect' || op === 'convert')
    return ok ? { fontIdentity: 'not-used', cacheable: true } : { cacheable: false }
  }
  if (result.backend === 'typst') {
    return op === 'convert' && fontsIdentity !== undefined ? { fontIdentity: `bundled:${fontsIdentity}`, cacheable: true } : { cacheable: false }
  }
  if (result.backend === 'libreoffice-uno') {
    const allowed = op === 'convert' || op === 'render' || op === 'recalculate' || op === 'update_fields'
    return allowed && fontsIdentity !== undefined ? { fontIdentity: `bundled:${fontsIdentity}`, cacheable: true } : { cacheable: false }
  }
  return { cacheable: false }
}

/** 保持兼容导出供轻量静态核查使用。 */
export function canCacheOfficeResult(op: string, result: OfficeJobResult, fontsIdentity?: string): boolean {
  return resolveOfficeCacheMeta(op, result, fontsIdentity).cacheable
}
