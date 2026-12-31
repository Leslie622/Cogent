/**
 * 网页响应字符集探测与解码：覆盖 UTF-8、GBK、GB18030、GB2312 及常见标准编码。
 * 优先级：有效 Content-Type charset → BOM → HTML 前部 meta charset → UTF-8。
 */

const CHARSET_ALIASES: Readonly<Record<string, string>> = {
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  unicode: 'utf-8',
  gb2312: 'gb18030',
  'gb_2312-80': 'gb18030',
  csgb2312: 'gb18030',
  gbk: 'gb18030',
  'x-gbk': 'gb18030',
  cp936: 'gb18030',
  ms936: 'gb18030',
  gb18030: 'gb18030',
  'iso-8859-1': 'windows-1252',
  latin1: 'windows-1252',
  ascii: 'windows-1252',
  'us-ascii': 'windows-1252'
}

export function normalizeCharsetLabel(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const cleaned = raw.trim().replace(/^["']|["']$/g, '').toLowerCase()
  if (cleaned === '') return undefined
  const mapped = CHARSET_ALIASES[cleaned] ?? cleaned
  try {
    new TextDecoder(mapped)
    return mapped
  } catch {
    return undefined
  }
}

export function charsetFromContentType(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined
  const match = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(contentType)
  return normalizeCharsetLabel(match?.[1] ?? match?.[2] ?? match?.[3])
}

export function charsetFromBom(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return undefined
}

export function charsetFromHtmlMeta(bytes: Buffer): string | undefined {
  // 前 4096 字节按 latin1 原字节扫描 ASCII 属性，避免多字节中文提前打断正则。
  const head = bytes.subarray(0, 4096).toString('latin1')
  const direct = /<meta\b[^>]*\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=/>]+))/i.exec(head)
  if (direct !== null) {
    const groups = direct as Array<string | undefined>
    const label = normalizeCharsetLabel(groups[1] ?? groups[2] ?? groups[3])
    if (label !== undefined) return label
  }
  const httpEquiv = /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-type"|'content-type'|content-type)[^>]*\bcontent\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(head)
  const contentFirst = /<meta\b[^>]*\bcontent\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*\bhttp-equiv\s*=\s*(?:"content-type"|'content-type'|content-type)/i.exec(head)
  const equivGroups = httpEquiv as Array<string | undefined> | null
  const firstGroups = contentFirst as Array<string | undefined> | null
  const headerValue = equivGroups?.[1] ?? equivGroups?.[2] ?? firstGroups?.[1] ?? firstGroups?.[2]
  if (headerValue !== undefined) {
    const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(headerValue)
    const matchGroups = match as Array<string | undefined> | null
    return normalizeCharsetLabel(matchGroups?.[1] ?? matchGroups?.[2] ?? matchGroups?.[3])
  }
  return undefined
}

export function detectResponseCharset(bytes: Buffer, contentType: string | undefined, isHtml: boolean): string {
  return (
    charsetFromContentType(contentType) ??
    charsetFromBom(bytes) ??
    (isHtml ? charsetFromHtmlMeta(bytes) : undefined) ??
    'utf-8'
  )
}

export function decodeResponseBody(bytes: Buffer, contentType: string | undefined, isHtml: boolean): { text: string; charset: string } {
  const charset = detectResponseCharset(bytes, contentType, isHtml)
  const text = new TextDecoder(charset, { fatal: false }).decode(bytes)
  return { text, charset }
}
