/**
 * 子会话座的结果回传（docs/计划/子会话座实现.md §3.7）：报告选取、字节上限截断、框架与结构化明细。
 * 模板文案住在 prompts/subagent.ts，这里只做选取与拼装的决定。
 *
 * 进入父上下文的每一条路径都套框架——前台的工具结果、后台的结算通知、续聊回执：
 * 报告是模型输出，不是用户消息（zcode a4b4445141eb core/tool/handlers/agent.ts:137-145 只在同步路径套，
 * Cogent 不留这个缺口）。四道防线：横幅、框架、缩进、转义，分别在 subagentHostMessage、
 * frameReport 与 wrapSystemReminder 里。
 */
import type { SubagentCallRecord, SubagentStatus, SubagentState, SubagentUsage, SubagentUsageSummary } from '../../../protocol'
import { frameReport, settlementHeadline, SUBAGENT_PARTIAL_NOTE, SUBAGENT_USER_STOPPED_GUIDANCE } from '../prompts/subagent'
import type { ActivationOutcome } from './activation'
import { statusForStopReason } from './policy'

/** 结果、通知与续聊回执共用的字节上限（zcode core/tool/handlers/agent.ts:26、core/runtime-task/notification.ts:17 同值） */
export const MAX_RESULT_BYTES = 120_000

/** 截断说明放在正中间：模型先看到结论的开头，也保得住结尾的文件路径与后续建议 */
const TRUNCATION_MARK = '\n…（报告过长，中间部分已截断；完整过程在子会话的对话里，可让它续聊）…\n'
/** 中部截断时头部占的份额，余量给尾部 */
const HEAD_SHARE = 0.8

/** 从头按字节预算取，按码点前进，不劈开代理对 */
function headOf(text: string, bytes: number): string {
  let size = 0
  let end = 0
  for (const code of text) {
    const length = Buffer.byteLength(code, 'utf8')
    if (size + length > bytes) break
    size += length
    end += code.length
  }
  return text.slice(0, end)
}

/** 从末尾按字节预算取，按码点回退，不劈开代理对 */
function tailOf(text: string, bytes: number): string {
  let size = 0
  let end = text.length
  while (end > 0) {
    // 末位若是低位代理项，它与其前的高位代理项是一个码点
    const before = end >= 2 ? text.charCodeAt(end - 2) : 0
    const start = before >= 0xd800 && before <= 0xdbff ? end - 2 : end - 1
    const length = Buffer.byteLength(text.slice(start, end), 'utf8')
    if (size + length > bytes) break
    size += length
    end = start
  }
  return text.slice(end)
}

/** 按字节上限做中部截断：头部按份额先取，余量全给尾部；切点都落在码点边界 */
export function truncateToBytes(text: string, maxBytes = MAX_RESULT_BYTES): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  const budget = Math.max(0, maxBytes - Buffer.byteLength(TRUNCATION_MARK, 'utf8'))
  const head = headOf(text, Math.floor(budget * HEAD_SHARE))
  return { text: `${head}${TRUNCATION_MARK}${tailOf(text, budget - Buffer.byteLength(head, 'utf8'))}`, truncated: true }
}

// ———— 选取与拼装 ————

/** 子会话记录里回传要用的事实 */
export interface ReportSource {
  name: string
  type: string
  childSessionId: string
}

/** 工具结果与结算共用的结构化明细（details.subagent；ToolCallRecord.subagent 的来源） */
export interface SubagentDetails extends SubagentCallRecord {
  status: SubagentStatus
  turns: number
  durationMs: number
  usage: SubagentUsage | undefined
  /** 报告因超过字节上限被截断 */
  truncated: boolean
  /** 结束原因为 error 时的说明 */
  error?: string
}

/** 用量小块（zcode core/tool/handlers/agent.ts:154-164 的 <usage> 同形） */
function usageBlock(details: SubagentDetails): string {
  return [
    '<usage>',
    ...(details.usage !== undefined ? [`subagent_tokens: ${details.usage.totalTokens}`] : []),
    `turns: ${details.turns}`,
    `duration_ms: ${details.durationMs}`,
    '</usage>'
  ].join('\n')
}

/**
 * 一次激活的模型可见报告：取最后一条非空助手正文；失败或被中止时取已有的最后正文并注明未完成
 * （zcode core/subagent/runner.ts:2822-2845 同则）。resumable = false 时不说「可以继续指挥它」：
 * 技能 fork 是一次性的子会话，结束后不能再续聊。
 */
