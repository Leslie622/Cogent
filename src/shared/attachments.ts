/** 附件的可序列化壳契约；文件原件由Host管理，目录暴露用户明确引用的实时路径。 */
import type {
  AttachmentMethods,
  AttachmentDraft,
  AttachmentMetadata,
  AttachmentPathInfo,
  AttachmentRef,
  AttachmentRejection,
  DirectoryRef,
  DirectoryOwner,
  MediaBinding,
  MediaBindings,
  MediaCapability
} from '../protocol'
export type {
  AttachmentDraft,
  AttachmentMetadata,
  AttachmentMethods,
  AttachmentPathInfo,
  AttachmentRef,
  AttachmentRejection,
  DirectoryRef,
  DirectoryOwner,
  MediaBinding,
  MediaBindings,
  MediaCapability
}

/** 选择凭证只在原窗口/文档/Host 代次有效，文件字节仍由 main 代调 Host 导入。 */
export interface NativeAttachmentSelection { selectionId: string; info: AttachmentPathInfo; error?: string }
export type AttachmentSource = File | NativeAttachmentSelection

export function isDirectoryOwner(value: unknown): value is DirectoryOwner {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Partial<DirectoryOwner> & { draftId?: unknown; sessionId?: unknown; turnId?: unknown }
  return p.kind === 'draft' ? typeof p.draftId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(p.draftId) :
    p.kind === 'session' && typeof p.sessionId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(p.sessionId) &&
    typeof p.turnId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(p.turnId)
}

export function isDirectoryRef(value: unknown): value is DirectoryRef {
  if (typeof value !== 'object' || value === null) return false
  const ref = value as Partial<DirectoryRef>
  return ref.kind === 'directory' && typeof ref.name === 'string' && ref.name.length > 0 &&
    typeof ref.path === 'string' && ref.path.length > 0 && !ref.path.includes('\0') &&
    (ref.id === undefined || /^[a-f0-9-]{36}$/.test(ref.id)) && (ref.owner === undefined || isDirectoryOwner(ref.owner))
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.webm': 'video/webm',
  '.txt': 'text/plain', '.csv': 'text/csv', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg', '.3gp': 'video/3gpp', '.ogv': 'video/ogg', '.flv': 'video/x-flv', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.json': 'application/json', '.md': 'text/markdown'
}
export function attachmentMime(name: string, hint = ''): string {
  const extension = /\.[a-z0-9]{1,12}$/i.exec(name)?.[0].toLowerCase() ?? ''
  return MIME[extension] ?? (hint || 'application/octet-stream')
}
export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小'
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

/** 附件预览页可内嵌渲染的类型；OFD/压缩包等走 other（只展示元信息与定位/另存）。 */
export type AttachmentPreviewKind = 'image' | 'pdf' | 'office' | 'text' | 'audio' | 'video' | 'other'

/** Office 只收 OOXML：旧 doc/xls/ppt 是二进制格式，现有解包校验会拒。 */
const OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'xlsm', 'pptx'])
/** 文本家族按扩展名补判：附件 mime 只登记了 txt/csv/json/md，源码类都落到 octet-stream。 */
const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'log', 'md', 'markdown', 'mdx', 'csv', 'tsv', 'json', 'jsonc', 'json5', 'jsonl',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'xml', 'svg',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'html', 'htm', 'xhtml',
  'css', 'scss', 'sass', 'less', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'cc',
  'cxx', 'hpp', 'cs', 'php', 'swift', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'sql',
  'graphql', 'gql', 'proto', 'lua', 'pl', 'r', 'dart', 'ex', 'exs', 'erl', 'hs', 'clj', 'scala',
  'groovy', 'gradle', 'dockerfile', 'makefile', 'cmake'
])
/** 附件预览页与服务端分块读取共用：只按受管 id 取字节，不暴露任意路径。 */
export interface AttachmentChunk { base64: string; nextOffset: number; done: boolean }

export function attachmentPreviewKind(name: string, mime: string): AttachmentPreviewKind {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  // SVG 是文本，按源码展示；不把它当 image 走图片解码。
  if (ext === 'svg' || mime === 'image/svg+xml') return 'text'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (OFFICE_EXTENSIONS.has(ext)) return 'office'
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || TEXT_EXTENSIONS.has(ext)) return 'text'
  return 'other'
}

/** 草稿和Host共同消费同一数量/容量策略；普通文件没有按项数封顶。 */
export function attachmentAdmissionIssue(item: AttachmentMetadata, existing: readonly AttachmentMetadata[]): string | undefined {
  if (item.size > ATTACHMENT_LIMITS.fileBytes) return `单文件上限为 ${formatAttachmentBytes(ATTACHMENT_LIMITS.fileBytes)}`
  if (NATIVE_IMAGE_MIMES.includes(item.mime) && item.size > ATTACHMENT_LIMITS.imageBytes) return `图片上限为 ${formatAttachmentBytes(ATTACHMENT_LIMITS.imageBytes)}`
  if (item.mime.startsWith('image/') && existing.filter((entry) => entry.mime.startsWith('image/')).length >= ATTACHMENT_LIMITS.imagesPerMessage) {
    return `每条消息最多添加 ${ATTACHMENT_LIMITS.imagesPerMessage} 张图片`
  }
  if (existing.reduce((total, entry) => total + entry.size, 0) + item.size > ATTACHMENT_LIMITS.messageBytes) {
    return `附件合计上限为 ${formatAttachmentBytes(ATTACHMENT_LIMITS.messageBytes)}`
  }
  return undefined
}

/** IPC/旧数据边界复用；不把磁盘上的类型断言当校验。 */
export function isAttachmentRef(value: unknown): value is AttachmentRef {
  if (typeof value !== 'object' || value === null) return false
  const ref = value as Partial<AttachmentRef>
  return typeof ref.id === 'string' && /^[a-f0-9-]{36}$/.test(ref.id) && typeof ref.name === 'string' &&
    typeof ref.mime === 'string' && typeof ref.size === 'number' && Number.isSafeInteger(ref.size) && ref.size >= 0 &&
    typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256)
}

export const ATTACHMENT_LIMITS = {
  imagesPerMessage: 20,
  importConcurrency: 2,
  fileBytes: 100 * 1024 * 1024,
  messageBytes: 200 * 1024 * 1024,
  imageBytes: 20 * 1024 * 1024,
  imagePixels: 40_000_000,
  chunkBytes: 256 * 1024
} as const

export const NATIVE_IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
export function hasLocalAttachmentReader(ref: AttachmentRef): boolean {
  return ref.mime.startsWith('text/') || /\.(?:pdf|docx|xlsx|pptx|txt|md|csv|tsv|json|jsonl|js|ts|tsx|jsx|py|rs|go|java|c|cpp|h|css|html|xml|yaml|yml|toml|log|sql|sh|ps1|ini|conf)$/i.test(ref.name)
}
