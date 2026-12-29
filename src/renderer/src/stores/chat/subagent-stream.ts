/**
 * 子会话过程直播（docs/模块/子会话座.md）：把 `subagents.stream` 的事件流转译进子会话自己的会话桶。
 *
 * 桶键是子会话 id——与主会话同一套桶、同一份 30ms 增量批处理（messageDeltas 按 sessionId 键），
 * 过程页与主页因此共用同一条渲染链（features/home/ConversationStream）。对照 zcode 按子会话 id
 * 订阅它自己的会话流（a4b4445141eb packages/ui/src/v4/sessionDataLayer.ts:72-76）。
 * 这类桶永不成为活动会话，永不被历史水合。
 *
 * 直播项是缓存：激活结束时宿主带权威转录下发终态（messages 在场 = 整段替换），「刚跑完」与
 * 「重开标签」看到的是同一份投影；渲染层在子会话跑到一半时重载，回查到的转录缺在途那一轮，
 * 终态自愈。
 *
 * 桶的生命周期（与 store.ts 的 historyLoads、archivedBuckets 同一手法，模块级登记）：在跑的
 * 子会话桶始终保留——中途点开就是完整过程；终态到达或过程页卸载时，没人看又不在跑的桶即删。
 * 直播事件对所有订阅者推送、不做按需订阅，回收只在渲染层这一侧。
 */
import type { EngineEvent, SubagentState } from '@/env.d'
import { applyRetryUpdate } from '@/lib/retry-display'
import { appendInput, appendToolStart, bindCallRows, completeTool, flattenSegments, progressTool, replaceSubagentTranscript } from './flatten'
import { dropBucket, messageDeltas, patchBucket, recordTurnOutcome, useChatStore } from './store'
import type { MessageItem, RunOutcome, ToolItem } from './types'

/** subagents.stream 的信封：sessionId 是父会话（目录的归属），subagentId 才是桶键 */
type StreamParams = Extract<EngineEvent, { method: 'subagents.stream' }>['params']
type StreamEvent = StreamParams['event']
type Terminal = Extract<StreamEvent, { method: 'run.completed' | 'run.failed' }>

/** 过程页的观看登记：子会话 id → 打开着的标签数 */
const watchers = new Map<string, number>()

/** 每个子会话本次运行的改动回合 id（run.started 给，终态清）：直播期的输入气泡据此带回合身份——
 *  过程页的本轮改动条、产物与文件入口的作用域都按它查父会话的桶，直播中与结束后同一套 */
const runs = new Map<string, string>()

/** 已结束的运行 id（按子会话登记）：防止终态后的迟到 retry.changed 重新调用 ensureLive 把 running 复活 */
const finishedRuns = new Map<string, Set<string>>()

/** 已知子会话桶键集合（含尚未写进父会话目录快照的孤立直播桶与过程页回查桶），供断线统一回收 */
const childBuckets = new Set<string>()

/** 过程页挂载/卸载：登记/注销观看。注销时没人看又不在跑的桶即删 */
export function watchSubagent(childId: string): () => void {
  childBuckets.add(childId)
  watchers.set(childId, (watchers.get(childId) ?? 0) + 1)
  return () => {
    const left = (watchers.get(childId) ?? 1) - 1
    if (left > 0) {
      watchers.set(childId, left)
      return
    }
    watchers.delete(childId)
    // 同一拍里又挂回来（StrictMode 的双挂载）就不回收：推迟到微任务再判
    queueMicrotask(() => collectIfIdle(childId))
  }
}

/** 没人看且不在跑的桶即删；在跑的留着（中途点开就是完整过程） */
function collectIfIdle(childId: string): void {
  if (watchers.has(childId)) return
  if (useChatStore.getState().bySession[childId]?.runtime.running === true) return
  childBuckets.delete(childId)
  runs.delete(childId)
  dropBucket(childId)
}

/** Host 连接断开：终态可能在断开期间错过，手里的直播项不再可信——整批回收（含未入父目录的孤立桶与 runs 映射），重连后回查转录 */
export function releaseChildBuckets(): void {
  const ids = new Set<string>([...childBuckets, ...runs.keys()])
  for (const bucket of Object.values(useChatStore.getState().bySession)) {
    for (const subagent of bucket?.subagents ?? []) ids.add(subagent.id)
  }
  runs.clear()
  finishedRuns.clear()
  childBuckets.clear()
  for (const id of ids) dropBucket(id)
}

/** 一次运行开始：带历史快照就整段落桶（读不出转录时宿主不带，保留手里的内容），置运行位；收到 run.started 即视为本次历史已对齐 */
function begin(childId: string, messages: MessageItem[] | undefined, markLoaded: boolean): void {
  childBuckets.add(childId)
  useChatStore.setState((state) => patchBucket(state, childId, (bucket) => ({
    ...bucket,
    ...(messages !== undefined && { messages }),
    ...(markLoaded && { historyLoaded: true }),
    runtime: { ...bucket.runtime, running: true, stopping: false, lastRunOutcome: null, lastError: null, retry: undefined, compactionRetry: undefined }
  })))
}