export function resolveReport(
  outcome: ActivationOutcome,
  source: ReportSource,
  options: { resumable?: boolean } = {}
): { text: string; details: SubagentDetails; usage: SubagentUsageSummary } {
  const status = statusForStopReason(outcome.stopReason)
  const picked = truncateToBytes(outcome.text)
  const body =
    picked.text === ''
      ? status === 'completed' ? '（子智能体已完成，但没有给出任何输出。）' : '（子智能体没有留下任何输出。）'
      : picked.text
  const details: SubagentDetails = {
    name: source.name,
    type: source.type,
    childSessionId: source.childSessionId,
    status,
    turns: outcome.turns,
    durationMs: outcome.durationMs,
    usage: outcome.usage,
    truncated: picked.truncated,
    ...(outcome.error !== undefined && { error: outcome.error })
  }
  const text = [
    ...(status !== 'completed' ? [SUBAGENT_PARTIAL_NOTE] : []),
    frameReport(source.name, body),
    ...(outcome.truncated ? ['（结尾消息因输出上限被截断，不是完整结论。）'] : []),
    ...(options.resumable === false ? [] : [`name: ${source.name}（用 send_message 的 to 填这个名字可以继续指挥它）`]),
    usageBlock(details)
  ].join('\n')
  return { text, details, usage: toSummary(outcome.usage, 1) }
}

/** 归到一个父回合的用量合计：calls = 结算的激活次数 */
export function toSummary(usage: SubagentUsage | undefined, calls: number): SubagentUsageSummary {
  return {
    calls,
    input: usage?.input ?? 0,
    output: usage?.output ?? 0,
    cacheRead: usage?.cacheRead ?? 0,
    cacheWrite: usage?.cacheWrite ?? 0,
    totalTokens: usage?.totalTokens ?? 0,
    ...(usage?.reasoning !== undefined && { reasoning: usage.reasoning }),
    ...(usage?.totalCost !== undefined && { totalCost: usage.totalCost }),
    ...(usage?.totalCostFromProvider !== undefined && { totalCostFromProvider: usage.totalCostFromProvider })
  }
}

/**
 * 结算通知正文（不含横幅与前缀）：首行按停止原因，随后是结尾消息；子会话最后动作是给父会话发消息时
 * 省略结尾，避免重复（deepseek subagent/src/continuation-messages.ts:106-129）。
 */
export function settlementBody(outcome: ActivationOutcome, source: ReportSource): string {
  const headline = settlementHeadline(source.name, outcome.stopReason, outcome.error, outcome.stopInitiator)
  const userStopGuidance =
    outcome.stopReason === 'cancelled' && outcome.stopInitiator === 'user' ? [SUBAGENT_USER_STOPPED_GUIDANCE] : []
  if (outcome.stopReason === 'error' && outcome.turns === 0) return `${headline}\n这次激活没有启动起来：${outcome.error ?? '未知原因'}`
  if (outcome.endedWithMessage) return [headline, ...userStopGuidance, '它结束前刚给你发过消息，这里不再重复它的结尾。'].join('\n')
  const picked = truncateToBytes(outcome.text)
  if (picked.text === '') return [headline, ...userStopGuidance, '它没有留下结尾消息。'].join('\n')
  return [
    headline,
    ...userStopGuidance,
    '它最后的消息：',
    frameReport(source.name, picked.text),
    ...(outcome.truncated || picked.truncated ? ['（结尾消息不完整：因过长或输出上限被截断；完整过程在它的对话里，可让它续聊）'] : [])
  ].join('\n')
}

/** 单行摘要（压平空白并封顶 160 字符；空白返回 undefined） */
export function oneLineSummary(raw: string): string | undefined {
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  if (singleLine === '') return undefined
  return singleLine.length > 160 ? `${singleLine.slice(0, 160).trimEnd()}…` : singleLine
}

/** 结算通知头用的一行结果预览（取正文或错误；空白则返回 undefined 交由 UI 兜底） */
export function settlementSummary(outcome: ActivationOutcome): string | undefined {
  return oneLineSummary(outcome.text.trim() !== '' ? outcome.text : outcome.error ?? '')
}

/** 重启对账后要在说明里点名的子会话 */
export function lostNames(records: readonly Pick<SubagentState, 'name' | 'status'>[]): string[] {
  return records.filter((record) => record.status === 'lost').map((record) => record.name)
}
