/**
 * 单次激活（docs/模块/子会话座.md）：子会话一次运行纪元在宿主侧的账本——轮数、用量、
 * 活动镜像、前台无活动看门狗与结束原因。只消费 child-bridge 折叠好的 ChildEvent，零 pi 依赖。
 *
 * 三道闸这里管两道：maxTurns 按 turn_end 计数，达限即中止；前台子会话的无活动看门狗
 * （zcode a4b4445141eb core/subagent/runner.ts:1678-1763），后台子会话不设，结束后失效。
 * 第三道——后台停滞提醒——在 settlement.ts，只读这里的「停滞进展」时间戳。
 *
 * 两套进展记账，口径不同、不要合并（2026-12 实读 zcode）：
 * - 看门狗活动：子会话的每一个事件都算（runtime/methods/subagent.ts:430 对每条子事件调
 *   reportActivity）——流式 token、bash 的流式心跳都让前台看门狗重新起算；
 * - 停滞进展：只有新的模型请求或回复、工具调用开始或结束、审批结束才算（background-stall.ts:5-11）
 *   ——卡死的命令也会一直发心跳，流式 token 也不单独算（模型流自己有空闲超时）。
 *
 * 状态不另设状态机：是否在跑、是否在等审批、结束原因都从事件派生（方案 §3.1）。
 */
import type { GuardrailReason, MessageUsage, SubagentActivity, SubagentStopReason, SubagentUsage } from '../../../protocol'
import type { ActivationLimits, ChildEvent, ChildStopRequest, StopInitiator } from './types'

/** 前台无活动看门狗：600 秒没有任何活动就中止（zcode core/subagent/runner.ts 同值） */
export const FOREGROUND_INACTIVITY_MS = 600_000

/** 单次激活最长运行时长兜底（毫秒，不含等待审批/提问）：默认 30 分钟 */
export const DEFAULT_MAX_DURATION_MS = 30 * 60_000

/** 活动镜像里正文尾部的长度上限：够看出在写什么，不成第二个转录 */
const TEXT_TAIL_CHARS = 200

export interface ActivationOutcome {
  stopReason: SubagentStopReason
  /** 本次激活最后一条非空助手正文；失败或被中止时是已有的最后正文，由调用方注明未完成 */
  text: string
  /** 末条助手回复被输出上限截断 */
  truncated: boolean
  turns: number
  usage: SubagentUsage | undefined
  durationMs: number
  /** 结束原因为 error 时的说明 */
  error: string | undefined
  /** M1b：硬熔断收尾原因（无原始错误体） */
  guardrailReason?: GuardrailReason
  /** stopReason === 'cancelled' 时的中止发起方；缺席表示归档或未标明的中止 */
  stopInitiator?: StopInitiator
  /** 临结束前最后一个是给父会话发的消息、之后没有再给出正文：结算通知据此省略结尾 */
  endedWithMessage: boolean
}

/** MessageUsage → SubagentUsage：去掉子会话归集这项只属于父消息的字段 */
export function toSubagentUsage(usage: MessageUsage): SubagentUsage {
  const { subagents: _subagents, ...rest } = usage
  return rest
}

