/** 模型请求边界：按供应商实际消息结构计数，不从原件大小或本轮附件数推断整个请求额度。 */
import { createHash } from 'node:crypto'
import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { formatAttachmentBytes } from '../../../shared/attachments'

type PayloadHook = NonNullable<SimpleStreamOptions['onPayload']>
const guardedPayloadHooks = new WeakSet<PayloadHook>()

/** 扩展链完成后检查实际载荷，再交给只读观测；每次调用重新检查当前载荷和模型。 */
export function guardAttachmentPayload(previous: PayloadHook | undefined, observe: (payload: unknown, model: Model<Api>) => void): PayloadHook {
  const guarded: PayloadHook = async (payload, model) => {
    const transformed = await previous?.(payload, model)
    const effective = transformed === undefined ? payload : transformed
    assertAttachmentRequest(effective, model)
    observe(effective, model)
    return transformed
  }
  guardedPayloadHooks.add(guarded)
  return guarded
}

/** 只认可直接前驱函数；未知外层包装可能再次改写，不能继承已校验身份。 */
export function isAttachmentPayloadGuarded(callback: PayloadHook | undefined): boolean {
  return callback !== undefined && guardedPayloadHooks.has(callback)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
type ImageEncoding = 'base64' | 'bytes' | 'url'
/** 仅遍历供应商媒体与工具结果槽位；不进入 tool inputs/schema/普通 JSON。 */
function visitImages(block: unknown, visit: (value: unknown, encoding: ImageEncoding) => void): void {
  const value = record(block)
  if (value === undefined) return
  if (value.type === 'image_url' || value.type === 'input_image') {
    visit(typeof value.image_url === 'string' ? value.image_url : record(value.image_url)?.url, 'url'); return
  }
  if (value.type === 'image') { visit(record(value.source)?.data, 'base64'); return }
  const image = record(value.image)
  if (image !== undefined) { visit(record(image.source)?.bytes, 'bytes'); return }
  for (const field of ['inlineData', 'fileData']) {
    const data = record(value[field])
    if (data !== undefined && typeof data.mimeType === 'string' && data.mimeType.startsWith('image/')) {
      visit(field === 'inlineData' ? data.data : undefined, 'base64'); return
    }
  }
  const nested = value.type === 'tool_result' ? value.content : record(value.toolResult)?.content ?? record(value.functionResponse)?.parts
  if (Array.isArray(nested)) for (const item of nested) visitImages(item, visit)
}
function messageParts(payload: unknown): unknown[][] | undefined {
  const root = record(payload)
  if (root === undefined) return undefined
  const body = record(root.request) ?? root
  let messages: unknown[] | undefined
  for (const key of ['messages', 'input', 'contents']) {
    const value = body[key]
    if (Array.isArray(value)) { messages = value; break }
    if (typeof value === 'string') { messages = []; break }
  }
  if (messages === undefined) return undefined
  return messages.map((message) => {
    const entry = record(message)
    if (entry === undefined) return []
    // Responses 的工具图片位于 output[]，而非普通 user/message 的 content[]。
    // 仅认明确的工具输出类型，不能递归工具入参或普通 JSON 的同名 output。
    const content = entry.type === 'function_call_output' || entry.type === 'custom_tool_call_output'
      ? entry.output
      : entry.content ?? entry.parts
    return Array.isArray(content) ? content as unknown[] : [entry]
  })
}
function countsInMessages(messages: unknown[][]): number[] {
  return messages.map(parts => {
    let count = 0
    for (const part of parts) visitImages(part, () => { count++ })
    return count
  })
}
function counts(payload: unknown): number[] {
  const messages = messageParts(payload)
  if (messages === undefined) throw new Error('当前API请求结构无法校验图片额度')
  return countsInMessages(messages)
}
/** 无待确认回执只观测数量，不解码/哈希整段历史；未知结构明确不声称已核验。 */
export function countPayloadImages(payload: unknown): number | undefined {
  const messages = messageParts(payload)
  return messages === undefined ? undefined : countsInMessages(messages).reduce((sum, count) => sum + count, 0)
}

export interface VerifiedPayloadImageSha256s {
  sha256s: Map<string, number>
  unverifiableImages: number
  imageCount: number
}
function inlineBytes(value: unknown, encoding: ImageEncoding): Uint8Array | undefined {
  if (encoding === 'bytes') return value instanceof Uint8Array && value.length > 0 ? value : undefined
  if (typeof value !== 'string') return undefined
  const data = encoding === 'url' ? /^data:image\/[^;,]+(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(value)?.[1] : value
  if (data === undefined || data.length === 0 || !/^[a-z\d+/]*={0,2}$/i.test(data)) return undefined
  const bytes = Buffer.from(data, 'base64')
  // Buffer 的宽松解码会吞掉畸形尾部；不可把它当作可信线上图像证明。
  return bytes.length > 0 && bytes.toString('base64').replace(/=+$/, '') === data.replace(/=+$/, '') ? bytes : undefined
}
/** 提取最终 effective payload 的内联图片重数；外链/fileData/未知结构均不能冒充像素证明。 */
export function extractVerifiedPayloadImageSha256s(payload: unknown): VerifiedPayloadImageSha256s {
  const messages = messageParts(payload)
  const result: VerifiedPayloadImageSha256s = { sha256s: new Map(), unverifiableImages: messages === undefined ? 1 : 0, imageCount: 0 }
  for (const parts of messages ?? []) for (const part of parts) visitImages(part, (source, encoding) => {
    result.imageCount++
    const bytes = inlineBytes(source, encoding)
    if (bytes === undefined) { result.unverifiableImages++; return }
    const hash = createHash('sha256').update(bytes).digest('hex')
    result.sha256s.set(hash, (result.sha256s.get(hash) ?? 0) + 1)
  })
  return result
}
/** 来源不可追踪时要求全请求重数完全一致，防止重复图或普通历史图替候选借证。 */
export function payloadImagesMatchExpected(expectedSha256s: readonly string[], actual: VerifiedPayloadImageSha256s): boolean {
  if (actual.unverifiableImages !== 0 || actual.imageCount !== expectedSha256s.length) return false
  const expected = new Map<string, number>()
  for (const hash of expectedSha256s) expected.set(hash, (expected.get(hash) ?? 0) + 1)
  return expected.size === actual.sha256s.size && [...expected].every(([hash, count]) => actual.sha256s.get(hash) === count)
}

/** 新消息先拒绝已知不可能满足的额度，不把该批原生图片写入pi历史后才发现单条超限。 */
export function assertNewImageMessage(count: number, model: Model<Api> | undefined): void {
  const limits = model?.inputLimits?.images
  const cap = Math.min(limits?.maxPerMessage ?? Infinity, limits?.maxPerRequest ?? Infinity)
  if (count > cap) throw new Error(`本次有 ${count} 张原生图片，当前模型最多接收 ${cap} 张；请减少图片后重新发送`)
}

export function assertAttachmentRequest(payload: unknown, model: Model<Api>): void {
  const limits = model.inputLimits
  if (limits === undefined) return
  const images = limits.images
  if (images?.maxPerMessage !== undefined || images?.maxPerRequest !== undefined) {
    const messages = counts(payload)
    if (images.maxPerMessage !== undefined && messages.some((count) => count > images.maxPerMessage!)) {
      throw new Error(`请求中单条消息的图片超过模型上限 ${images.maxPerMessage} 张；请减少本次图片，或新建聊天避开历史图片`)
    }
    const total = messages.reduce((sum, count) => sum + count, 0)
    if (images.maxPerRequest !== undefined && total > images.maxPerRequest) {
      throw new Error(`本次请求含历史共 ${total} 张图片，模型每次请求最多 ${images.maxPerRequest} 张；请减少本次图片或新建聊天`)
    }
  }
  if (limits.maxRequestBytes !== undefined) {
    // AWS SDK的二进制字段在JSON线上为Base64；JSON.stringify默认会将Buffer变成数字数组。
    const json = JSON.stringify(payload, function (this: Record<string, unknown>, key: string, value: unknown) {
      const original = this[key]
      return original instanceof Uint8Array ? Buffer.from(original).toString('base64') : value
    })
    const bytes = Buffer.byteLength(json, 'utf8')
    if (bytes > limits.maxRequestBytes) {
      throw new Error(`请求体为 ${formatAttachmentBytes(bytes)}，模型请求上限为 ${formatAttachmentBytes(limits.maxRequestBytes)}；请减少附件或历史内容`)
    }
  }
}
