/** 请求媒体接线：只投影请求副本；证据属于逻辑对话请求，HTTP重放复用、辅助请求不能串证。 */
import { randomUUID } from 'node:crypto'
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent'
import { MEDIA_PROJECTION_ENTRY, type MediaProjectionEntry } from '../compaction'
import type { OfficePreviewEvent } from '../office/candidates/preview-history'
import {
  createRequestMediaProjector,
  type RequestMediaReceipt,
  type RequestMediaProjectionMetrics
} from './request-media-projection'
import { assertAttachmentRequest, countPayloadImages, extractVerifiedPayloadImageSha256s, isAttachmentPayloadGuarded, payloadImagesMatchExpected } from './request-limits'
import { projectReferenceMessages, referencePicturePositions } from '../workspace-context/references'

export type RequestMediaObservation = RequestMediaProjectionMetrics & {
  verifiedReceiptIds: string[]
  unverifiablePayloadImages?: number
  finalPayloadImages?: number
  finalPayloadMatchesProjection?: boolean
  payloadBlockedImages?: true
  referencePicturesOmitted?: true
}
export interface RequestMediaSeatOptions {
  receipts?: () => readonly RequestMediaReceipt[]
  confirm?: (receiptIds: readonly string[], assistantEntryId: string) => readonly OfficePreviewEvent[] | Promise<readonly OfficePreviewEvent[]>
  projected?: (metrics: RequestMediaObservation) => void
  referencePictures?: () => { inputId: string; count: number } | undefined
}

export interface RequestMediaStreamOwner { streamSimple: StreamFn }
type StreamObserver = (model: Model<Api>, options: Parameters<StreamFn>[2]) => Parameters<StreamFn>[2]
const streamSeats = new WeakMap<RequestMediaStreamOwner, Map<string, StreamObserver>>()

/** 只包装公开runtime边界，保留Pi的agent.streamFunction身份及内部OAuth/摘要标记。 */
function registerStreamSeat(owner: RequestMediaStreamOwner, sessionId: string, observer: StreamObserver): () => void {
  let seats = streamSeats.get(owner)
  if (seats === undefined) {
    seats = new Map()
    streamSeats.set(owner, seats)
    const original = owner.streamSimple, registered = seats
    owner.streamSimple = (model, context, options) => {
      const seat = options?.sessionId === undefined ? undefined : registered.get(options.sessionId)
      return original.call(owner, model, context, seat?.(model, options) ?? options)
    }
  }
  if (seats.has(sessionId)) throw new Error('同一会话重复装配请求媒体座')
  seats.set(sessionId, observer)
  return () => {
    if (seats.get(sessionId) === observer) seats.delete(sessionId)
  }
}