/** 没赶上 run.started（渲染层在子会话跑到一半时重载）：任何直播事件到达都激活运行位并保留 historyLoaded 以便回查补齐前文 */
function ensureLive(childId: string): void {
  if (useChatStore.getState().bySession[childId]?.runtime.running !== true) begin(childId, undefined, false)
}

/** 终态不带权威转录（宿主读不出转录）：把手里的直播项就地封口——半截占位定格、没跑完的工具卡标 blocked */
function sealLiveItems(list: MessageItem[]): MessageItem[] {
  // 带注解的中间变量锚定字面量联合：spread 字面量的属性会被 TS 展宽成 string
  const blocked: ToolItem['status'] = 'blocked'
  return list.map((item): MessageItem => {
    if (item.type === 'tool') return item.status === 'running' ? { ...item, status: blocked } : item
    if (item.type === undefined && item.role === 'assistant' && item.placeholder) return { ...item, placeholder: false }
    return item
  })
}

/** 终态：权威转录整段替换直播项，回合结果记在末回合，运行位复位；没人看的桶随手回收 */
function finish(childId: string, event: Terminal, outcome: RunOutcome): void {
  useChatStore.setState((state) => {
    // 没有本地桶（没人看过，也没赶上直播）：终态不必凭空建桶，过程页打开时回查
    const bucket = state.bySession[childId]
    if (bucket === undefined) return state
    const messages = event.params.messages === undefined
      ? sealLiveItems(bucket.messages)
      : replaceSubagentTranscript(bucket.messages, event.params.messages, event.params.runId)
    // 回合结果只记在本次运行自己的输入气泡上（直播 id 带 runId 前缀）：刚起就失败的运行没有输入气泡，
    // 记到末尾的话会把上一轮早已完成的历史回合改标成「已停止 / 出错了」
    const last = messages.findLast((item) => item.type === undefined && item.role === 'user')
    const ownInput = last !== undefined && last.type === undefined && last.id.startsWith(`${event.params.runId}:`)
    return {
      bySession: {
        ...state.bySession,
        [childId]: {
          ...bucket,
          messages,
          ...(event.params.messages !== undefined && { historyLoaded: true }),
          turnOutcomes: ownInput ? recordTurnOutcome({ ...bucket, messages }, outcome) : bucket.turnOutcomes,
          runtime: {
            ...bucket.runtime,
            running: false,
            // 停止与终态赛跑（终态先到）：停止位一并消费
            stopping: false,
            lastRunOutcome: outcome,
            retry: undefined,
            compactionRetry: undefined,
            retryWatermark: {
              ...bucket.runtime.retryWatermark,
              dialogue: { itemId: '', operationId: event.params.runId, revision: Number.MAX_SAFE_INTEGER }
            },
            lastError: event.method === 'run.failed' && event.params.reason === 'error' ? event.params.message : null
          }
        }
      }
    }
  })
  let ended = finishedRuns.get(childId)
  if (ended === undefined) {
    ended = new Set()
    finishedRuns.set(childId, ended)
  }
  ended.add(event.params.runId)
  if (ended.size > 32) {
    const oldest = ended.values().next().value
    if (oldest !== undefined) ended.delete(oldest)
  }
  runs.delete(childId)
  collectIfIdle(childId)
}

