/**
 * 子会话目录的持久化（docs/计划/子会话座实现.md §3.9）：<root>/<父会话 id>/index.json 是父会话
 * 拥有的子会话目录——名字、类型、深度、状态、用量与激活序号；同目录下的 <时间戳>_<子会话 id>.jsonl
 * 是 pi 转录，由 pi 自己写，本文件不碰。根目录由调用方给出（kernel/transcript.ts 的 piSubagentsDir）。
 *
 * 纪律：
 * - 先持久化再发布：write 失败即抛，调用方不更新内存态、不发事件；
 * - 读不懂的索引不静默重建：改名旁置（.corrupt）+ stderr 诊断，目录按空处理，子转录文件原样留在盘上；
 * - 读盘时校验形状：旧版本或手改的坏条目逐条剔除并留诊断，不让一条坏记录炸掉整个目录。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentColor, SubagentStatus, SubagentStopReason, SubagentUsage } from '../../../protocol'
import { AGENT_COLORS, AGENT_INSTANCE_NAME_PATTERN, isSubagentUsage } from '../../../protocol'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import { preserveCorruptFile } from '../../../node/corrupt-file'
import { isRecord } from '../../../shared/guards'

/** 会话 id 与子会话 id 都进路径：只接受 uuid 形状，杜绝分隔符与穿越 */
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const STATUSES: readonly SubagentStatus[] = ['queued', 'running', 'completed', 'failed', 'interrupted', 'max_turns', 'lost']
const STOP_REASONS: readonly SubagentStopReason[] = ['completed', 'error', 'max_turns', 'cancelled', 'inactivity', 'timeout', 'host_restart']

/** 父会话目录里的一条子会话记录：重启与冷恢复要用的持久事实（运行态不在这里） */
export interface StoredSubagent {
  /** 子会话 id（= pi 会话 id） */
  id: string
  /** 模型面名字；父会话内唯一且永久占用 */
  name: string
  type: string
  /** 首次激活的任务概要 */
  description: string
  /** 委派深度：直接子会话 = 1。单调下限，冷恢复不带新选项回来 */
  depth: number
  /** 首次激活是否从父转录分叉 */
  fork: boolean
  /** 首次激活的运行形态 */
  background: boolean
  /** 首次启动它的智能体在模型面的名字（根会话 = main）：interrupt_agent 的寻址范围据此算，之后换人续聊也不改 */
  launchedBy: string
  /** 首次启动它的父工具调用 id：之后的激活若不是工具调用发起（被下级的结算唤醒），来源标注沿用它 */
  parentCallId: string
  createdAt: number
  /** 累计激活次数 */
  activations: number
  /** 最近一次激活的序号 */
  lastSeq: number
  /** 子转录的目录锚点：首次激活取父会话当时的工作目录，之后不变 */
  transcriptCwd: string
  /** 最近一次落盘时的状态；running / queued 供重启对账识别 */
  status: SubagentStatus
  stopReason?: SubagentStopReason
  startedAt?: number
  endedAt?: number
  lastActivityAt?: number
  /** 跨激活累计的用量 */
  usage?: SubagentUsage
  color?: AgentColor
  /** 技能 fork（技能座 `context: fork`）的技能名：有值 = 一次性的子会话，结束后不能续聊、不再委派 */
  skill?: string
  /**
   * 空闲期间收下的消息：已被接收、却没来得及在上一轮运行里消费的投递。下次激活首先送达
   * ——发信方得到过的「已接收」不许丢，所以随索引落盘
   */
  inbox?: string[]
  /** 重启对账标了 lost、一次性说明还没送到该父会话：下一回合首次模型请求前送达后清除 */
  lostNoticePending?: boolean
}

export interface SubagentIndex {
  version: 1
  /** 激活序号的发号器（SubagentOrigin.activationSeq） */
  seq: number
  subagents: StoredSubagent[]
}

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