/** 在 Pi listener 之后安装；它已完成消息持久化，异步确认完成后 agent 才执行该回复工具。 */
export function installRequestMediaSeat(session: AgentSession, manager: SessionManager, options: RequestMediaSeatOptions, streamOwner: RequestMediaStreamOwner): void {
  const projectMedia = createRequestMediaProjector()
  type Projection = ReturnType<typeof projectMedia>
  interface Attempt {
    id: string
    signal?: AbortSignal
    modelKey: string
    model: Model<Api>
    projection?: Projection
    verified: string[]
    payloadSeen: boolean
    proofInvalidated: boolean
    unverifiable?: number
    finalPayloadImages?: number
    finalPayloadMatchesProjection?: boolean
    payloadBlockedImages?: true
    referencePicturesRetained?: boolean
    active: boolean
  }
  let current: Attempt | undefined
  const committed = new WeakMap<AgentMessage, string>()
  const appendMessage = manager.appendMessage.bind(manager)
  manager.appendMessage = message => {
    const id = appendMessage(message)
    committed.set(message, id)
    return id
  }
  const prepare = session.agent.prepareRequest
  session.agent.prepareRequest = async (request, signal) => {
    if (current !== undefined) current.active = false
    current = undefined
    const update = await prepare?.(request, signal)
    const model = (update?.model ?? request.model) as Model<Api>
    current = { id: randomUUID(), signal, model, modelKey: `${model.provider}/${model.id}`, verified: [], payloadSeen: false, proofInvalidated: false, active: true }
    return update ?? undefined
  }
  const transform = session.agent.transformContext
  session.agent.transformContext = async (messages, signal) => {
    const attempt = current
    try {
      const transformed = await transform?.(messages, signal) ?? messages
      if (attempt === undefined || attempt.signal !== signal) throw new Error('请求媒体投影缺少本次请求身份')
      attempt.projection = projectMedia(transformed, attempt.model, {
        blockImages: session.settingsManager.getBlockImages(),
        receipts: options.receipts?.() ?? []
      })
      const reference = options.referencePictures?.()
      if (reference !== undefined) {
        const { messageIndex, blockIndices } = referencePicturePositions(transformed, reference.inputId)
        const retained = new Set(attempt.projection.expectedImages.filter(image => image.messageIndex === messageIndex).map(image => image.blockIndex))
        attempt.referencePicturesRetained = reference.count === blockIndices.length && blockIndices.every(index => retained.has(index))
      }
      return projectReferenceMessages(attempt.projection.messages)
    } catch (error) {
      if (attempt !== undefined) attempt.active = false
      if (current === attempt) current = undefined
      throw error
    }
  }
  const removeStreamSeat = registerStreamSeat(streamOwner, manager.getSessionId(), (model, streamOptions) => {
    const attempt = current
    const dialogue = attempt !== undefined && attempt.active && attempt.signal !== undefined && streamOptions?.sessionId === manager.getSessionId()
      && streamOptions.signal === attempt.signal && `${model.provider}/${model.id}` === attempt.modelKey
    if (!dialogue) return streamOptions
    const previousPayload = streamOptions.onPayload
    const guarded = isAttachmentPayloadGuarded(previousPayload)
    return {
      ...streamOptions,
      onPayload: async (payload, payloadModel) => {
        const transformed = await previousPayload?.(payload, payloadModel)
        const effective = transformed === undefined ? payload : transformed
        // 主/子inspector直接前驱已在变换后检查；独立SDK或未知包装仍在本座兜底。
        if (!guarded) assertAttachmentRequest(effective, payloadModel)
        // 同一流的供应商降级可再次组装payload。每份均复核，任何不保真载荷永久撤销本次证明。
        // 保温复制的闭包只关联旧attempt，不读取新current；无法区分的非等价回调保守拒绝确认。
        if (attempt.active) {
          attempt.payloadSeen = true
          if (!payloadModel.input.includes('image') || session.settingsManager.getBlockImages()) attempt.payloadBlockedImages = true
          const projected = attempt.projection
          if (projected !== undefined && (projected.pendingReceipts.length > 0 || attempt.referencePicturesRetained === true)) {
            const actual = extractVerifiedPayloadImageSha256s(effective)
            attempt.unverifiable = actual.unverifiableImages
            attempt.finalPayloadImages = actual.imageCount
            attempt.finalPayloadMatchesProjection = payloadImagesMatchExpected(projected.expectedImageSha256s, actual)
            if (!payloadModel.input.includes('image') || session.settingsManager.getBlockImages()
              || !attempt.finalPayloadMatchesProjection) attempt.proofInvalidated = true
            if (!attempt.proofInvalidated) {
              attempt.verified = projected.pendingReceipts.map(receipt => receipt.receiptId)
            } else attempt.verified = []
          } else attempt.finalPayloadImages = countPayloadImages(effective)
        }
        return transformed
      }
    }
  })
  const unsubscribe = session.agent.subscribe(async event => {
    if (event.type !== 'message_end' || event.message.role !== 'assistant') return
    const attempt = current
    if (attempt === undefined || !attempt.active) return
    const entryId = committed.get(event.message)
    try {
      if (entryId === undefined) throw new Error('媒体请求的assistant尚未持久化')
      const projection = attempt.projection
      if (event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted' && attempt.payloadSeen && attempt.verified.length > 0) {
        for (const preview of await options.confirm?.(attempt.verified, entryId) ?? []) manager.appendCustomEntry('cogent.office-preview.v1', preview)
      }
      if (projection !== undefined && projection.omittedImages > 0) {
        const mark: MediaProjectionEntry = { version: 1, assistantEntryId: entryId, modelKey: attempt.modelKey,
          omittedImages: projection.omittedImages, retainedSignature: projection.retainedSignature }
        manager.appendCustomEntry(MEDIA_PROJECTION_ENTRY, mark)
      }
      if (projection !== undefined) options.projected?.({ ...projection.metrics, verifiedReceiptIds: attempt.verified, unverifiablePayloadImages: attempt.unverifiable,
        finalPayloadImages: attempt.finalPayloadImages, finalPayloadMatchesProjection: attempt.finalPayloadMatchesProjection,
        payloadBlockedImages: attempt.payloadBlockedImages,
        ...(attempt.referencePicturesRetained !== undefined &&
          (!attempt.referencePicturesRetained || attempt.proofInvalidated || attempt.finalPayloadMatchesProjection !== true ||
            event.message.stopReason === 'error' || event.message.stopReason === 'aborted') && { referencePicturesOmitted: true as const }) })
    } finally {
      attempt.active = false
      if (current === attempt) current = undefined
    }
  })
  const dispose = session.dispose.bind(session)
  session.dispose = () => {
    if (current !== undefined) current.active = false
    current = undefined
    removeStreamSeat()
    unsubscribe()
    dispose()
  }
}
