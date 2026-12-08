/**
 * 子会话的呈现辅助（子会话座）：界面标题、状态一句话、用时、身份色与脸谱状态。会话状态浮窗与对话里的行
 * 共用同一套文案与取色，避免两处对「运行到第几轮 / 等待审批」各说各话。
 * 纯函数，无组件、无 store。
 */
import { AGENT_COLORS, SKILL_TYPE_PREFIX, type AgentColor, type SubagentActivity, type SubagentState, type SubagentStatus, type SubagentTurnOrigin } from '@shared/renderer-contracts'
import { formatDuration, type DurationPrecision } from './format-duration'

/** 技能 fork（技能座 `context: fork`）在 wire 上的类型：`skill:<技能名>` */
export function isSkillForkType(type: string): boolean {
  return type.startsWith(SKILL_TYPE_PREFIX)
}

/** 定义名首字母大写（只在呈现层用：名字本身是 id —— `subagent_type` 的路由键、定义
 *  文件名与启停键，大写不能回写存储，否则选型与查表都对不上） */
export function agentNameLabel(name: string): string {
  return name === '' ? name : name.charAt(0).toUpperCase() + name.slice(1)
}

/** 类型名的呈现：技能 fork 显示成「技能 <技能名>」，其余首字母大写 */
export function subagentTypeLabel(type: string): string {
  return isSkillForkType(type) ? `技能 ${type.slice(SKILL_TYPE_PREFIX.length)}` : agentNameLabel(type)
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

/**
 * 合成回合块（「子智能体对话块」）的底色与交付头的悬停色：与脸谱同色系的两档色阶。
 * 块用淡档作环境提示；交付头悬停 / 键盘聚焦用深一档的同色，不压中性灰——悬停时仍看得出是哪个子智能体的汇报。
 * 黄在浅底上存在感弱，比其余色略高。
 */
export const SUBAGENT_TURN_SURFACE: Record<AgentColor, string> = {
  red: 'bg-red-500/[0.03] dark:bg-red-400/[0.045]',
  blue: 'bg-blue-500/[0.03] dark:bg-blue-400/[0.045]',
  green: 'bg-emerald-500/[0.03] dark:bg-emerald-400/[0.045]',
  yellow: 'bg-amber-500/[0.035] dark:bg-amber-400/[0.055]',
  purple: 'bg-purple-500/[0.03] dark:bg-purple-400/[0.045]',
  orange: 'bg-orange-500/[0.03] dark:bg-orange-400/[0.045]',
  pink: 'bg-pink-500/[0.03] dark:bg-pink-400/[0.045]',
  cyan: 'bg-cyan-500/[0.03] dark:bg-cyan-400/[0.045]'
}

/** 交付头可点时的悬停与键盘聚焦底色（变体写死在类名里，Tailwind 才扫得到） */
export const SUBAGENT_TURN_HOVER: Record<AgentColor, string> = {
  red: 'hover:bg-red-500/[0.06] focus-visible:bg-red-500/[0.06] dark:hover:bg-red-400/[0.09] dark:focus-visible:bg-red-400/[0.09]',
  blue: 'hover:bg-blue-500/[0.06] focus-visible:bg-blue-500/[0.06] dark:hover:bg-blue-400/[0.09] dark:focus-visible:bg-blue-400/[0.09]',
  green: 'hover:bg-emerald-500/[0.06] focus-visible:bg-emerald-500/[0.06] dark:hover:bg-emerald-400/[0.09] dark:focus-visible:bg-emerald-400/[0.09]',
  yellow: 'hover:bg-amber-500/[0.075] focus-visible:bg-amber-500/[0.075] dark:hover:bg-amber-400/[0.105] dark:focus-visible:bg-amber-400/[0.105]',
  purple: 'hover:bg-purple-500/[0.06] focus-visible:bg-purple-500/[0.06] dark:hover:bg-purple-400/[0.09] dark:focus-visible:bg-purple-400/[0.09]',
  orange: 'hover:bg-orange-500/[0.06] focus-visible:bg-orange-500/[0.06] dark:hover:bg-orange-400/[0.09] dark:focus-visible:bg-orange-400/[0.09]',
  pink: 'hover:bg-pink-500/[0.06] focus-visible:bg-pink-500/[0.06] dark:hover:bg-pink-400/[0.09] dark:focus-visible:bg-pink-400/[0.09]',
  cyan: 'hover:bg-cyan-500/[0.06] focus-visible:bg-cyan-500/[0.06] dark:hover:bg-cyan-400/[0.09] dark:focus-visible:bg-cyan-400/[0.09]'
}

/** 按合成回合来源解析目录中的子智能体序列与主配色（保证头卡与回合块背景同源，多合一时按序全部返回） */
export function resolveTurnSubagent(
  origin: SubagentTurnOrigin,
  subagents: readonly SubagentState[]
): { subagent?: SubagentState; matched: SubagentState[]; color: AgentColor } {
  const matched = origin.names
    .map((name) => subagents.find((entry) => entry.name === name))
    .filter((entry): entry is SubagentState => entry !== undefined)
  const subagent: SubagentState | undefined = matched.at(0)
  return {
    subagent,
    matched,
    color: subagent?.color ?? defaultAgentColor(subagent?.type ?? 'general')
  }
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
 * 界面标题：任务概要在前，没有概要时退回类型名。模型面的名字（`env-recon` 这类小写英文标识）只是
 * send_message / interrupt_agent 的收件地址，不当标题显示——zcode a4b4445141eb 的 Agent 工具入参里没有
 * name（apps/zcode-cli/packages/contracts/src/tools/agent.ts:20-28），卡片只呈现类型名与 description
 * （packages/ui/src/ToolCallBlocks/renderers/agent.tsx:235-252,388-400）。
 * 调用记录（SubagentCallRecord）与目录记录都能传：前者没有 description，落到类型名。
 */
export function subagentTitle(subagent: { type: string; description?: string }): string {
  const description = subagent.description?.trim() ?? ''
  return description !== '' ? description : subagentTypeLabel(subagent.type)
}

/** 状态短标（启动摘要卡、交付通知头、底条共用） */
export function subagentBadgeLabel(status: SubagentStatus): string {
  switch (status) {
    case 'queued': return '排队中'
    case 'running': return '运行中'
    case 'completed': return '已完成'
    case 'interrupted': return '已停止'
    case 'max_turns': return '达轮数上限'
    case 'failed': return '失败'
    case 'lost': return '已失联'
  }
}

/** 交付头状态短标的悬停说明：只给一眼看不懂的结束原因，完成与进行中不挂 */
export function subagentStatusHint(status: SubagentStatus): string | undefined {
  switch (status) {
    case 'interrupted': return '被停下，任务没有做完'
    case 'max_turns': return '跑满了轮数上限被停下，任务没有做完；上限在「设置 · 子智能体 · 运行设置」里调整'
    case 'failed': return '出错、超时或长时间没有活动，任务没有做完'
    case 'lost': return '宿主上次没有正常退出，它不会自己继续'
    default: return undefined
  }
}

/** 子会话单次当前或最近激活的经过时长（ms）；无时间戳锚点返回 undefined */
export function subagentElapsedMs(
  subagent: Pick<SubagentState, 'startedAt' | 'endedAt' | 'createdAt' | 'status'>,
  now: number
): number | undefined {
  const start = subagent.startedAt ?? (subagent.status === 'running' || subagent.status === 'queued' ? subagent.createdAt : undefined)
  if (start === undefined) return undefined
  return Math.max((subagent.endedAt ?? now) - start, 0)
}

/**
 * 一行状态：运行到第几轮与当前工具、等待审批/提问、结束原因与用时。
 * activity 给实时镜像时优先（事件路径比快照新），否则退回快照里的 activity。
 */
export function subagentStatusText(
  subagent: SubagentState,
  activity: SubagentActivity | undefined,
  now: number,
  precision?: DurationPrecision
): string {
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
      : subagent.status === 'failed'
        ? `失败${subagent.stopReason === 'inactivity' ? '（长时间无活动）' : subagent.stopReason === 'timeout' ? '（已超时）' : ''}`
        : subagent.status === 'interrupted' ? '已中止'
          : subagent.status === 'max_turns' ? '达轮数上限'
            : '已失联'
  const span = subagent.startedAt !== undefined ? Math.max((subagent.endedAt ?? now) - subagent.startedAt, 0) : undefined
  const spanText = span === undefined ? undefined : precision !== undefined ? formatDuration(span, precision, 'chinese') : elapsed(span)
  const turns = subagent.activations > 0 ? `${subagent.activations} 次激活` : ''
  return [reason, ...(spanText !== undefined ? [`用时 ${spanText}`] : []), ...(turns !== '' && subagent.status !== 'completed' ? [turns] : [])].join(' · ')
}
