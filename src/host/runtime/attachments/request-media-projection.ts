/** 请求边界的只读媒体投影：保留会话原文，容量不足时按整回执省略，绝不以近似 body 大小拒发。 */
import { createHash } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Api, ImageContent, Model, TextContent } from '@earendil-works/pi-ai'

export const HOST_REQUEST_MEDIA_BUDGET_BYTES = 40 * 1024 * 1024

export interface RequestMediaReceipt {
  receiptId: string
  candidateId: string
  callId: string
  fileSha256: string
  total: number
  pages: readonly number[]
  images: readonly { page: number; sha256: string; base64Bytes?: number }[]
}
export interface PendingRequestMediaReceipt extends RequestMediaReceipt { expectedSha256s: string[] }
export type RequestMediaOmissionReason = 'text-only-model' | 'block-images' | 'max-per-message' | 'max-per-request' | 'host-media-budget' | 'receipt-competition' | 'undeliverable-receipt-atomic-omit'
export interface RequestMediaProjectionOptions {
  blockImages?: boolean
  receipts?: readonly RequestMediaReceipt[]
  maxMediaBase64Bytes?: number
  /** 宿主有真实消息身份时显式传入；-1 表示没有真实 user，避免用系统提醒冒认。 */
  latestRealUserMessageIndex?: number
  /** 由宿主关联的 nextTurn/custom 输入；这些消息的图片与最新 user 一样不可静默裁掉。 */
  protectedMessageIndices?: readonly number[]
}
export interface RequestMediaProjectionMetrics {
  sessionRetainedImages: number
  sessionRetainedMediaBase64Bytes: number
  requestSentImages: number
  requestSentMediaBase64Bytes: number
  temporarilyOmittedImages: number
  omittedReasons: RequestMediaOmissionReason[]
  firstOmittedMessageIndex: number | undefined
  imageEligible: boolean
  receiptOmissions: Array<{ receiptId: string; reason: RequestMediaOmissionReason; recoveryHint: string }>
}
export interface RequestMediaProjection {
  messages: AgentMessage[]
  pendingReceipts: PendingRequestMediaReceipt[]
  /** 包括普通历史图与重复出现，供最终 payload 做全请求保真核验。 */
  expectedImageSha256s: string[]
  expectedImages: Array<{ messageIndex: number; blockIndex: number; sha256: string; receiptId?: string }>
  omittedImages: number
  retainedSignature: string
  metrics: RequestMediaProjectionMetrics
}

type ImageMessage = Extract<AgentMessage, { role: 'user' | 'toolResult' | 'custom' }>
interface ImageRef {
  key: string
  messageIndex: number
  blockIndex: number
  bytes: number
  sha256: string
  image: ImageContent
}
interface ReceiptGroup { receipt: RequestMediaReceipt; refs: ImageRef[]; valid: boolean }

interface ImageMetadata { data: string; bytes: number; sha256: string }
const imageMetadata = new WeakMap<ImageContent, ImageMetadata>()

