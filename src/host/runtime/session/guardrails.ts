/**
 * M1a 循环防呆软提醒（纯逻辑，零 pi 依赖；对齐 zcode model-anomaly.ts 与 deepseek-harness repeat-tool-reminder）。
 * 只产生注入给模型的隐藏提醒文本（不产生用户气泡、不触发硬熔断）。
 */
import { createHash } from 'node:crypto'

export const TOOL_TURN_REMINDER_AT = 40
export const REPEAT_REMINDER_COUNTS = [3, 5] as const
export const AB_REPEAT_CYCLES = 3
export const AB_WINDOW_TURNS = 12
export const FAILURE_STREAK_REMINDER_AT = 4
export const MAX_WARNINGS_PER_TURN = 3

/** 等待/查询类工具单独成轮时打断连续重复/AB/失败序列（仍计入总工具轮次）。 */
export const WAITING_TOOLS = new Set(['wait_agent', 'list_agents'])

export type SoftReminderKind = 'tool_turns' | 'repeat' | 'ab_repeat' | 'failure_streak'

export interface ToolTurnCallObservation {
  name: string
  arguments: unknown
  isError: boolean
  /** 模型实际可见的完整结果文本（摘要用，不原样保存进状态或日志） */
  resultText: string
  /** 结果截断、图片缺失或副作用不明时设为 true（不推进重复/AB 确定计数） */
  uncertain?: boolean
  /** 用户拒绝或主动中止（不计入连续失败） */
  userRejectedOrAborted?: boolean
}

export interface ToolTurnObservation {
  calls: readonly ToolTurnCallObservation[]
}

export interface LoopGuardOptions {
  toolTurnReminderAt?: number
  repeatReminderCounts?: readonly number[]
  abRepeatCycles?: number
  failureStreakReminderAt?: number
  maxWarningsPerTurn?: number
}

/** 从 tool_execution_end 的结果提取完整观察（不经展示层 200 字符截断；图片/截断保守标 uncertain）。 */
export function extractToolObservation(
  result: unknown,
  isError: boolean,
  stopRequested: boolean
): Pick<ToolTurnCallObservation, 'isError' | 'resultText' | 'uncertain' | 'userRejectedOrAborted'> {
  const rec = result !== null && typeof result === 'object' ? (result as { content?: unknown; details?: unknown }) : undefined
  const content = Array.isArray(rec?.content) ? rec.content : []
  const textParts: string[] = []
  let hasNonText = false
  for (const item of content) {
    if (item !== null && typeof item === 'object') {
      const block = item as { type?: unknown; text?: unknown }
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
        continue
      }
    }
    hasNonText = true
  }
  const resultText = textParts.join('\n')
  const details = rec?.details !== null && typeof rec?.details === 'object' ? (rec.details as Record<string, unknown>) : undefined
  const detailTruncated =
    details?.truncated === true ||
    details?.truncation !== undefined ||
    typeof details?.fullOutputPath === 'string'
  const textTruncated = resultText.includes('[工具输出已截断') || resultText.includes('Output truncated')
  const uncertain = hasNonText || detailTruncated || textTruncated
  const userRejectedOrAborted = stopRequested || (isError && resultText.startsWith('用户拒绝了本次操作'))
  return {
    isError,
    resultText,
    ...(uncertain && { uncertain: true }),
    ...(userRejectedOrAborted && { userRejectedOrAborted: true })
  }
}

