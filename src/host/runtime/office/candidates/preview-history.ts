/** Office 页图来源账：只认当前分支按序出现的工具/模型送达与审阅，原图不写入事件。 */
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { OFFICE_LIMITS } from '../input'

export interface OfficePreviewImage { sha256: string; page: number }
export type OfficePreviewEvent =
  | { version: 1; kind: 'delivered'; candidateId: string; chain: string; fileSha256: string; callId: string; receiptId: string; total: number; images: OfficePreviewImage[] }
  | { version: 1; kind: 'model_delivered'; candidateId: string; callId: string; receiptId: string; assistantEntryId: string }
  | { version: 1; kind: 'reviewed'; candidateId: string; reviewCallId: string }
export interface OfficePreviewReplacement {
  callId: string; images: OfficePreviewImage[]; replacementCandidateId: string; reviewCallId: string
  /** 规划器须核对这些实际替代页仍在有效投影中，不能只信旧审阅标记。 */
  replacementImages?: Array<OfficePreviewImage & { callId: string }>
}
interface Preview {
  sessionId: string; candidateId: string; chain: string; fileSha256: string; callId: string
  receiptId: string; total: number; images: OfficePreviewImage[]; modelDelivered: boolean; reviewCallId?: string
}
export class OfficePreviewHistory {
  private readonly previews: Preview[] = []
  delivered(preview: Omit<Preview, 'reviewCallId' | 'modelDelivered' | 'receiptId' | 'total'> & { receiptId?: string; total?: number }): void {
    if (this.previews.some(item => item.sessionId === preview.sessionId && item.callId === preview.callId)) return
    this.previews.push({ ...preview, receiptId: preview.receiptId ?? preview.callId, total: preview.total ?? Math.max(...preview.images.map(image => image.page)), modelDelivered: false })
    // 服务内存同样有界；裁剪整个候选，避免留下仅半组送图状态。
    while (this.previews.length > 512) {
      const first = this.previews[0]
      for (let index = this.previews.length - 1; index >= 0; index--) if (this.previews[index].sessionId === first.sessionId && this.previews[index].candidateId === first.candidateId) this.previews.splice(index, 1)
    }
  }
  modelDelivered(sessionId: string, receiptId: string): void {
    for (const preview of this.previews) if (preview.sessionId === sessionId && preview.receiptId === receiptId) preview.modelDelivered = true
  }
  reviewed(sessionId: string, candidateId: string, reviewCallId: string): void {
    for (const preview of this.previews) if (preview.sessionId === sessionId && preview.candidateId === candidateId && preview.modelDelivered) preview.reviewCallId = reviewCallId
  }
  applyEvent(sessionId: string, event: OfficePreviewEvent): void {
    if (event.kind === 'delivered') this.delivered({ ...event, sessionId })
    else if (event.kind === 'model_delivered') {
      const preview = this.previews.find(item => item.sessionId === sessionId && item.candidateId === event.candidateId && item.callId === event.callId && item.receiptId === event.receiptId)
      if (preview !== undefined) preview.modelDelivered = true
    } else this.reviewed(sessionId, event.candidateId, event.reviewCallId)
  }
  replacements(sessionId: string): OfficePreviewReplacement[] {
    const output: OfficePreviewReplacement[] = []
    for (const [index, old] of this.previews.entries()) {
      if (old.sessionId !== sessionId) continue
      const newer = this.previews.slice(index + 1).filter(item => item.sessionId === sessionId && item.chain === old.chain && item.fileSha256 !== old.fileSha256 && item.modelDelivered && item.reviewCallId !== undefined)
      const latest = newer.at(-1)
      if (latest === undefined) continue
      // 同一终审候选可分批送图；不能拼接不同候选的半页覆盖来声称整稿已替代。
      const replacement = newer.filter(item => item.candidateId === latest.candidateId && item.fileSha256 === latest.fileSha256 && item.total === latest.total)
      const pages = new Set(replacement.flatMap(item => item.images.map(image => image.page)))
      // 空白/重复页可能产生相同摘要，必须全部对应物理页都已审阅才能按摘要折叠。
      const images = old.images.filter(image => pages.has(image.page) && old.images.filter(other => other.sha256 === image.sha256).every(other => pages.has(other.page)))
      if (images.length > 0) output.push({ callId: old.callId, images, replacementCandidateId: latest.candidateId, reviewCallId: latest.reviewCallId!,
        replacementImages: replacement.flatMap(item => item.images.filter(image => images.some(oldImage => oldImage.page === image.page)).map(image => ({ ...image, callId: item.callId }))) })
    }
    return output
  }
  release(sessionId: string): void { for (let i = this.previews.length - 1; i >= 0; i--) if (this.previews[i].sessionId === sessionId) this.previews.splice(i, 1) }
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)