/** 引擎事件订阅的唯一入口（events.ts 转来）：一个子会话一条 run.started … 终态 的有序事件流 */
export function consumeSubagentStream(params: StreamParams): void {
  const childId = params.subagentId
  const event = params.event
  if (event.method === 'message.delta') {
    // 与主会话同一份增量批处理：按子会话 id 键入队，30ms 一拍。
    // 没赶上 run.started（渲染层在子会话跑到一半时重载）也按直播呈现：有增量就有运行（保持 historyLoaded 为假以便打开过程页时补齐前文）
    ensureLive(childId)
    messageDeltas.enqueue({ sessionId: childId, ...event.params })
    return
  }
  // 非连续事件先排空该子会话的在途增量：别的写入一换 messages 的引用，在途的批就被 store 的订阅丢弃
  messageDeltas.flush(childId)
  switch (event.method) {
    case 'retry.changed': {
      const incoming = { sessionId: childId, ...event.params }
      const activeRunId = runs.get(childId)
      // 先校验归属与水位，再决定是否激活直播桶：已结束或旧运行的迟到重试事件不得把子会话重新标为 running。
      if (incoming.scope !== 'compaction' && incoming.runId !== undefined) {
        if (activeRunId !== undefined && incoming.runId !== activeRunId) return
        if (activeRunId === undefined && finishedRuns.get(childId)?.has(incoming.runId) === true) return
      }
      const existingBucket = useChatStore.getState().bySession[childId]
      const slot = incoming.scope === 'compaction' ? 'compaction' : 'dialogue'
      const current = existingBucket === undefined ? undefined : slot === 'compaction' ? existingBucket.runtime.compactionRetry : existingBucket.runtime.retry
      const watermark = existingBucket?.runtime.retryWatermark?.[slot]
      const next = applyRetryUpdate(current, watermark, incoming, { activeRunId })
      if (next.state === undefined && next.watermark === watermark) return
      if (next.state !== undefined) ensureLive(childId)
      else if (existingBucket === undefined) return
      useChatStore.setState((state) => patchBucket(state, childId, (bucket) => ({
        ...bucket,
        runtime: {
          ...bucket.runtime,
          ...(slot === 'compaction' ? { compactionRetry: next.state } : { retry: next.state }),
          retryWatermark: { ...bucket.runtime.retryWatermark, [slot]: next.watermark }
        }
      })))
      return
    }
    case 'run.started': {
      // 改动回合 id 留给随后的输入气泡当回合身份（与转录投影里用户消息的 turnId 同一个值）
      runs.set(childId, event.params.runId)
      const siblings = useChatStore.getState().bySession[params.sessionId]?.subagents ?? []
      begin(childId, event.params.messages === undefined ? undefined : bindCallRows(flattenSegments(event.params.messages), siblings), true)
      return
    }
    case 'input.delivered': {
      ensureLive(childId)
      const { messageId, text, timestamp } = event.params
      const runId = runs.get(childId)
      useChatStore.setState((state) => patchBucket(state, childId, (bucket) => ({
        ...bucket,
        messages: appendInput(bucket.messages, { id: messageId, role: 'user', content: text, timestamp, ...(runId !== undefined && { turnId: runId }) })
      })))
      return
    }
    case 'tool.started':
      ensureLive(childId)
      useChatStore.setState((state) => patchBucket(state, childId, (bucket) => ({ ...bucket, messages: appendToolStart(bucket.messages, event.params) })))
      return
    case 'tool.progress':
      ensureLive(childId)
      useChatStore.setState((state) => patchBucket(state, childId, (current) => ({ ...current, messages: progressTool(current.messages, event.params.callId, event.params.text) })))
      return
    case 'tool.completed':
      ensureLive(childId)
      useChatStore.setState((state) => patchBucket(state, childId, (current) => ({ ...current, messages: completeTool(current.messages, event.params) })))
      return
    case 'run.completed':
      finish(childId, event, 'completed')
      return
    case 'run.failed':
      finish(childId, event, event.params.reason === 'aborted' ? 'stopped' : 'failed')
      return
  }
}

/**
 * 停止钮（过程页页头与会话状态浮窗共用）：先乐观置停止位——过程中行显示「正在停止」，与主页的
 * abort 同则；终态到达时消费。是否在跑以目录里的状态为准（运行的权威来源），不看桶——过程页没
 * 打开过就没有桶，停止照样要发。引擎拒绝只收本次操作：运行位不动，错误落子会话桶的错误条
 */
export async function stopSubagent(parentSessionId: string, childId: string, activeHint = false): Promise<void> {
  messageDeltas.flush(childId)
  const statusOf = (): SubagentState['status'] | undefined =>
    useChatStore.getState().bySession[parentSessionId]?.subagents.find((subagent) => subagent.id === childId)?.status
  const active = (status: SubagentState['status'] | undefined): boolean => status === 'running' || status === 'queued'
  // 没有在跑的激活就不产生停止请求（停止钮对空闲行是幂等的空操作）；目录还没到时退回桶的运行位或回查活跃提示
  if (!active(statusOf()) && !activeHint && useChatStore.getState().bySession[childId]?.runtime.running !== true) return
  const stop = (): void => {
    useChatStore.setState((state) => {
      // 过程页没打开过就没有桶：停止位不必凭空建桶
      const bucket = state.bySession[childId]
      if (bucket === undefined) return state
      return patchBucket(state, childId, (current) => ({ ...current, runtime: { ...current.runtime, stopping: true } }))
    })
  }
  const release = (error: string | null): void => {
    useChatStore.setState((state) => {
      const bucket = state.bySession[childId]
      // 终态已经收过停止位，或桶已回收：不再回写
      if (bucket === undefined || !bucket.runtime.stopping) return state
      return patchBucket(state, childId, (current) => ({
        ...current, runtime: { ...current.runtime, stopping: false, lastError: error ?? current.runtime.lastError }
      }))
    })
  }
  stop()
  try {
    await window.cogent.engineRequest('session.subagentInterrupt', { sessionId: parentSessionId, subagentId: childId })
    // 此刻已不在跑（停止与终态赛跑、终态先到又错过了停止位）：没有终态来消费，自己收
    if (!active(statusOf())) release(null)
  } catch (error) {
    release(error instanceof Error ? error.message : String(error))
  }
}
