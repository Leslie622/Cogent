/**
 * M0a 重试状态文案格式化（对齐 t3code：同 ID 原地流转、静态等待时长、无每秒跳动倒计时、长报错不挤标题行）。
 * 纯函数，无组件、无 store。
 */
import type { RetryCategory, RetryState } from '@shared/renderer-contracts'

export function formatRetryCategory(category: RetryCategory): string {
  switch (category) {
    case 'rate_limit': return '限流'
    case 'timeout': return '超时'
    case 'server_error': return '服务异常'
    case 'network': return '网络中断'
    case 'quota': return '额度不足'
    case 'auth': return '鉴权失败'
    case 'unknown': return '暂时故障'
  }
}

/** 静态等待时长文案（无每秒倒计时，避免重绘抖动和吸底冲突）。 */
export function formatRetryDelay(delayMs: number | undefined): string | undefined {
  if (delayMs === undefined || !Number.isFinite(delayMs) || delayMs <= 0) return undefined
  if (delayMs < 1_000) return `约 ${Math.round(delayMs)}ms 后重试`
  const seconds = delayMs / 1_000
  const formatted = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1).replace(/\.0$/, '')
  return `约 ${formatted}s 后重试`
}

/** 次数进度：已知上限显示 1/3，缺失时只写第 1 次。 */
export function formatRetryProgress(state: Pick<RetryState, 'retryIndex' | 'maxRetries'>): string {
  return state.maxRetries !== undefined && state.maxRetries > 0
    ? `${state.retryIndex}/${state.maxRetries}`
    : `第 ${state.retryIndex} 次`
}

/** 工作行 / 压缩条 / 子会话来源行的一行原地状态文案（不混入长报错全文）。 */
export function formatRetryLine(state: RetryState): string {
  const progress = formatRetryProgress(state)
  const category = formatRetryCategory(state.category)
  if (state.status === 'waiting') {
    const delay = formatRetryDelay(state.retryDelayMs)
    return delay !== undefined
      ? `正在重试（${progress}）· ${category}，${delay}`
      : `正在重试（${progress}）· ${category}`
  }
  if (state.status === 'retrying') return `正在重试（${progress}）· ${category}`
  if (state.status === 'recovered') return `已恢复（${progress} 次重试）`
  if (state.status === 'stopped') return `已停止（${progress}）`
  return `重试失败（${progress}）· ${category}`
}

/** 终态也保留版本水位，防 recovered/stopped/failed 之后迟到的旧 waiting 事件把重试态复活。 */
export interface RetryWatermark {
  itemId: string
  operationId: string
  revision: number
}

export function applyRetryUpdate(
  current: RetryState | undefined,
  watermark: RetryWatermark | undefined,
  incoming: RetryState,
  options?: { activeRunId?: string }
): { state: RetryState | undefined; watermark: RetryWatermark | undefined } {
  // 对话/子会话重试必须校验当前运行归属：旧运行晚到的事件不得覆盖新运行或已收口状态。
  if (
    incoming.scope !== 'compaction' &&
    options?.activeRunId !== undefined &&
    incoming.runId !== undefined &&
    incoming.runId !== options.activeRunId
  ) {
    return { state: current, watermark }
  }
  const isActive = incoming.status === 'waiting' || incoming.status === 'retrying'
  // 正在活跃的操作不得被另一操作的终态事件清除（防旧压缩 failed 清掉新压缩 waiting）。
  if (current !== undefined && incoming.operationId !== current.operationId) {
    if (!isActive) return { state: current, watermark }
    if (incoming.scope === 'compaction' && incoming.revision <= current.revision) {
      return { state: current, watermark }
    }
  }
  if (
    watermark !== undefined &&
    (watermark.itemId === incoming.itemId || watermark.operationId === incoming.operationId) &&
    incoming.revision <= watermark.revision
  ) {
    return { state: current, watermark }
  }
  const nextWatermark: RetryWatermark = {
    itemId: incoming.itemId,
    operationId: incoming.operationId,
    revision: incoming.revision
  }
  return {
    state: isActive ? incoming : undefined,
    watermark: nextWatermark
  }
}

/** 按版本水位合并重试状态（兼容单值调用方；需保留终态水位时请使用 applyRetryUpdate）。 */
export function mergeRetryState(current: RetryState | undefined, incoming: RetryState): RetryState | undefined {
  const watermark = current === undefined ? undefined : { itemId: current.itemId, operationId: current.operationId, revision: current.revision }
  return applyRetryUpdate(current, watermark, incoming).state
}

/** 从 JSON 嵌套错误对象提取可读短句（对齐 t3code ThreadErrorBanner）；非 JSON 返回 undefined。 */
export function extractNestedErrorMessage(raw: string): string | undefined {
  const trimmed = raw.trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
    let cur: unknown = parsed
    for (let depth = 0; depth < 4 && cur !== null && typeof cur === 'object'; depth++) {
      const rec = cur as Record<string, unknown>
      if (typeof rec.message === 'string' && rec.message.trim() !== '') return rec.message.trim()
      if (typeof rec.error === 'string' && rec.error.trim() !== '') return rec.error.trim()
      cur = rec.error
    }
  } catch {
    return undefined
  }
  return undefined
}
