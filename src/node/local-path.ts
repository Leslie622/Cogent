/** 本机原生路径准入：先拒绝远程/设备路径，再逐段检查链接；不将原生文件名当 URI 解码。不是来源授权或 OS 沙箱。 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { posix, resolve, win32 } from 'node:path'
import type { FileKind } from '../shared/files'

const windowsDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/i
const apiFor = (platform: NodeJS.Platform) => platform === 'win32' ? win32 : posix
const executableExtensions = new Set(['.exe', '.com', '.msi', '.msp', '.bat', '.cmd', '.lnk', '.url', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.mts', '.cts', '.wsf', '.wsh', '.hta', '.scr', '.pif', '.cpl', '.reg', '.chm', '.application', '.appref-ms', '.py', '.pyw', '.sh', '.bash', '.desktop', '.appimage', '.run', '.command'])
const archiveExtensions = new Set(['.zip', '.gz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.tgz', '.tbz2', '.zst'])

/** 文件预览的“系统打开”只交付文档/媒体或归档；执行文件与快捷方式不能借这条出口启动。编辑器选择是独立原生操作。 */
export function assertSystemOpenAllowed(path: string, kind: FileKind): void {
  if (kind === 'directory') return
  const extension = win32.extname(path).toLowerCase()
  if (extension === '' || executableExtensions.has(extension)) throw new Error('不能通过文件预览执行程序、脚本或快捷方式')
  if (kind === 'other' && !archiveExtensions.has(extension)) throw new Error('该文件类型不支持系统打开，可另存后手动处理')
}

function rejectRemoteOrDevice(path: string): void {
  if (/^[\\/]{2}|^[\\/]\?\?[\\/]|^[\\/](?:Device|GLOBAL\?\?)[\\/]/i.test(path)) {
    throw new Error('不允许网络共享或设备命名空间路径')
  }
}

export function assertLocalPath(path: string, platform: NodeJS.Platform = process.platform): void {
  if (path.length === 0 || path.length > 32768 || path.includes('\0')) throw new Error('本地路径为空、过长或含空字符')
  rejectRemoteOrDevice(path)
  const api = apiFor(platform)
  if (!api.isAbsolute(path) || (platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error('需要完整的本机绝对路径')
  }
  if (platform !== 'win32') return
  for (const part of path.slice(3).split(/[\\/]/)) {
    if (part.includes(':')) throw new Error('不允许 Windows 备用数据流路径')
    if (windowsDevice.test(part.split('.')[0].trimEnd())) throw new Error('不允许 Windows 设备文件名')
  }
}

function linkDestination(path: string, target: string, suffix: string[]): string {
  // readlink 可返回本机 NT 前缀；只收窄 OS 返回的盘符前缀，原始 IPC 参数不享有此转换。
  const local = process.platform === 'win32' ? target.replace(/^(?:\\\\\?\\|\\\?\?\\)(?=[a-z]:[\\/])/i, '') : target
  rejectRemoteOrDevice(local)
  if (process.platform === 'win32' && /^[a-z]:(?![\\/])/i.test(local)) throw new Error('链接目标不是完整路径')
  const api = apiFor(process.platform)
  const next = api.resolve(api.dirname(path), local, ...suffix)
  assertLocalPath(next)
  return next
}

/** 每次只对已核过父段的下一段执行 lstat，避免直接 realpath 跟随网络链接。仍保留纯 Node 的重解析点竞态限制。 */
export async function localRealpath(path: string, assertAllowed?: (path: string) => void): Promise<string> {
  assertLocalPath(path)
  assertAllowed?.(path)
  const api = apiFor(process.platform)
  let pending = api.normalize(path)
  for (let links = 0; links <= 40; links++) {
    const root = api.parse(pending).root
    const parts = pending.slice(root.length).split(api.sep).filter(Boolean)
    let cursor = root
    let redirected = false
    for (let index = 0; index < parts.length; index++) {
      cursor = api.join(cursor, parts[index])
      if (!(await lstat(cursor)).isSymbolicLink()) continue
      pending = linkDestination(cursor, await readlink(cursor), parts.slice(index + 1))
      assertAllowed?.(pending)
      redirected = true
      break
    }
    if (redirected) continue
    const result = await realpath(pending)
    assertLocalPath(result)
    assertAllowed?.(result)
    return result
  }
  throw new Error('文件链接层级过深或形成循环')
}

/** 同步目录引用合同使用同一准入及链接规则，不把 submit 的同步受理改成异步。 */
export function localRealpathSync(path: string, assertAllowed?: (path: string) => void): string {
  assertLocalPath(path)
  assertAllowed?.(path)
  const api = apiFor(process.platform)
  let pending = api.normalize(path)
  for (let links = 0; links <= 40; links++) {
    const root = api.parse(pending).root
    const parts = pending.slice(root.length).split(api.sep).filter(Boolean)
    let cursor = root
    let redirected = false
    for (let index = 0; index < parts.length; index++) {
      cursor = api.join(cursor, parts[index])
      if (!lstatSync(cursor).isSymbolicLink()) continue
      pending = linkDestination(cursor, readlinkSync(cursor), parts.slice(index + 1))
      assertAllowed?.(pending)
      redirected = true
      break
    }
    if (redirected) continue
    const result = realpathSync.native(pending)
    assertLocalPath(result)
    assertAllowed?.(result)
    return result
  }
  throw new Error('文件链接层级过深或形成循环')
}

/** 安全取物理真实路径（保留操作系统原始大小写，用于持久化路径展示与契约记录）。 */
export function nativeRealpath(targetPath: string): string {
  try {
    return realpathSync.native(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/** 用于 Map/Set 去重与路径包含判定的规范键（Windows 统一小写）。 */
export function canonicalRealpath(targetPath: string): string {
  const real = nativeRealpath(targetPath)
  return process.platform === 'win32' ? real.toLowerCase() : real
}