/** 单条记录的形状校验：必需字段齐、取值在枚举内；可选项给了就必须是对的类型 */
function parseEntry(raw: unknown): StoredSubagent | string {
  if (!isRecord(raw)) return '条目不是对象'
  if (!isSessionId(raw.id)) return 'id 不是合法的会话 id'
  if (typeof raw.name !== 'string' || !AGENT_INSTANCE_NAME_PATTERN.test(raw.name)) return `名字不合法：${JSON.stringify(raw.name)}`
  if (typeof raw.type !== 'string' || raw.type === '') return `${raw.id} 缺少类型`
  if (typeof raw.description !== 'string') return `${raw.name} 缺少任务概要`
  if (typeof raw.launchedBy !== 'string' || raw.launchedBy === '' || typeof raw.parentCallId !== 'string') return `${raw.name} 缺少启动方`
  if (typeof raw.transcriptCwd !== 'string' || raw.transcriptCwd === '') return `${raw.name} 缺少转录目录锚点`
  const numbers = [raw.depth, raw.createdAt, raw.activations, raw.lastSeq]
  if (!numbers.every((value) => typeof value === 'number' && Number.isFinite(value))) return `${raw.name} 的深度、时间或计数不是数字`
  if (!STATUSES.includes(raw.status as SubagentStatus)) return `${raw.name} 的状态无法识别：${JSON.stringify(raw.status)}`
  if (raw.stopReason !== undefined && !STOP_REASONS.includes(raw.stopReason as SubagentStopReason)) return `${raw.name} 的结束原因无法识别：${JSON.stringify(raw.stopReason)}`
  if (raw.usage !== undefined && !isSubagentUsage(raw.usage)) return `${raw.name} 的用量不是数字`
  if (raw.color !== undefined && !(AGENT_COLORS as readonly string[]).includes(raw.color as AgentColor)) return `${raw.name} 的颜色无法识别：${JSON.stringify(raw.color)}`
  if (raw.inbox !== undefined && (!Array.isArray(raw.inbox) || !raw.inbox.every((item) => typeof item === 'string'))) return `${raw.name} 的收件箱不是字符串数组`
  for (const key of ['startedAt', 'endedAt', 'lastActivityAt'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'number') return `${raw.name} 的 ${key} 不是时间戳`
  }
  return {
    id: raw.id,
    name: raw.name,
    type: raw.type,
    description: raw.description,
    depth: raw.depth as number,
    fork: raw.fork === true,
    background: raw.background !== false,
    launchedBy: raw.launchedBy,
    parentCallId: raw.parentCallId,
    createdAt: raw.createdAt as number,
    activations: raw.activations as number,
    lastSeq: raw.lastSeq as number,
    transcriptCwd: raw.transcriptCwd,
    status: raw.status as SubagentStatus,
    ...(raw.stopReason !== undefined && { stopReason: raw.stopReason as SubagentStopReason }),
    ...(typeof raw.startedAt === 'number' && { startedAt: raw.startedAt }),
    ...(typeof raw.endedAt === 'number' && { endedAt: raw.endedAt }),
    ...(typeof raw.lastActivityAt === 'number' && { lastActivityAt: raw.lastActivityAt }),
    ...(isSubagentUsage(raw.usage) && { usage: raw.usage }),
    ...(raw.color !== undefined && { color: raw.color as AgentColor }),
    ...(typeof raw.skill === 'string' && raw.skill !== '' && { skill: raw.skill }),
    ...(Array.isArray(raw.inbox) && { inbox: raw.inbox }),
    ...(raw.lostNoticePending === true && { lostNoticePending: true })
  }
}

export class SubagentPersistence {
  /** 读不懂的索引：父会话 id → 诊断（下一次成功写入时清除） */
  readonly diagnostics = new Map<string, string>()

  constructor(private readonly root: string) {}

  dir(parentSessionId: string): string {
    return join(this.root, parentSessionId)
  }

  private file(parentSessionId: string): string {
    return join(this.dir(parentSessionId), 'index.json')
  }

  /** 读一个父会话的目录；没有目录返回 undefined。坏索引旁置后按「没有目录」处理 */
  read(parentSessionId: string): SubagentIndex | undefined {
    const file = this.file(parentSessionId)
    if (!existsSync(file)) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      this.quarantine(parentSessionId, file, `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.subagents) || typeof parsed.seq !== 'number') {
      this.quarantine(parentSessionId, file, '索引头或版本损坏')
      return undefined
    }
    const subagents: StoredSubagent[] = []
    const errors: string[] = []
    for (const raw of parsed.subagents) {
      const entry = parseEntry(raw)
      if (typeof entry === 'string') errors.push(entry)
      else subagents.push(entry)
    }
    if (errors.length > 0) {
      const detail = errors.join('；')
      process.stderr.write(`[host] 子会话索引条目损坏已剔除（${parentSessionId}）: ${detail}\n`)
      this.diagnostics.set(parentSessionId, detail)
    }
    return { version: 1, seq: parsed.seq, subagents }
  }

  /** 写一个父会话的目录（原子替换）。I/O 失败即抛，调用方据此保持内存态不变 */
  write(parentSessionId: string, index: SubagentIndex): void {
    mkdirSync(this.dir(parentSessionId), { recursive: true })
    const file = this.file(parentSessionId)
    // 上次读出的坏条目对应的原件先留证：不让修好的索引直接盖掉现场
    if (this.diagnostics.has(parentSessionId) && existsSync(file) && !existsSync(`${file}.corrupt`)) preserveCorruptFile(file)
    writeAtomicFileSync(file, `${JSON.stringify(index)}\n`)
    this.diagnostics.delete(parentSessionId)
  }

  /** 彻底删除父会话时级联：整个目录连同子转录（带重试防 Windows 文件句柄瞬态占用） */
  remove(parentSessionId: string): void {
    try {
      rmSync(this.dir(parentSessionId), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch (error) {
      // 内存态已删除，磁盘残留（如 Windows EBUSY/EPERM）只记诊断不炸 session.delete
      process.stderr.write(`[host] 子会话目录清理失败（${parentSessionId}）: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    this.diagnostics.delete(parentSessionId)
  }

  /** 该父会话在盘上有没有目录（便宜判定：只看 index.json 在不在；用于「没加载过但可能有失联说明」的代送入口） */
  exists(parentSessionId: string): boolean {
    return existsSync(this.file(parentSessionId))
  }

  /** 有目录的父会话 id（重启对账扫全量） */
  parents(): string[] {
    if (!existsSync(this.root)) return []
    return readdirSync(this.root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && isSessionId(entry.name)).map((entry) => entry.name)
  }

  private quarantine(parentSessionId: string, file: string, reason: string): void {
    const detail = `索引损坏（${reason}）`
    this.diagnostics.set(parentSessionId, detail)
    try {
      preserveCorruptFile(file, 'move')
    } catch (error) {
      process.stderr.write(`[host] 子会话索引损坏旁置失败（${parentSessionId}）: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    process.stderr.write(`[host] 子会话索引损坏已旁置（${parentSessionId}/index.json → .corrupt）: ${reason}\n`)
  }
}
