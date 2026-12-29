/** 按实际工具平台解析目标，拒绝把异平台绝对路径悄悄映射到本机同名文件。 */
import { posix, win32 } from 'node:path'
import { homedir } from 'node:os'
import { lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FileContext, FileReference } from '../../../shared/files'
import { parseFileTarget } from '../../../shared/file-target'

export function resolveFileTarget(
  raw: string,
  context: Pick<FileContext, 'cwd' | 'platform'>,
  home: string
) {
  const target = parseFileTarget(raw)
  if (target === undefined) throw new Error('不是有效的本地文件目标')
  const windows = context.platform === 'win32'
  let path = target.path
  if (/^file:\/\//i.test(path)) {
    // 不再调用 fileURLToPath，避免文件名中的百分号发生第二次语义解码。
    const tail = path.slice(7)
    if (tail.startsWith('/')) path = windows ? tail.replace(/^\/(?=[a-z]:)/i, '') : tail
    else if (tail.startsWith('localhost/')) path = '/' + tail.slice(10)
    else {
      if (!windows) throw new Error('当前平台不支持 Windows 网络共享路径')
      path = '\\\\' + tail.replaceAll('/', '\\')
    }
  }
  if (/^\/[a-z]:[\\/]/i.test(path)) {
    if (!windows) throw new Error('文件路径属于另一种操作系统')
    path = path.slice(1)
  }
  if (windows ? path.startsWith('/') && !/^\/[a-z]:/i.test(path) : /^[a-z]:[\\/]|^\\/i.test(path))
    throw new Error('文件路径属于另一种操作系统')
  if (path === '~' || /^[~][\\/]/.test(path))
    path = (windows ? win32 : posix).join(home, path.slice(2))
  return { ...target, path: (windows ? win32 : posix).resolve(context.cwd, path) }
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g
const NARROW_NO_BREAK_SPACE = '\u202F'

function pathVariants(filePath: string): string[] {
  const decomposed = filePath.normalize('NFD')
  return [
    filePath,
    filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    decomposed,
    filePath.replace(/'/g, '\u2019'),
    decomposed.replace(/'/g, '\u2019')
  ]
}

function pathForms(path: string): string[] {
  return [...pathVariants(path), ...pathVariants(path.replace(UNICODE_SPACES, ' '))]
}

function urlForms(href: string): string[] {
  let url: URL
  let names: string[][]
  try {
    url = new URL(href)
    names = url.pathname.split('/').map((name) => pathForms(decodeURIComponent(name)))
  } catch {
    return []
  }
  const changed = new Set<string>()
  for (let form = 1; form < names[0].length; form++) {
    if (names.every((name) => name[form] === name[0])) continue
    const varied = new URL(url)
    varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ':')).join('/')
    changed.add(varied.href)
  }
  return [...changed]
}

function isAbsenceError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/** 文件工具走 pi 的命令行路径约定，审批和产物引用共用这份解析。 */
export function resolveToolFilePath(raw: string, context: Pick<FileContext, 'cwd' | 'platform'>): string {
  // pi 1.12.0 保留前导 @ 与原始 Unicode 空格；不做有损清洗，避免审批目标与实际 I/O 分叉。
  let input = raw
  if (context.platform === 'win32' && !input.includes('\\')) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(input)
    if (drive !== null) input = `${drive[1].toUpperCase()}:/${drive.at(2) ?? ''}`
  }
  // 工具参数是字面路径，不能借 Markdown URI 解析器处理；否则 POSIX 的合法冒号文件名会被误当协议。
  const pathApi = context.platform === 'win32' ? win32 : posix
  if (input === '~') input = homedir()
  else if (input.startsWith('~/') || (context.platform === 'win32' && input.startsWith('~\\')))
    input = pathApi.join(homedir(), input.slice(2))
  else if (/^file:\/\//i.test(input)) {
    // pi 1.12.0 只识别小写 scheme；不能由审批解析 URI、执行却把它当相对文件名。
    if (!input.startsWith('file://')) throw new Error('文件工具仅支持小写 file:// URI')
    input = fileURLToPath(input)
  }
  return pathApi.resolve(context.cwd, input)
}

/** 对齐 pi 1.12.0 readCandidates：原拼写 → macOS 变体 → 仅输入拼写 Unicode 空格转普通空格变体。 */
export function resolveToolFileCandidates(
  raw: string,
  context: Pick<FileContext, 'cwd' | 'platform'>
): string[] {
  const spellings = raw.startsWith('file://') ? [raw, ...urlForms(raw)] : pathForms(raw)
  const candidates = new Set<string>()
  for (const spelling of spellings) {
    candidates.add(resolveToolFilePath(spelling, context))
  }
  return [...candidates]
}

export interface ToolFileEntryResolution {
  path: string
  status: 'present' | 'missing' | 'error'
  fallback: boolean
}

/** 对齐 pi 1.12.0 resolveReadPath：按候选顺序用 lstatSync 查真实条目，非 ENOENT 错误即停。 */
export function resolveExistingToolFileEntry(
  raw: string,
  context: Pick<FileContext, 'cwd' | 'platform'>
): ToolFileEntryResolution {
  const candidates = resolveToolFileCandidates(raw, context)
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]
    try {
      lstatSync(candidate)
      return { path: candidate, status: 'present', fallback: index > 0 }
    } catch (error) {
      if (!isAbsenceError(error)) {
        return { path: candidate, status: 'error', fallback: index > 0 }
      }
    }
  }
  return { path: candidates[0], status: 'missing', fallback: false }
}

/** read/edit 走候选解析，write 严格按原拼写解析。 */
export function resolveToolFilePathForOperation(
  toolName: string,
  raw: string,
  context: Pick<FileContext, 'cwd' | 'platform'>
): string {
  return toolName === 'read' || toolName === 'edit'
    ? resolveExistingToolFileEntry(raw, context).path
    : resolveToolFilePath(raw, context)
}

/** 只收明确单文件工具的结构参数；成功结果才把目标交给正文词表。 */
export function toolFileReferences(
  name: string,
  args: Record<string, unknown>,
  context: FileContext
): FileReference[] {
  if (!['read', 'write', 'edit'].includes(name) || typeof args.path !== 'string') return []
  return [{ path: resolveToolFilePathForOperation(name, args.path, context), turnId: context.turnId }]
}