/** 持久化边界只接受有界 v1 记录；损坏诊断由调用方接入现有观测出口。 */
export function parseOfficePreviewEvent(value: unknown): OfficePreviewEvent | undefined {
  if (!isRecord(value) || value.version !== 1 || !isId(value.candidateId)) return undefined
  try { if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 16 * 1024) return undefined } catch { return undefined }
  if (value.kind === 'reviewed' && isId(value.reviewCallId)) return { version: 1, kind: 'reviewed', candidateId: value.candidateId, reviewCallId: value.reviewCallId }
  if (value.kind === 'model_delivered' && isId(value.callId) && isId(value.receiptId) && isId(value.assistantEntryId)) return { version: 1, kind: 'model_delivered', candidateId: value.candidateId, callId: value.callId, receiptId: value.receiptId, assistantEntryId: value.assistantEntryId }
  if (value.kind !== 'delivered' || !isId(value.chain) || !isSha(value.fileSha256) || !isId(value.callId) || !isId(value.receiptId) || !Number.isSafeInteger(value.total) || Number(value.total) < 1 || !Array.isArray(value.images) || value.images.length < 1 || value.images.length > OFFICE_LIMITS.renderPages) return undefined
  const images: OfficePreviewImage[] = []
  for (const image of value.images) {
    if (!isRecord(image) || !isSha(image.sha256) || !Number.isSafeInteger(image.page) || Number(image.page) < 1 || Number(image.page) > Number(value.total) || images.some(item => item.page === image.page)) return undefined
    images.push({ page: Number(image.page), sha256: image.sha256 })
  }
  return { version: 1, kind: 'delivered', candidateId: value.candidateId, chain: value.chain, fileSha256: value.fileSha256, callId: value.callId, receiptId: value.receiptId, total: Number(value.total), images }
}

/** 只读活动分支并按原顺序重放；512 条以整个候选组裁剪，绝不拼回离开分支的旧内存。 */
export function buildPreviewHistoryFromBranch(sessionId: string, branchEntries: readonly SessionEntry[], inMemory: readonly OfficePreviewEvent[] = [], onDiagnostic?: (message: string) => void): OfficePreviewHistory {
  const events: OfficePreviewEvent[] = [], seen = new Set<string>()
  const successfulAssistants = new Set<string>()
  const append = (value: unknown) => {
    const event = parseOfficePreviewEvent(value)
    if (event === undefined) { onDiagnostic?.('已跳过损坏或超界的 cogent.office-preview.v1 记录'); return }
    // 持久标记不能凭字符串自证：所指成功assistant必须已在当前分支按序出现，回退/损坏时保留原图。
    if (event.kind === 'model_delivered' && !successfulAssistants.has(event.assistantEntryId)) {
      onDiagnostic?.('已跳过没有当前分支前序成功assistant的 cogent.office-preview.v1 送达证明'); return
    }
    const key = event.kind === 'reviewed' ? `reviewed/${event.candidateId}/${event.reviewCallId}` : `${event.kind}/${event.candidateId}/${event.receiptId}`
    if (!seen.has(key)) { seen.add(key); events.push(event) }
  }
  for (const entry of branchEntries) {
    if (entry.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason !== 'error' && entry.message.stopReason !== 'aborted') successfulAssistants.add(entry.id)
    if (entry.type === 'custom' && entry.customType === 'cogent.office-preview.v1') append(entry.data)
  }
  for (const event of inMemory) append(event)
  const candidates = [...new Set(events.map(event => event.candidateId))], retained = new Set(candidates)
  let count = events.length
  for (const candidateId of candidates) {
    if (count <= 512) break
    retained.delete(candidateId); count -= events.filter(event => event.candidateId === candidateId).length
    onDiagnostic?.('cogent.office-preview.v1 超出水合上限，已跳过最早完整候选组')
  }
  const history = new OfficePreviewHistory()
  for (const event of events) if (retained.has(event.candidateId)) history.applyEvent(sessionId, event)
  return history
}