/** 历史图片对象可跨请求复用；不单凭对象身份信任摘要，原地换data也必须重算。 */
function metadataForImage(image: ImageContent): ImageMetadata {
  const data = image.data, cached = imageMetadata.get(image)
  if (cached?.data === data) return cached
  const metadata = { data, bytes: Buffer.byteLength(data, 'utf8'), sha256: createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex') }
  // 弱键随图片回收，不另建持有所有历史base64的字符串缓存。
  imageMetadata.set(image, metadata)
  return metadata
}

function imageContent(message: AgentMessage): readonly (TextContent | ImageContent)[] | undefined {
  if (message.role !== 'user' && message.role !== 'toolResult' && message.role !== 'custom') return undefined
  return typeof message.content === 'string' ? undefined : message.content
}
function isReminder(message: AgentMessage): boolean {
  if (message.role !== 'user') return false
  const text = typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  return /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(text)
}
function collectImages(messages: readonly AgentMessage[], metadataFor: (image: ImageContent) => ImageMetadata): ImageRef[] {
  return messages.flatMap((message, messageIndex) => (imageContent(message) ?? []).flatMap((block, blockIndex) => {
    if (block.type !== 'image') return []
    const { bytes, sha256 } = metadataFor(block)
    return [{ key: `${messageIndex}:${blockIndex}`, messageIndex, blockIndex, image: block, bytes, sha256 }]
  }))
}
function protectedIndices(messages: readonly AgentMessage[], options: RequestMediaProjectionOptions): Set<number> {
  const latest = options.latestRealUserMessageIndex ?? messages.findLastIndex(message => message.role === 'user' && !isReminder(message))
  const indices = new Set(options.protectedMessageIndices)
  if (latest >= 0) indices.add(latest)
  const customStart = latest >= 0 ? latest : messages.findLastIndex(message => message.role === 'custom' && (imageContent(message) ?? []).some(block => block.type === 'image'))
  if (customStart >= 0) for (let index = customStart; index < messages.length; index++) if (messages[index].role === 'custom') indices.add(index)
  return indices
}
function receiptGroups(messages: readonly AgentMessage[], refs: readonly ImageRef[], receipts: readonly RequestMediaReceipt[]): ReceiptGroup[] {
  return receipts.flatMap(receipt => {
    const matching = refs.filter(ref => {
      const message = messages[ref.messageIndex]
      return message.role === 'toolResult' && message.toolCallId === receipt.callId
    })
    if (matching.length === 0) return []
    return [{ receipt, refs: matching, valid: matching.length === receipt.images.length && matching.every((ref, index) => ref.sha256 === receipt.images[index].sha256) }]
  }).sort((left, right) => right.refs[0].messageIndex - left.refs[0].messageIndex)
}
function genericOmission(message: AgentMessage, ref: ImageRef, reason: RequestMediaOmissionReason): string {
  const origin = message.role === 'toolResult' ? `历史工具图片（来源：${message.toolName}，${ref.image.mimeType}）` : '历史输入图片'
  return `[本请求临时省略${origin}，编码大小 ${Math.ceil(ref.bytes / 1024)} KiB；原因：${reason}。完整原图仍保存在会话历史中，在目标模型及宿主媒体预算允许时自动恢复。原始文件或外部状态可能已变化，重新调用工具不保证还原同一原图。]`
}

/** Pi扩展会克隆消息；会话内按完整data复用上一轮元数据，每轮替换索引以释放离开上下文的图片。 */
export function createRequestMediaProjector(): typeof projectRequestMedia {
  let previousImages = new Map<string, ImageMetadata>()
  return (messages, model, options = {}) => {
    const nextImages = new Map<string, ImageMetadata>()
    const projected = projectMedia(messages, model, options, image => {
      const data = image.data
      const metadata = nextImages.get(data) ?? previousImages.get(data) ?? metadataForImage(image)
      nextImages.set(metadata.data, metadata)
      return metadata
    })
    previousImages = nextImages
    return projected
  }
}

/** 仅返回请求副本；保留原顺序、文本、系统与工具声明，不写 context_edit 或任何持久状态。 */
export function projectRequestMedia(messages: AgentMessage[], model: Model<Api>, options: RequestMediaProjectionOptions = {}): RequestMediaProjection {
  return projectMedia(messages, model, options, metadataForImage)
}

function projectMedia(messages: AgentMessage[], model: Model<Api>, options: RequestMediaProjectionOptions, metadataFor: (image: ImageContent) => ImageMetadata): RequestMediaProjection {
  const refs = collectImages(messages, metadataFor)
  const imageEligible = model.input.includes('image') && options.blockImages !== true
  const maxBytes = options.maxMediaBase64Bytes ?? HOST_REQUEST_MEDIA_BUDGET_BYTES
  const perMessage = model.inputLimits?.images?.maxPerMessage ?? Infinity
  const perRequest = model.inputLimits?.images?.maxPerRequest ?? Infinity
  const protectedMessages = protectedIndices(messages, options)
  const groups = receiptGroups(messages, refs, options.receipts ?? [])
  const grouped = new Set(groups.flatMap(group => group.refs.map(ref => ref.key)))
  const selected = new Set<string>()
  const selectedPerMessage = new Map<number, number>()
  const omitted = new Map<string, RequestMediaOmissionReason>()
  const receiptNotes = new Map<string, string>()
  const pendingReceipts: PendingRequestMediaReceipt[] = []
  const receiptOmissions: RequestMediaProjectionMetrics['receiptOmissions'] = []
  let selectedBytes = 0
  const add = (images: readonly ImageRef[]): void => {
    for (const ref of images) {
      selected.add(ref.key); selectedBytes += ref.bytes
      selectedPerMessage.set(ref.messageIndex, (selectedPerMessage.get(ref.messageIndex) ?? 0) + 1)
    }
  }
  const failure = (images: readonly ImageRef[]): RequestMediaOmissionReason | undefined => {
    const counts = new Map<number, number>()
    for (const ref of images) counts.set(ref.messageIndex, (counts.get(ref.messageIndex) ?? 0) + 1)
    if ([...counts].some(([index, count]) => count + (selectedPerMessage.get(index) ?? 0) > perMessage)) return 'max-per-message'
    if (selected.size + images.length > perRequest) return 'max-per-request'
    if (selectedBytes + images.reduce((sum, ref) => sum + ref.bytes, 0) > maxBytes) return 'host-media-budget'
    return undefined
  }
  if (!imageEligible) {
    for (const ref of refs) omitted.set(ref.key, options.blockImages === true ? 'block-images' : 'text-only-model')
  } else {
    const protectedRefs = refs.filter(ref => protectedMessages.has(ref.messageIndex))
    const protectedFailure = failure(protectedRefs)
    if (protectedFailure !== undefined) throw new Error(`当前用户输入图片超出本次请求额度（${protectedFailure}）；请调整本轮图片或选择可容纳的模型，未静默省略用户图片`)
    add(protectedRefs)
    const protectedCount = selected.size
    const protectedBytes = selectedBytes
    for (const group of groups) {
      const remaining = group.refs.filter(ref => !selected.has(ref.key))
      const reason = failure(remaining)
      if (reason === undefined) {
        add(remaining)
        if (group.valid) pendingReceipts.push({ ...group.receipt, expectedSha256s: group.refs.map(ref => ref.sha256) })
        continue
      }
      for (const ref of group.refs) omitted.set(ref.key, reason)
      const slots = Math.max(0, Math.min(perMessage, perRequest - selected.size))
      const byteRoom = Math.max(0, maxBytes - selectedBytes)
      const protectedSlots = Math.max(0, Math.min(perMessage, perRequest - protectedCount))
      const protectedByteRoom = Math.max(0, maxBytes - protectedBytes)
      let recoveryHint: string
      if (protectedSlots === 0 || group.refs.every(ref => ref.bytes > protectedByteRoom)) {
        recoveryHint = '扣除当前用户硬保护图片后已无可用额度或单页也无法容纳；请调整本轮输入或选择确能容纳的模型。宿主媒体字节上限不会因换模型自动提高，请勿重复执行相同渲染。'
      } else if (slots === 0 || group.refs.every(ref => ref.bytes > byteRoom)) {
        recoveryHint = '本请求余量已用于较新候选批次；请先查看本次已发送批次，下一次请求再按实际余量处理尚未送达的页面，请勿立即重复渲染相同批次。'
      } else {
        // 以已知最大片字节计算保守批量；不把无限张数输出为 Infinity 页。
        const largest = Math.max(...group.refs.map(ref => ref.bytes))
        const batch = Math.min(group.refs.length, slots, Math.floor(byteRoom / largest))
        recoveryHint = batch >= 1
          ? `请只重渲尚未送达的页面，每批不超过 ${batch} 页；依据实际已审阅页码继续，或选择可容纳的模型。`
          : '当前字节余量仅能容纳部分较小页面；请按单页检查尚未送达页的大小，较大页需调整输入或腾出媒体字节额度，勿重复同一超限批次。'
      }
      const competing = reason !== 'max-per-message' && selected.size > protectedCount && remaining.length <= Math.min(perMessage, perRequest - protectedCount) && remaining.reduce((sum, ref) => sum + ref.bytes, 0) <= protectedByteRoom
      const actualReason = competing ? 'receipt-competition' : reason
      receiptOmissions.push({ receiptId: group.receipt.receiptId, reason: actualReason, recoveryHint })
      receiptNotes.set(group.refs[0].key, `[本请求未发送候选渲染回执 ${group.receipt.receiptId} 的全部 ${group.refs.length} 页图片；原因：${actualReason}。该回执未实际送达，不能用于 office_review(visual: 'pass')。${recoveryHint} 完整原图仍保留在会话历史中。]`)
    }
    for (const ref of [...refs].reverse()) {
      if (selected.has(ref.key) || grouped.has(ref.key)) continue
      const reason = failure([ref])
      if (reason === undefined) add([ref])
      else omitted.set(ref.key, reason)
    }
  }
  const retained = refs.filter(ref => selected.has(ref.key))
  const metrics: RequestMediaProjectionMetrics = {
    sessionRetainedImages: refs.length,
    sessionRetainedMediaBase64Bytes: refs.reduce((sum, ref) => sum + ref.bytes, 0),
    requestSentImages: retained.length, requestSentMediaBase64Bytes: selectedBytes,
    temporarilyOmittedImages: omitted.size,
    omittedReasons: [...new Set([...omitted.values(), ...receiptOmissions.map(item => item.reason), ...(receiptOmissions.length > 0 ? ['undeliverable-receipt-atomic-omit' as const] : [])])],
    firstOmittedMessageIndex: refs.find(ref => omitted.has(ref.key))?.messageIndex, imageEligible, receiptOmissions
  }
  const byKey = new Map(refs.map(ref => [ref.key, ref]))
  const projected = omitted.size === 0 ? messages : messages.map((message, messageIndex) => {
    const content = imageContent(message)
    if (content === undefined || !refs.some(ref => ref.messageIndex === messageIndex && omitted.has(ref.key))) return message
    const replacement = content.flatMap<TextContent | ImageContent>((block, blockIndex) => {
      const key = `${messageIndex}:${blockIndex}`, reason = omitted.get(key)
      if (reason === undefined) return [block]
      const receiptNote = receiptNotes.get(key)
      if (grouped.has(key) && imageEligible) return receiptNote === undefined ? [] : [{ type: 'text', text: receiptNote }]
      return [{ type: 'text', text: genericOmission(message, byKey.get(key)!, reason) }]
    })
    return { ...message, content: replacement } as ImageMessage
  })
  const receiptByKey = new Map(groups.flatMap(group => group.refs.map(ref => [ref.key, group.receipt.receiptId] as const)))
  return {
    messages: projected, pendingReceipts,
    expectedImageSha256s: retained.map(ref => ref.sha256),
    expectedImages: retained.map(ref => ({ messageIndex: ref.messageIndex, blockIndex: ref.blockIndex, sha256: ref.sha256, receiptId: receiptByKey.get(ref.key) })),
    omittedImages: omitted.size,
    retainedSignature: createHash('sha256').update(retained.map(ref => `${ref.key}:${ref.sha256}`).join('\n')).digest('hex'), metrics
  }
}
