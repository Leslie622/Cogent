/** 跨 Node/浏览器的 ZIP32 校验与有界解码。sink 必须先写暂存，完整成功后才能发布。 */
import { Inflate, strFromU8, strToU8 } from 'fflate'

export interface ZipLimits {
  compressedBytes: number
  entries: number
  entryBytes: number
  totalBytes: number
}
export interface ZipEntry {
  readonly name: string
  readonly directory: boolean
  readonly compressedBytes: number
  readonly originalBytes: number
  readonly compression: 0 | 8
}
export interface ZipStats {
  entries: number
  totalBytes: number
  /** 已送入解码器的成员压缩负载，不含前置元数据扫描。 */
  compressedBytesRead: number
}
export interface ZipSink {
  onEntry?: (entry: ZipEntry) => void
  onData?: (entry: ZipEntry, chunk: Uint8Array, final: boolean) => void
}
export type ZipErrorCode = 'limit' | 'unsafe-path' | 'duplicate-path' | 'unsupported' | 'corrupt'
export class SafeZipError extends Error {
  override readonly name = 'SafeZipError'
  constructor(readonly code: ZipErrorCode, message: string, readonly stats: Readonly<ZipStats>) { super(message) }
}
interface Member extends ZipEntry {
  offset: number
  dataOffset: number
  crc: number
  flags: number
  rawName: Uint8Array
}
const INPUT_SLICE = 1024
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})
function updateCrc(crc: number, bytes: Uint8Array): number {
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
  return crc >>> 0
}
const checksum = (bytes: Uint8Array): number => (updateCrc(0xffffffff, bytes) ^ 0xffffffff) >>> 0
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, index) => byte === b[index])
type Fail = (code: ZipErrorCode, message: string) => never