/** 仅对对象键递归排序，数组顺序保留。 */
export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeValue((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function stableJson(value: unknown): string {
  try {
    const canonical = canonicalizeValue(value)
    if (canonical === undefined) return 'undefined'
    return JSON.stringify(canonical)
  } catch {
    return '[unserializable]'
  }
}

function batchDigest(calls: readonly ToolTurnCallObservation[]): string {
  const tuples = calls.map((call) => JSON.stringify([
    call.name,
    sha256(stableJson(call.arguments)),
    call.isError,
    sha256(call.resultText)
  ]))
  // 完整元组排序并保留重复项数量，绝不分开排序参数与结果。
  tuples.sort()
  return sha256(JSON.stringify(tuples))
}

function reminderMessage(kind: SoftReminderKind, count: number, toolNames: readonly string[]): string {
  const label = [...new Set(toolNames)].slice(0, 3).join(', ')
  switch (kind) {
    case 'tool_turns':
      return `系统提示：本回合已执行 ${count} 轮工具调用。请先核对当前进展，若已接近完成请收尾；若遇阻塞请换一种做法或说明卡点，避免盲目继续调用。`
    case 'repeat':
      return `系统提示：连续 ${count} 轮发起了完全相同的工具调用且得到了相同结果（${label}）。不要原样重复该调用，请基于已有结果推进下一步、换一种方式，或向用户说明阻塞原因。`
    case 'ab_repeat':
      return `系统提示：最近连续出现 ${count} 个交替重复的工具调用周期且结果未变化（${label}）。请跳出当前循环，重新检查前提或换一个思路。`
    case 'failure_streak':
      return `系统提示：已连续 ${count} 轮工具调用全部失败（${label}）。请停下来核对报错根因、参数或环境前提，再决定下一步操作。`
  }
}

export class LoopSoftReminderGuard {
  private readonly toolTurnReminderAt: number
  private readonly repeatReminderSet: Set<number>
  private readonly abRepeatCycles: number
  private readonly failureStreakReminderAt: number
  private readonly maxWarningsPerTurn: number

  private toolTurns = 0
  private warningsInjected = 0
  private toolTurnReminded = false
  private repeatDigest: string | undefined
  private repeatStreak = 0
  private recentDigests: string[] = []
  private failureStreak = 0
  private pendingReminders: string[] = []

  constructor(options: LoopGuardOptions = {}) {
    this.toolTurnReminderAt = options.toolTurnReminderAt ?? TOOL_TURN_REMINDER_AT
    this.repeatReminderSet = new Set(options.repeatReminderCounts ?? REPEAT_REMINDER_COUNTS)
    this.abRepeatCycles = options.abRepeatCycles ?? AB_REPEAT_CYCLES
    this.failureStreakReminderAt = options.failureStreakReminderAt ?? FAILURE_STREAK_REMINDER_AT
    this.maxWarningsPerTurn = options.maxWarningsPerTurn ?? MAX_WARNINGS_PER_TURN
  }

  get totalToolTurns(): number {
    return this.toolTurns
  }

  get injectedWarningCount(): number {
    return this.warningsInjected
  }

  private breakSequences(): void {
    this.repeatDigest = undefined
    this.repeatStreak = 0
    this.recentDigests = []
    this.failureStreak = 0
  }

  private queueReminder(kind: SoftReminderKind, count: number, toolNames: readonly string[]): SoftReminderKind | undefined {
    if (this.warningsInjected >= this.maxWarningsPerTurn) return undefined
    this.warningsInjected += 1
    this.pendingReminders.push(reminderMessage(kind, count, toolNames))
    return kind
  }

  private hasTrailingAbRepeat(): boolean {
    const needed = this.abRepeatCycles * 2
    if (this.recentDigests.length < needed) return false
    const tail = this.recentDigests.slice(-needed)
    const a = tail[0]
    const b = tail[1]
    if (a === b) return false
    for (let i = 0; i < needed; i += 2) {
      if (tail[i] !== a || tail[i + 1] !== b) return false
    }
    return true
  }

  /**
   * 消费一轮工具观察结果，返回本轮新入队的软提醒类型（受每回合 3 次上限约束）。
   * 不产生用户气泡、不抛错、不触发硬熔断。
   */
  recordTurn(observation: ToolTurnObservation): SoftReminderKind[] {
    const calls = observation.calls
    if (calls.length === 0) return []
    this.toolTurns += 1
    const emitted: SoftReminderKind[] = []
    const toolNames = calls.map((call) => call.name)

    if (!this.toolTurnReminded && this.toolTurnReminderAt > 0 && this.toolTurns >= this.toolTurnReminderAt) {
      this.toolTurnReminded = true
      const queued = this.queueReminder('tool_turns', this.toolTurns, toolNames)
      if (queued !== undefined) emitted.push(queued)
    }

    // 单独的等待/状态查询轮打断连续序列，仍计入总工具轮次。
    if (calls.every((call) => WAITING_TOOLS.has(call.name))) {
      this.breakSequences()
      return emitted
    }

    const hasUserRejection = calls.some((call) => call.userRejectedOrAborted === true)
    if (!hasUserRejection && calls.every((call) => call.isError)) {
      this.failureStreak += 1
      if (this.failureStreakReminderAt > 0 && this.failureStreak === this.failureStreakReminderAt) {
        const queued = this.queueReminder('failure_streak', this.failureStreak, toolNames)
        if (queued !== undefined) emitted.push(queued)
      }
    } else {
      this.failureStreak = 0
    }

    // 截断、图片缺失或副作用不明时保守跳过确定重复/AB 判定。
    if (calls.some((call) => call.uncertain === true)) {
      this.repeatDigest = undefined
      this.repeatStreak = 0
      this.recentDigests = []
      return emitted
    }

    const digest = batchDigest(calls)
    if (this.repeatDigest === digest) {
      this.repeatStreak += 1
    } else {
      this.repeatDigest = digest
      this.repeatStreak = 1
    }
    if (this.repeatReminderSet.has(this.repeatStreak)) {
      const queued = this.queueReminder('repeat', this.repeatStreak, toolNames)
      if (queued !== undefined) emitted.push(queued)
    }

    this.recentDigests.push(digest)
    if (this.recentDigests.length > AB_WINDOW_TURNS) {
      this.recentDigests.shift()
    }
    if (this.abRepeatCycles > 0 && this.hasTrailingAbRepeat()) {
      const queued = this.queueReminder('ab_repeat', this.abRepeatCycles, toolNames)
      if (queued !== undefined) emitted.push(queued)
    }

    return emitted
  }

  /** 在下一次逻辑请求前取出并清空待注入的隐藏提醒文本。 */
  consumePendingReminder(): string | undefined {
    if (this.pendingReminders.length === 0) return undefined
    const joined = this.pendingReminders.join('\n')
    this.pendingReminders = []
    return joined
  }
}
