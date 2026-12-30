/**
 * 后台 Shell 内存有界尾缓冲（M1 纯内存阶段）。
 * 运行中保留最新 256 KiB，结算后收缩为 16 KiB；读取保证不切断 UTF-8 多字节字符开头。
 */

export const SHELL_ACTIVE_BUFFER_BYTES = 256 * 1024
export const SHELL_SETTLED_BUFFER_BYTES = 16 * 1024
export const SHELL_DEFAULT_OUTPUT_BYTES = 16 * 1024
export const SHELL_MAX_OUTPUT_BYTES = 64 * 1024

export class ShellOutputBuffer {
  private chunks: Buffer[] = []
  private bufferedBytes = 0
  private _totalBytes = 0
  private limitBytes: number

  constructor(limitBytes: number = SHELL_ACTIVE_BUFFER_BYTES) {
    this.limitBytes = limitBytes
  }

  get totalBytes(): number {
    return this._totalBytes
  }

  get truncated(): boolean {
    return this._totalBytes > this.bufferedBytes
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return
    this._totalBytes += chunk.length
    this.chunks.push(chunk)
    this.bufferedBytes += chunk.length
    this.trim()
  }

  shrink(limitBytes: number = SHELL_SETTLED_BUFFER_BYTES): void {
    this.limitBytes = limitBytes
    this.trim()
  }

  readTail(maxBytes: number = SHELL_DEFAULT_OUTPUT_BYTES): {
    text: string
    totalBytes: number
    truncated: boolean
  } {
    const cap = Math.min(Math.max(4, Math.floor(maxBytes)), SHELL_MAX_OUTPUT_BYTES)
    const full = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.bufferedBytes)
    const slice = full.length > cap ? full.subarray(full.length - cap) : full
    const start = skipLeadingContinuationBytes(slice)
    return {
      text: slice.subarray(start).toString('utf8'),
      totalBytes: this._totalBytes,
      truncated: this._totalBytes > slice.length - start
    }
  }

  private trim(): void {
    while (this.bufferedBytes > this.limitBytes && this.chunks.length > 0) {
      const overflow = this.bufferedBytes - this.limitBytes
      const head = this.chunks[0]
      if (head.length <= overflow) {
        this.chunks.shift()
        this.bufferedBytes -= head.length
      } else {
        this.chunks[0] = head.subarray(overflow)
        this.bufferedBytes -= overflow
      }
    }
  }
}

/** 从被按字节截断的切片头部跳过孤立 UTF-8 续字节（10xxxxxx），避免返回乱码开头。 */
export function skipLeadingContinuationBytes(buf: Buffer): number {
  let i = 0
  while (i < buf.length && i < 3 && (buf[i] & 0xc0) === 0x80) i++
  return i
}

/** 裁掉切片末尾未写完的 UTF-8 多字节序列。active 为真时即使首字符也不完整也先留待下次读取。 */
export function trimIncompleteUtf8End(buf: Buffer, allowEmpty = false): Buffer {
  if (buf.length === 0) return buf
  let start = buf.length - 1
  let cont = 0
  while (start >= 0 && cont < 3 && (buf[start] & 0xc0) === 0x80) {
    start--
    cont++
  }
  if (start < 0) return allowEmpty ? buf.subarray(0, 0) : buf
  const lead = buf[start]
  const expected =
    (lead & 0x80) === 0 ? 1
    : (lead & 0xe0) === 0xc0 ? 2
    : (lead & 0xf0) === 0xe0 ? 3
    : (lead & 0xf8) === 0xf0 ? 4
    : 1
  const present = buf.length - start
  if (present < expected && (allowEmpty || start > 0)) {
    return buf.subarray(0, start)
  }
  return buf
}

/** 脱敏命令摘要（仅用于持久化索引、事件与标题显示；原始命令保留给本次可信审批与执行）。 */
export function redactCommandSummary(command: string): string {
  const redacted = command
    .replace(/(https?:\/\/[^/\s:@]+):[^/\s@]+@/gi, '$1:[REDACTED]@')
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"';|&]+/gi, '$1[REDACTED]')
    .replace(/((?:^|[\s;|&])(?:export\s+)?(?=[A-Za-z_])[A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z0-9_]*=)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi, '$1[REDACTED]')
    .replace(/((?:^|\s)--?(?:token|secret|api[-_]?key|password|passwd|auth)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:access_token|token|api_key|key|client_secret)=)[^&\s"']+/gi, '$1[REDACTED]')
  const singleLine = redacted.replaceAll(/\s+/g, ' ').trim()
  return singleLine.length > 120 ? singleLine.slice(0, 120) + '…' : singleLine
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g
const HTTP_URL_RE = /https?:\/\/(?:\[[0-9a-f:]+\][^\s"'<>)\]]*|[^\s"'<>)\]]+)/gi
const MAX_PREVIEW_URLS = 5

/** 从 ANSI 清洗后的尾部快照中提取安全的本地 HTTP(S) 预览地址（0.0.0.0 转 127.0.0.1，拒绝凭据，剥离路径/查询/片段）。 */
export function extractLocalPreviewUrls(text: string): string[] {
  if (text === '') return []
  const cleaned = text.replaceAll(ANSI_ESCAPE_RE, '')
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of cleaned.matchAll(HTTP_URL_RE)) {
    const raw = match[0].replace(/[.,;:!?]+$/, '')
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    if (parsed.username !== '' || parsed.password !== '') continue
    let host = parsed.hostname.toLowerCase()
    if (host === '0.0.0.0') host = '127.0.0.1'
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') continue
    const origin = `${parsed.protocol}//${host}${parsed.port !== '' ? `:${parsed.port}` : ''}`
    if (seen.has(origin)) continue
    seen.add(origin)
    found.push(origin)
    if (found.length >= MAX_PREVIEW_URLS) break
  }
  return found
}