function archivePath(raw: string, fail: Fail): string {
  const path = raw.replaceAll('\\', '/')
  if (path === '' || path.startsWith('/') || /^[a-z]:/i.test(path)) fail('unsafe-path', 'ZIP 包含非法路径：' + raw)
  if (path.endsWith('/.')) fail('unsafe-path', 'ZIP 路径末段不能是点目录：' + raw)
  const parts = path.split('/').filter(part => part !== '' && part !== '.')
  if (parts.length === 0 || parts.some(part => part === '..' ||
    /[. ]$|[<>:"|?*\x00-\x1f\x7f]/.test(part) ||
    // Windows 可把 PROGRA~1 指向先前创建的 Program Files；词法去重不能识别这种物理别名。
    /^[^ .]{1,6}~[0-9]+(?:\.[^ .]{1,3})?$/.test(part) ||
    /^(?:con|conin\$|conout\$|prn|aux|nul|clock\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(part.split('.')[0].replace(/[. ]+$/, '')))) fail('unsafe-path', 'ZIP 包含非法路径：' + raw)
  return parts.join('/')
}

/** 全部成员先过检，防止已写出部分文件后才发现包尾的非法路径或重复项。 */
function inspect(bytes: Uint8Array, limits: ZipLimits, stats: ZipStats, fail: Fail): Member[] {
  if ([limits.compressedBytes, limits.entries, limits.entryBytes, limits.totalBytes].some(value => !Number.isSafeInteger(value) || value < 0)) {
    fail('limit', 'ZIP 预算必须是非负安全整数')
  }
  if (bytes.byteLength > limits.compressedBytes) fail('limit', 'ZIP 压缩字节超过预算')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (offset: number): number => view.getUint16(offset, true)
  const u32 = (offset: number): number => view.getUint32(offset, true)
  const span = (offset: number, length: number, end = bytes.length): void => {
    if (offset < 0 || length < 0 || offset + length > end) fail('corrupt', 'ZIP 元数据或压缩负载被截断')
  }
  let end = bytes.length - 22
  for (; end >= Math.max(0, bytes.length - 65557); end--) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length) break
  }
  if (end < Math.max(0, bytes.length - 65557)) fail('corrupt', 'ZIP 中央目录结束记录损坏')
  const count = u16(end + 10), centralSize = u32(end + 12), centralOffset = u32(end + 16)
  if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== count) fail('unsupported', 'ZIP 不支持多卷归档')
  if (count === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff ||
    (end >= 20 && u32(end - 20) === 0x07064b50)) fail('unsupported', 'ZIP 不支持 ZIP64')
  if (count > limits.entries) fail('limit', 'ZIP 条目数超过预算')
  if (centralOffset + centralSize !== end) fail('corrupt', 'ZIP 中央目录范围不一致')
  span(centralOffset, centralSize, end)
  const decode = (raw: Uint8Array, utf8: boolean): string => {
    let name: string
    try { name = strFromU8(raw, !utf8) } catch { return fail('corrupt', 'ZIP 文件名编码损坏') }
    if (utf8 && !sameBytes(strToU8(name), raw)) fail('corrupt', 'ZIP 文件名不是有效 UTF-8')
    return name
  }
  const extras = (offset: number, length: number, rawName: Uint8Array, name: string): void => {
    const last = offset + length
    let unicodePath = false
    while (offset < last) {
      span(offset, 4, last)
      const kind = u16(offset), size = u16(offset + 2)
      offset += 4; span(offset, size, last)
      if (kind === 1) fail('unsupported', 'ZIP 不支持 ZIP64 扩展')
      if (kind === 0x7075) {
        if (unicodePath || size < 5 || bytes[offset] !== 1 || u32(offset + 1) !== checksum(rawName)) fail('corrupt', 'ZIP Unicode 路径扩展损坏')
        unicodePath = true
        if (decode(bytes.subarray(offset + 5, offset + size), true) !== name) fail('unsafe-path', 'ZIP Unicode 路径与文件名不一致')
      }
      offset += size
    }
  }
  const members: Member[] = []
  const seen = new Map<string, boolean>()
  const spellings = new Map<string, string>()
  let declared = 0, at = centralOffset
  for (let index = 0; index < count; index++) {
    span(at, 46, end)
    if (u32(at) !== 0x02014b50) fail('corrupt', 'ZIP 中央目录条目损坏')
    const flags = u16(at + 8), method = u16(at + 10), size = u32(at + 20), original = u32(at + 24)
    const nameLength = u16(at + 28), extraLength = u16(at + 30), commentLength = u16(at + 32)
    const attrs = u32(at + 38), offset = u32(at + 42)
    if (u16(at + 34) !== 0) fail('unsupported', 'ZIP 不支持跨卷成员')
    if (flags & 0x2041) fail('unsupported', 'ZIP 不支持加密条目')
    if (flags & ~0x080e || u16(at + 6) > 20 || (method !== 0 && method !== 8)) fail('unsupported', 'ZIP 压缩方法或标志不受支持')
    if (size === 0xffffffff || original === 0xffffffff || offset === 0xffffffff) fail('unsupported', 'ZIP 不支持 ZIP64 成员')
    const type = (attrs >>> 16) & 0o170000
    if ((type !== 0 && type !== 0o100000 && type !== 0o040000) || (attrs & 0x400) !== 0) fail('unsafe-path', 'ZIP 不支持链接、设备或特殊文件')
    span(at + 46, nameLength + extraLength + commentLength, end)
    const rawName = bytes.subarray(at + 46, at + 46 + nameLength)
    const raw = decode(rawName, (flags & 0x800) !== 0)
    const directory = raw.replaceAll('\\', '/').endsWith('/') || type === 0o040000 || (attrs & 0x10) !== 0
    // 同时合并末尾 sigma、dotless i 等只转小写会漏掉的 Windows 大小写别名；跨平台保守拒绝。
    const name = archivePath(raw, fail), identity = name.toUpperCase()
    if (seen.has(identity)) fail('duplicate-path', 'ZIP 包含重复路径：' + name)
    seen.set(identity, directory)
    const parts = name.split('/')
    for (let length = 1; length <= parts.length; length++) {
      const spelling = parts.slice(0, length).join('/'), key = spelling.toUpperCase(), previous = spellings.get(key)
      if (previous !== undefined && previous !== spelling) fail('duplicate-path', 'ZIP 父路径大小写别名冲突：' + name)
      spellings.set(key, spelling)
    }
    if (directory && (original !== 0 || type === 0o100000)) fail('corrupt', 'ZIP 目录条目的类型或大小不一致')
    if (method === 0 && size !== original) fail('corrupt', 'ZIP STORED 成员大小不一致')
    if (method === 8 && size === 0) fail('corrupt', 'ZIP DEFLATE 成员缺少压缩流')
    if (original > limits.entryBytes) fail('limit', 'ZIP 单文件展开量超过预算')
    declared += original
    if (declared > limits.totalBytes) fail('limit', 'ZIP 声明总展开量超过预算')
    extras(at + 46 + nameLength, extraLength, rawName, raw)
    members.push({ name, directory, compressedBytes: size, originalBytes: original, compression: method, crc: u32(at + 16), offset, dataOffset: 0, flags, rawName })
    at += 46 + nameLength + extraLength + commentLength
  }
  if (at !== end) fail('corrupt', 'ZIP 中央目录条目数或长度不一致')
  for (const member of members) {
    const parts = member.name.toUpperCase().split('/')
    for (let index = 1; index < parts.length; index++) {
      if (seen.get(parts.slice(0, index).join('/')) === false) fail('duplicate-path', 'ZIP 文件与子路径冲突：' + member.name)
    }
  }
  members.sort((a, b) => a.offset - b.offset)
  let expectedOffset = 0
  for (const [index, member] of members.entries()) {
    const local = member.offset, next = members[index + 1]?.offset ?? centralOffset
    if (local !== expectedOffset) fail('corrupt', 'ZIP 成员重叠、遗漏或包含未登记负载')
    span(local, 30, centralOffset)
    if (u32(local) !== 0x04034b50 || u16(local + 4) > 20 || u16(local + 6) !== member.flags || u16(local + 8) !== member.compression) fail('corrupt', 'ZIP 本地头与中央目录不一致')
    const nameLength = u16(local + 26), extraLength = u16(local + 28)
    span(local + 30, nameLength + extraLength, centralOffset)
    if (!sameBytes(bytes.subarray(local + 30, local + 30 + nameLength), member.rawName)) fail('corrupt', 'ZIP 本地文件名与中央目录不一致')
    extras(local + 30 + nameLength, extraLength, member.rawName, decode(member.rawName, (member.flags & 0x800) !== 0))
    const descriptor = (member.flags & 8) !== 0
    for (const [field, actual] of [[14, member.crc], [18, member.compressedBytes], [22, member.originalBytes]]) {
      const value = u32(local + field)
      if (value !== actual && !(descriptor && value === 0)) fail('corrupt', 'ZIP 本地大小或 CRC 与中央目录不一致')
    }
    member.dataOffset = local + 30 + nameLength + extraLength
    const dataEnd = member.dataOffset + member.compressedBytes
    span(member.dataOffset, member.compressedBytes, centralOffset)
    if (descriptor) {
      const length = next - dataEnd, start = dataEnd + (length === 16 ? 4 : 0)
      if ((length !== 12 && length !== 16) || (length === 16 && u32(dataEnd) !== 0x08074b50)) fail('corrupt', 'ZIP data descriptor 范围损坏')
      span(start, 12, centralOffset)
      if (u32(start) !== member.crc || u32(start + 4) !== member.compressedBytes || u32(start + 8) !== member.originalBytes) fail('corrupt', 'ZIP data descriptor 与中央目录不一致')
      expectedOffset = next
    } else expectedOffset = dataEnd
    if (expectedOffset !== next) fail('corrupt', 'ZIP 压缩负载范围不一致')
  }
  if (expectedOffset !== centralOffset) fail('corrupt', 'ZIP 含有未登记的本地成员')
  stats.entries = members.length
  return members
}

