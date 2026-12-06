/**
 * 子会话的呈现辅助（子会话座）：状态一句话、用时与颜色点。会话状态浮窗与对话里的行
 * 共用同一套文案，避免两处对「运行到第几轮 / 等待审批」各说各话。
 * 纯函数，无组件、无 store。
 */
import { SKILL_TYPE_PREFIX, type SubagentActivity, type SubagentState } from '@shared/renderer-contracts'

/** 技能 fork（技能座 `context: fork`）在 wire 上的类型：`skill:<技能名>` */
export function isSkillForkType(type: string): boolean {
  return type.startsWith(SKILL_TYPE_PREFIX)
}

/** 类型名的呈现：技能 fork 显示成「技能 <技能名>」，其余原样 */
export function subagentTypeLabel(type: string): string {
  return isSkillForkType(type) ? `技能 ${type.slice(SKILL_TYPE_PREFIX.length)}` : type
}

/** 八色预设 → 装饰点底色（与协议 AGENT_COLORS 同集）。 */
export const SUBAGENT_COLOR_DOT: Record<NonNullable<SubagentState['color']>, string> = {
  red: 'bg-red-500', blue: 'bg-blue-500', green: 'bg-emerald-600', yellow: 'bg-yellow-500',
  purple: 'bg-purple-500', orange: 'bg-orange-500', pink: 'bg-pink-500', cyan: 'bg-cyan-500'
}

/** 定义头像的图标色与装饰点共用八色身份。 */
export const SUBAGENT_COLOR_TEXT: Record<NonNullable<SubagentState['color']>, string> = {
  red: 'text-red-500', blue: 'text-blue-500', green: 'text-emerald-600', yellow: 'text-yellow-500',
  purple: 'text-purple-500', orange: 'text-orange-500', pink: 'text-pink-500', cyan: 'text-cyan-500'
}

function elapsed(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} 分钟`
  return `${Math.floor(minutes / 60)} 小时${minutes % 60 > 0 ? ` ${minutes % 60} 分钟` : ''}`
}

/**
 * 一行状态：运行到第几轮与当前工具、等待审批/提问、结束原因与用时。
 * activity 给实时镜像时优先（事件路径比快照新），否则退回快照里的 activity。
 */
export function subagentStatusText(subagent: SubagentState, activity: SubagentActivity | undefined, now: number): string {
  if (subagent.status === 'queued') return '排队中，等执行闸门'
  if (subagent.status === 'running') {
    if (subagent.waitingFor === 'approval') return '等待你审批'
    if (subagent.waitingFor === 'question') return '等待你回答'
    const live = activity ?? subagent.activity
    const turn = live?.turn ?? 0
    return [`第 ${turn + 1} 轮`, ...(live?.tool !== undefined ? [`正在执行 ${live.tool.name}`] : [])].join(' · ')
  }
  const reason =
    subagent.status === 'completed' ? '已完成'
      : subagent.status === 'failed' ? `失败${subagent.stopReason === 'inactivity' ? '（长时间无活动）' : ''}`
        : subagent.status === 'interrupted' ? '已中止'
          : subagent.status === 'max_turns' ? '达轮数上限'
            : '已失联'
  const span = subagent.startedAt !== undefined ? (subagent.endedAt ?? now) - subagent.startedAt : undefined
  const turns = subagent.activations > 0 ? `${subagent.activations} 次激活` : ''
  return [reason, ...(span !== undefined ? [`用时 ${elapsed(span)}`] : []), ...(turns !== '' && subagent.status !== 'completed' ? [turns] : [])].join(' · ')
}

/** 行首装饰点：定义色优先；运行中用呼吸的绿点，结束态用中性点 */
export function subagentDotClass(subagent: SubagentState): string {
  if (subagent.color !== undefined) return SUBAGENT_COLOR_DOT[subagent.color]
  if (subagent.status === 'running' || subagent.status === 'queued') return 'animate-pulse bg-emerald-500'
  return 'bg-muted-foreground/50'
}
