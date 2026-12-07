/**
 * 子会话的呈现辅助（子会话座）：状态一句话、用时、身份色与脸谱状态。会话状态浮窗与对话里的行
 * 共用同一套文案与取色，避免两处对「运行到第几轮 / 等待审批」各说各话。
 * 纯函数，无组件、无 store。
 */
import { AGENT_COLORS, SKILL_TYPE_PREFIX, type AgentColor, type SubagentActivity, type SubagentState } from '@shared/renderer-contracts'

/** 技能 fork（技能座 `context: fork`）在 wire 上的类型：`skill:<技能名>` */
export function isSkillForkType(type: string): boolean {
  return type.startsWith(SKILL_TYPE_PREFIX)
}

/** 类型名的呈现：技能 fork 显示成「技能 <技能名>」，其余原样 */
export function subagentTypeLabel(type: string): string {
  return isSkillForkType(type) ? `技能 ${type.slice(SKILL_TYPE_PREFIX.length)}` : type
}

/** 内置类型的缺省身份色：探索青、通用蓝（按名字查，查不到的是 undefined） */
const BUILTIN_AGENT_COLOR: Record<string, AgentColor | undefined> = { explore: 'cyan', general: 'blue' }

/**
 * 定义没声明颜色时的缺省身份色（按定义名求值）：内置按类型，其余按名字哈希从八色里取。
 * 设置页的头像与运行时的脸谱走同一求值，同名定义两处同色
 */
export function defaultAgentColor(type: string): AgentColor {
  const builtin = BUILTIN_AGENT_COLOR[type]
  if (builtin !== undefined) return builtin
  let hash = 0
  for (const char of type) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return AGENT_COLORS[hash % AGENT_COLORS.length]
}

/**
 * 脸谱机身的八色（素材库 agent-faces，与预览页同值）：眼睛是白的，底色要压得住——
 * 黄 / 橙 / 粉 / 青比浅底档的眼睛色取深一档
 */
export const SUBAGENT_FACE_TILE: Record<AgentColor, string> = {
  red: 'bg-red-500', blue: 'bg-blue-500', green: 'bg-emerald-600', yellow: 'bg-amber-600',
  purple: 'bg-purple-500', orange: 'bg-orange-600', pink: 'bg-pink-600', cyan: 'bg-cyan-600'
}

/** 浅底档（设置页头像）的眼睛色：浅色机身上要看得清，比机身取亮一档 */
export const SUBAGENT_FACE_INK: Record<AgentColor, string> = {
  red: 'bg-red-500', blue: 'bg-blue-500', green: 'bg-emerald-600', yellow: 'bg-yellow-500',
  purple: 'bg-purple-500', orange: 'bg-orange-500', pink: 'bg-pink-500', cyan: 'bg-cyan-500'
}

/** 脸谱的五种状态（素材库的五枚叠加层） */
export type SubagentFaceState = 'waiting' | 'running' | 'completed' | 'failed' | 'stopped'

/**
 * 子会话状态 → 脸谱：排队与等待裁决是 waiting（在跑但停在等你），运行是 running，
 * 其余按结束原因——失败是 failed，中止 / 达轮数上限 / 失联都是 stopped
 */
export function subagentFaceState(subagent: Pick<SubagentState, 'status' | 'waitingFor'>): SubagentFaceState {
  switch (subagent.status) {
    case 'queued': return 'waiting'
    case 'running': return subagent.waitingFor === undefined ? 'running' : 'waiting'
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    default: return 'stopped'
  }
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