export class Activation {
  private readonly startedAt = Date.now()
  private turns = 0
  private text = ''
  private truncated = false
  private usage: MessageUsage | undefined
  private stopRequest: ChildStopRequest | undefined
  private stopInitiator: StopInitiator | undefined
  private failure: string | undefined
  private guardrailReason: GuardrailReason | undefined
  private aborted = false
  private settled = false
  /** 挂起中的审批与提问个数（可并行工具调用各挂一个） */
  private pendingInteractions = 0
  private pendingKind: 'approval' | 'question' | undefined
  private runningTools = new Map<string, { name: string; summary: string }>()
  private tail = ''
  /** 事件序号：给父会话发消息与非空正文各记一个，比较两者先后得出「最后一个动作是不是发消息」 */
  private seq = 0
  private messageSeq: number | undefined
  private closingSeq = 0
  /** 停滞进展：时刻与序号。序号只被「真正的进展」推进，停滞提醒出队时据此核对「仍在跑且进展未变」 */
  private stallAt = this.startedAt
  private stallSeq = 0
  private watchdog: ReturnType<typeof setTimeout> | undefined
  /** 最长运行时长兜底：按纯运行时间扣减（审批与提问挂起期间停表） */
  private remainingDurationMs: number | undefined
  private durationStartedAt: number | undefined
  private durationTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly limits: ActivationLimits,
    /** 中止当前运行（bridge 的 abort）；先到先得，之后的原因不覆盖 */
    private readonly abort: (request: ChildStopRequest) => void
  ) {
    const rawMaxDuration = limits.maxDurationMs === undefined ? DEFAULT_MAX_DURATION_MS : limits.maxDurationMs
    this.remainingDurationMs = rawMaxDuration > 0 ? rawMaxDuration : undefined
    this.armWatchdog()
    this.armDurationTimer()
  }

  /** child-bridge 逐事件喂入；settled 之后的事件忽略 */
  handle(event: ChildEvent): void {
    if (this.settled) return
    switch (event.type) {
      case 'runStart':
      case 'inputDelivered':
        // 过程直播专用的两个信号（服务原样转发）：对账本只说明运行在推进，喂看门狗
        this.markProgress()
        return
      case 'turnStart':
        this.markProgress()
        this.markStallProgress()
        return
      case 'textDelta':
        this.tail = `${this.tail}${event.delta}`.slice(-TEXT_TAIL_CHARS)
        this.markProgress()
        return
      case 'thinkingDelta':
        // 思考增量与正文增量同是模型在出字，一样喂看门狗；活动镜像的正文尾部只收正文
        this.markProgress()
        return
      case 'turnEnd': {
        // 被中止的那一轮没有完整的模型往返，不计轮数（达限与看门狗的中止都会留下这样一轮收尾）
        if (event.stopReason !== 'aborted') this.turns++
        if (event.text.trim() !== '') {
          this.text = event.text.trim()
          this.closingSeq = ++this.seq
        }
        this.truncated = event.stopReason === 'length'
        this.usage = event.usage
        this.tail = ''
        this.runningTools.clear()
        this.markProgress()
        this.markStallProgress()
        // 达限：这一轮还要接着调工具就中止；不带工具调用的是自然收尾，不必打断
        if (this.limits.maxTurns !== undefined && this.limits.maxTurns > 0 && this.turns >= this.limits.maxTurns && event.toolCalls > 0) {
          this.requestStop('max_turns')
        }
        return
      }
      case 'toolStart':
        this.runningTools.set(event.callId, { name: event.name, summary: event.summary })
        this.markProgress()
        this.markStallProgress()
        return
      case 'toolProgress':
        // 流式心跳只喂看门狗：卡死的命令也会一直发心跳，不算停滞意义上的进展
        this.markProgress()
        return
      case 'toolEnd':
        this.runningTools.delete(event.callId)
        this.markProgress()
        this.markStallProgress()
        return
      case 'interactionStart':
        this.pendingInteractions++
        if (this.pendingInteractions === 1) {
          this.pendingKind = event.kind
          this.pauseDurationTimer()
        }
        // 等用户裁决不是子会话停滞：看门狗与时长预算都停表，否则用户想十分钟就会被判超时
        this.disarmWatchdog()
        return
      case 'interactionEnd':
        this.pendingInteractions = Math.max(0, this.pendingInteractions - 1)
        if (this.pendingInteractions === 0) {
          this.pendingKind = undefined
          this.armDurationTimer()
        }
        this.markProgress()
        this.markStallProgress()
        return
      case 'settled':
        this.settled = true
        this.aborted = event.aborted
        this.failure = event.error
        this.guardrailReason = event.guardrailReason
        this.disarmTimers()
        return
    }
  }

  /** 子会话给父会话发了一条消息（服务在 send_message 的工具执行里调用） */
  noteMessageToParent(): void {
    this.markProgress()
    // 与正文各占一个递增序号：比较两者先后得出「最后一个动作是不是发消息」
    this.messageSeq = ++this.seq
  }

  /** 用户或宿主发起的中止：过程页/浮窗停止、interrupt_agent、归档父会话、Host 退出 */
  requestStop(request: ChildStopRequest, initiator?: StopInitiator): void {
    if (this.settled || this.stopRequest !== undefined) return
    this.stopRequest = request
    this.stopInitiator = request === 'cancelled' ? initiator : undefined
    this.abort(request)
  }

  /** 没进入运行就失败（装配或首条消息被拒）：按 error 收口 */
  fail(message: string): void {
    this.settled = true
    this.failure = message
    this.disarmTimers()
  }

  /** 运行落定后取结果。结束原因优先取中止发起方，其次看 pi 的失败与中止标记 */
  finish(): ActivationOutcome {
    this.disarmTimers()
    const stopReason: SubagentStopReason = this.stopRequest ?? (this.failure === undefined ? (this.aborted ? 'cancelled' : 'completed') : 'error')
    return {
      stopReason,
      ...(stopReason === 'cancelled' && this.stopInitiator !== undefined && { stopInitiator: this.stopInitiator }),
      text: this.text,
      truncated: this.truncated,
      turns: this.turns,
      usage: this.usage === undefined ? undefined : toSubagentUsage(this.usage),
      durationMs: Date.now() - this.startedAt,
      error: this.failure,
      ...(this.guardrailReason !== undefined && { guardrailReason: this.guardrailReason }),
      endedWithMessage: this.messageSeq !== undefined && this.messageSeq > this.closingSeq
    }
  }

  /** 实时镜像（subagents.activity 的载荷）：第几轮、正在跑的工具、正文尾部 */
  get activity(): SubagentActivity {
    const running = [...this.runningTools.values()].at(-1)
    return {
      turn: this.turns,
      ...(running !== undefined && { tool: running }),
      ...(this.tail !== '' && { textTail: this.tail })
    }
  }

  get running(): boolean {
    return !this.settled
  }

  /** 挂起等待的种类（审批或提问上浮到父会话面板期间） */
  get waitingFor(): 'approval' | 'question' | undefined {
    return this.pendingKind
  }

  get turnCount(): number {
    return this.turns
  }

  /** 停滞进展：最近一次真正进展的时刻与序号；停滞提醒据此排程与核对 */
  get stallProgress(): { at: number; seq: number } {
    return { at: this.stallAt, seq: this.stallSeq }
  }

  private markProgress(): void {
    this.armWatchdog()
  }

  private markStallProgress(): void {
    this.stallAt = Date.now()
    this.stallSeq++
  }

  private armWatchdog(): void {
    this.disarmWatchdog()
    if (!this.limits.foreground || this.settled || this.pendingInteractions > 0) return
    this.watchdog = setTimeout(() => this.requestStop('inactivity'), this.limits.inactivityMs ?? FOREGROUND_INACTIVITY_MS)
    this.watchdog.unref()
  }

  private disarmWatchdog(): void {
    if (this.watchdog === undefined) return
    clearTimeout(this.watchdog)
    this.watchdog = undefined
  }

  private armDurationTimer(): void {
    this.disarmDurationTimer()
    if (this.remainingDurationMs === undefined || this.settled || this.pendingInteractions > 0) return
    if (this.remainingDurationMs <= 0) {
      this.requestStop('timeout')
      return
    }
    this.durationStartedAt = Date.now()
    this.durationTimer = setTimeout(() => this.requestStop('timeout'), this.remainingDurationMs)
    this.durationTimer.unref()
  }

  private pauseDurationTimer(): void {
    if (this.remainingDurationMs !== undefined && this.durationStartedAt !== undefined) {
      this.remainingDurationMs = Math.max(0, this.remainingDurationMs - Math.max(0, Date.now() - this.durationStartedAt))
    }
    this.durationStartedAt = undefined
    this.disarmDurationTimer()
  }

  private disarmDurationTimer(): void {
    if (this.durationTimer === undefined) return
    clearTimeout(this.durationTimer)
    this.durationTimer = undefined
  }

  private disarmTimers(): void {
    this.disarmWatchdog()
    this.disarmDurationTimer()
  }
}