/**
 * fflate 0.8.3 不公开 EOF/消费位置；仅此适配触及内部字段。
 * 实读 esm/index.mjs:1171-1201（push 后裁去整字节、s.p 留位偏移），inflt:235-410（s.f && !s.l 为 EOF）。
 * 形状变化一律拒绝，升级依赖必须复核本合同；末字节未用位是合法 padding，整字节余料不是。
 */
function checkInflateEnd(inflater: Inflate, last: boolean, fail: Fail): void {
  const raw = inflater as unknown as { s?: unknown; p?: unknown }
  if (typeof raw.s !== 'object' || raw.s === null || !(raw.p instanceof Uint8Array)) fail('unsupported', 'fflate 0.8.3 解码状态合同不兼容')
  const state = raw.s as { p?: unknown; f?: unknown; l?: unknown }
  if (typeof state.p !== 'number' || !Number.isInteger(state.p) || state.p < 0 || state.p > 7 ||
    (state.f !== undefined && state.f !== 0 && state.f !== 1) ||
    (state.l !== undefined && state.l !== null && !(state.l instanceof Uint16Array))) {
    fail('unsupported', 'fflate 0.8.3 解码状态合同不兼容')
  }
  const eof = state.f === 1 && (state.l === undefined || state.l === null)
  if (eof && (!last || raw.p.length !== (state.p === 0 ? 0 : 1))) fail('corrupt', 'ZIP DEFLATE EOF 后含未消费负载')
  if (last && !eof) fail('corrupt', 'ZIP DEFLATE 缺少完整终止标记')
}

/** 检验所有成员；超限不向 sink 交付该块，也不再推入后续压缩块。临时解码开销不等于精确 RSS 上限。 */
export function visitZip(bytes: Uint8Array, limits: ZipLimits, sink: ZipSink = {}): ZipStats {
  const stats: ZipStats = { entries: 0, totalBytes: 0, compressedBytesRead: 0 }
  const fail: Fail = (code, message) => { throw new SafeZipError(code, message, { ...stats }) }
  const members = inspect(bytes, limits, stats, fail)
  for (const member of members) {
    const entry: ZipEntry = Object.freeze({ name: member.name, directory: member.directory, compressedBytes: member.compressedBytes, originalBytes: member.originalBytes, compression: member.compression })
    sink.onEntry?.(entry)
    let received = 0, crc = 0xffffffff
    const consume = (chunk: Uint8Array): void => {
      received += chunk.byteLength; stats.totalBytes += chunk.byteLength
      if (received > limits.entryBytes || stats.totalBytes > limits.totalBytes) fail('limit', 'ZIP 实际展开量超过预算')
      if (received > member.originalBytes) fail('corrupt', 'ZIP 实际展开量超过声明')
      crc = updateCrc(crc, chunk)
    }
    const publish = (chunk: Uint8Array, final: boolean): void => {
      if (final && (received !== member.originalBytes || ((crc ^ 0xffffffff) >>> 0) !== member.crc)) fail('corrupt', 'ZIP 实际长度或 CRC 不一致')
      sink.onData?.(entry, chunk, final)
    }
    const output: { chunk?: Uint8Array } = {}
    const decodedChunk = (): Uint8Array => output.chunk ?? fail('unsupported', 'fflate 0.8.3 输出块合同不兼容')
    const inflater = member.compression === 8 ? new Inflate(chunk => {
      if (output.chunk !== undefined) fail('unsupported', 'fflate 0.8.3 输出块合同不兼容')
      consume(chunk); output.chunk = chunk
    }) : undefined
    if (member.compressedBytes === 0) publish(new Uint8Array(), true)
    // 中央/本地/descriptor 已核验；直接按成员跨度送入唯一解码器，不猜测负载中的 PK 签名。
    for (let offset = 0; offset < member.compressedBytes; offset += INPUT_SLICE) {
      const count = Math.min(INPUT_SLICE, member.compressedBytes - offset)
      const chunk = bytes.subarray(member.dataOffset + offset, member.dataOffset + offset + count)
      const last = offset + count === member.compressedBytes
      stats.compressedBytesRead += count
      if (inflater === undefined) { consume(chunk); publish(chunk, last); continue }
      output.chunk = undefined
      try { inflater.push(chunk, last) }
      catch (error) {
        if (error instanceof SafeZipError) throw error
        fail('corrupt', 'ZIP DEFLATE 压缩负载损坏')
      }
      checkInflateEnd(inflater, last, fail)
      publish(decodedChunk(), last)
    }
  }
  return { ...stats }
}

/** 只留存选中的普通文件；未选中的成员仍执行路径、声明、真实展开量和 CRC 校验。 */
export function readZipEntries(bytes: Uint8Array, limits: ZipLimits, select: (entry: ZipEntry) => boolean = () => true): Map<string, Uint8Array> {
  const result = new Map<string, Uint8Array>()
  let current: Uint8Array | undefined, offset = 0
  visitZip(bytes, limits, {
    onEntry(entry) {
      offset = 0
      current = !entry.directory && select(entry) ? new Uint8Array(entry.originalBytes) : undefined
      if (current !== undefined) result.set(entry.name, current)
    },
    onData(_entry, chunk) { current?.set(chunk, offset); offset += chunk.length }
  })
  return result
}
