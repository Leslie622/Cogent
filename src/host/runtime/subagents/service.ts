/**
 * 子会话座的生命周期总控（docs/计划/子会话座实现.md §3.1、§3.8–§3.10）：准入、命名、激活、结算、
 * 冷恢复、级联与重启对账。零 pi 依赖——碰 pi 的装配经 types.ts 的端口（startChild）交给
 * session/child-bridge.ts，本文件只管记录、闸门与路由。
 *
 * 三个概念分三层：目录（ParentDirectory，父会话拥有、随索引落盘）→ 子会话记录（ChildRecord，
 * 持久事实）→ 激活（ActiveActivation，进程内的一次运行纪元）。收件箱不另设运行期队列：
 * 在跑的消息进 pi 的 steer 队列；没来得及消费的与启动前收下的一律回到记录的 inbox，下次激活首先送达。
 *
 * 纪律：
 * - 先持久化再发布：新建子会话先写索引，写不进去就没有这个子会话；
 * - 每次激活恰好一条结算通知（Host 退出与父会话被删除外），去哪由 settlement.ts 按父会话忙闲路由；
 * - 用量跟着结果走：前台归到工具调用所在的回合，后台随通知归到接收它的回合，下级的再往上汇总。
 */
import { randomInt, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { AgentColor, ChatMessage, SubagentOrigin, SubagentState, SubagentStreamEvent, SubagentUsageSummary } from '../../../protocol'
import { AGENT_COLORS, AGENT_MAX_TURNS_CAP, AGENT_ROOT_NAME, SKILL_TYPE_PREFIX } from '../../../protocol'
import { addSubagentUsage, addSubagentUsageSummary } from '../message-projection'
import {
  agentsSectionText,
  backgroundLaunchReceipt,
  formatAgentList,
  formatAgentMessage,
  lostNoticeText,
  messageReceipt,
  skillForkPrompt,
  stallReminderText,
  subagentHostMessage,
  type AgentListRow
} from '../prompts/subagent'
import type { SkillForkRequest, SkillForkResult } from '../skills/tool'
import { Activation, type ActivationOutcome } from './activation'
import { activeLimitMessage, allocateAgentName, canDelegate, changeTurnId, resolveAgentType, statusForStopReason, type AgentTypeResolution } from './policy'
import { SubagentPersistence, type StoredSubagent, type SubagentIndex } from './persistence'
import { toAgentSummary, type AgentRegistry } from './registry'
import { oneLineSummary, resolveReport, settlementBody, settlementSummary, toSummary, type ReportSource } from './result'
import { STALL_FIRST_MS, STALL_MAX_MS, SettlementQueue } from './settlement'
import {
  createDelegationTools,
  WAIT_AGENT_DEFAULT_MS,
  type DelegationToolContext,
  type SendMessageArgs,
  type SubagentArgs
} from './tools'
import type {
  AgentDefinition,
  ChildChangeTurn,
  ChildEvent,
  ChildRun,
  ChildRunSpec,
  ChildTool,
  ChildToolResult,
  DelegationCaller,
  HostPrefixMessage,
  SubagentServicePorts
} from './types'

/** 实时镜像的下发节流（subagents.activity；流式 token 很密，界面 300ms 一帧足够） */
const ACTIVITY_THROTTLE_MS = 300

export interface SubagentServiceContext {
  readonly registry: AgentRegistry
  readonly persistence: SubagentPersistence
  readonly ports: SubagentServicePorts
  /** 时钟（测试注入）；缺省 Date.now */
  readonly now?: () => number
  /** 内部并发保护上限覆盖（测试注入）：缺省按 maxRunningPerSession 自动派生 */
  readonly limits?: {
    readonly maxActivePerSession?: number
    readonly maxRunningGlobal?: number
  }
}

/** 激活的阶段：排队等执行闸门 → 装配中 → 运行中 */
type ActivationPhase = 'queued' | 'starting' | 'running'

/** 一条消息投给子会话后的去向（send_message 的回执用） */
type ChildDelivery = 'started' | 'steered' | 'queued'

interface ActiveActivation {
  readonly controller: AbortController
  readonly officeInputs?: readonly string[]
  readonly seq: number
  readonly ledger: Activation
  /** 本次激活的轮数上限（定义覆盖或全局配置；undefined = 不限轮数） */
  readonly maxTurns: number | undefined
  /** 本次激活的运行时长上限（分钟；0 = 不限时） */
  readonly maxDurationMinutes: number
  readonly background: boolean
  /** 启动方在模型面的名字（根会话 = main）：结算通知与用量回给它 */
  readonly launcher: string
  /** 首条消息（已包装）：没进转录就放回收件箱 */
  readonly prompt: string
  /** 这次激活看到的类型清单快照：还能再委派时，cogent_agents 段与工具固定用它 */
  readonly definitions: readonly AgentDefinition[]
  /** 不在回合快照里的定义（技能 fork）：启动规格与轮数上限都取它 */
  readonly definition: AgentDefinition | undefined
  readonly changeTurn: ChildChangeTurn
  /** 这次激活在 wire 上的来源标注（审批、提问、观测共用同一个 activationSeq） */
  readonly origin: SubagentOrigin
  /** 运行落定（成功、失败、中止都 resolve；之后 pi 实例已释放） */
  readonly done: Promise<ActivationOutcome>
  readonly resolveOutcome: (outcome: ActivationOutcome) => void
  readonly waiters: Set<() => void>
  /** 下级结算回给本次激活的用量：随本次激活的结算继续往上走 */
  readonly nested: SubagentUsageSummary[]
  phase: ActivationPhase
  run: ChildRun | undefined
  /** 排队或装配期间收到的消息：运行就绪后逐条投递，下一步模型请求前送达 */
  preStart: string[]
  /** 投递时运行被优雅拒收（如运行刚结束）：自然完成时据此从收件箱自动唤醒 */
  missedSteers: string[]
  /** 投递时抛错的消息：放回收件箱，不自动唤醒以免对异常持续重试 */
  failedSteers: string[]
  /** 当前活跃的对话/压缩重试状态（重载恢复目录与过程页用） */
  retries?: { dialogue?: import('../../../protocol').RetryState; compaction?: import('../../../protocol').RetryState }
  /** finalize 异步窗口期间到达的续聊/子结算消息：等收口原子完成后再起下一轮激活 */
  deferredResumes: Array<{ text: string; usage: SubagentUsageSummary | undefined; callId: string | undefined }>
  /** 装配期间收到中止：运行就绪后立刻执行 */
  stopAfterStart: boolean
  /** 过程直播已开始（run.started 已发）：落定时才发终态；排队中被停、装配前就失败的激活没有直播 */
  streamOpen: boolean
  /** 本次激活里已进转录的输入条数：直播里用户气泡的 messageId 序号 */
  inputs: number
  settled: boolean
  /** 自上次 turnStart 以来收到的输入条数：wait_agent 的立即返回条件 */
  pendingInputs: number
  stallTimer: ReturnType<typeof setTimeout> | undefined
  stallInterval: number
  /** 停滞进展的基准：序号变了 = 有新的进展，间隔从头算 */
  stallBase: { at: number; seq: number }
  stallFiredAt: number | undefined
}

interface ChildRecord {
  readonly dir: ParentDirectory
  readonly stored: StoredSubagent
  /** 进行中的激活；undefined = 空闲 */
  activation: ActiveActivation | undefined
}

/** 技能 fork 的实例名前缀：与模型起的子智能体名字（agent-N 或自定义）区分开 */
const SKILL_RUN_NAME_PREFIX = 'skill-'

/** 等执行闸门的待启动项（绑定具体激活实例，防排队中止后立即续聊时微任务/队列串场） */
interface WaitingActivation {
  readonly record: ChildRecord
  readonly activation: ActiveActivation
}

interface ParentDirectory {
  readonly parentSessionId: string
  index: SubagentIndex
  records: ChildRecord[]
  readonly queue: SettlementQueue
  /** 正在执行的激活（执行闸门的会话侧） */
  readonly running: Set<string>
  /** 等执行闸门的激活，先到先起 */
  readonly waiting: WaitingActivation[]
  turnKey: object | undefined
  definitions: AgentDefinition[] | undefined
  readonly activityPending: Map<string, ChildRecord>
  activityTimer: ReturnType<typeof setTimeout> | undefined
  /** 父会话已彻底删除：之后的收尾不再落盘、不再发事件 */
  closed: boolean
}

interface ActivationInput {
  officeInputs?: readonly string[]
  prompt: string
  background: boolean
  launcher: string
  definitions: readonly AgentDefinition[]
  /** 定义不在回合快照里时由调用方带上（技能 fork）；缺省按类型名到快照里找 */
  definition?: AgentDefinition
  /** 发起本次激活的父工具调用 id；不是工具调用发起时缺省（来源标注沿用首次启动的那一次） */
  callId: string | undefined
}

/** 一次激活结束时 bridge 给的事实；undefined = 没进入运行（排队中被停、装配前就收场） */
interface RunDone {
  delivered: boolean
  undelivered: string[]
  officeCandidates?: string[]
}

/** 手握 resolve 的 Promise（激活的落定信号） */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  const box: { resolve?: (value: T) => void } = {}
  const promise = new Promise<T>((resolve) => { box.resolve = resolve })
  return { promise, resolve: (value) => box.resolve?.(value) }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failure(text: string): ChildToolResult {
  return { text, isError: true }
}

/** 投递结果 → 回执用语：起了新的一轮是 resumed，并入了在跑的回合是 steered，其余都是「已收下」 */
function receiptDelivery(outcome: 'started' | 'steered' | 'queued' | 'busy' | 'held'): 'resumed' | 'steered' | 'queued' {
  return outcome === 'started' ? 'resumed' : outcome === 'steered' ? 'steered' : 'queued'
}

export class SubagentService implements DelegationToolContext {
  private readonly directories = new Map<string, ParentDirectory>()
  /** M1b：刚触发压缩硬熔断的父会话集合；即便目录稍后才懒建，也保持暂缓唤醒直到用户下次主动输入。 */
  private readonly deferredParents = new Set<string>()
  /** Host 全局正在执行的激活数（执行闸门的全局侧） */
  private globalRunning = 0
  private shuttingDown = false
  private readonly now: () => number

  constructor(private readonly context: SubagentServiceContext) {
    this.now = context.now ?? Date.now
  }

  // ———— 生命周期钩子（SessionManager 与 RunCoordinator 调用）————

  /**
   * 重启对账：扫全部索引，上次异常退出时残留的 running / queued 置 lost，并记一笔「说明待送达」——
   * 在该父会话下一回合首次模型请求前送一次（takeHostPrefix），只此一次，不自行起回合
   * （zcode core/runtime/methods/background-notifications.ts:459-536）。正常退出不留 running：shutdown 已置 interrupted。
   */
  reconcile(): void {
    for (const parentSessionId of this.context.persistence.parents()) {
      const index = this.context.persistence.read(parentSessionId)
      if (index === undefined) continue
      const lost = index.subagents.filter((stored) => stored.status === 'running' || stored.status === 'queued')
      if (lost.length === 0) continue
      const resumable: string[] = []
      for (const stored of lost) {
        stored.stopReason = 'host_restart'
        delete stored.startedAt
        // 技能 fork 是一次性的：没有可恢复的续聊，直接按中断收口，不进失联说明
        if (stored.skill !== undefined) stored.status = 'interrupted'
        else {
          stored.status = 'lost'
          stored.lostNoticePending = true
          resumable.push(stored.name)
        }
      }
      try {
        this.context.persistence.write(parentSessionId, index)
      } catch (error) {
        process.stderr.write(`[host] 子会话对账落盘失败（${parentSessionId}）: ${messageOf(error)}\n`)
        continue
      }
      if (resumable.length > 0) {
        process.stderr.write(`[host] 子会话对账（${parentSessionId}）: 上次未正常退出，已标为失联：${resumable.join('、')}\n`)
      }
    }
  }

  /** 父会话的委派工具：深度上限为 0、父会话不在了、或这个工作区没有启用的类型时为空（模型看不到工具） */
  createTools(parentSessionId: string): ChildTool[] {
    if (this.context.registry.getConfig().limits.maxDepth === 0 || this.context.ports.parentState(parentSessionId) === 'missing') return []
    if (this.snapshotDefinitions(parentSessionId).length === 0) return []
    return createDelegationTools(this, () => this.rootCaller(parentSessionId))
  }

  /**
   * 键入式点名（`/agent:<类型> <任务>`）的受理解析：与 subagent 工具同一套解析（resolveAgentType——
   * 大小写不敏感，插件短名唯一时可省略限定名）。委派关闭或类型解析不出时给出拒绝语，由受理段同步驳回：
   * 用户点了名却把原文发给模型，等于静默换成主会话自己做。
   */
  resolveNamedAgent(parentSessionId: string, requested: string): AgentTypeResolution {
    if (this.context.registry.getConfig().limits.maxDepth === 0) {
      return { ok: false, error: '子智能体委派已关闭：在「设置 · 子智能体」里把「委派深度」调到 1 以上' }
    }
    const resolution = resolveAgentType(requested, this.snapshotDefinitions(parentSessionId))
    if (resolution.ok) return resolution
    // 类型在清单里、只是被禁用：可用类型里没有它的原因要说出来，别让用户以为是拼写
    const wanted = requested.trim().toLowerCase()
    const disabled = this.context.registry.list(this.context.ports.workspaceOf(parentSessionId)?.cwd).agents.find(
      (agent) => !agent.enabled && agent.name.toLowerCase() === wanted
    )
    return disabled !== undefined
      ? { ok: false, error: `子智能体类型 "${disabled.name}" 已禁用：在「设置 · 子智能体」里重新启用后再点名` }
      : resolution
  }

  /** 父会话的 cogent_agents 段：与 subagent 工具同一份回合快照；不可委派或没有启用的类型时撤段 */
  agentsSection(parentSessionId: string): string | null {
    const dir = this.directory(parentSessionId)
    if (dir === undefined || this.context.registry.getConfig().limits.maxDepth === 0) return null
    const definitions = this.turnDefinitions(dir)
    if (definitions.length === 0) return null
    return agentsSectionText(definitions.map((agent) => toAgentSummary(agent, true)), this.context.registry.getConfig().limits.maxRunningPerSession)
  }

  /** 父会话的子会话快照（session.subagents、subagents.updated 与 session.messages 的种子共用） */
  states(parentSessionId: string): SubagentState[] {
    const dir = this.directories.get(parentSessionId)
    if (dir !== undefined) return dir.records.map((record) => project(parentSessionId, record.stored, record.activation))
    // 没加载过的会话（含归档会话的回看）：直接读盘，不为此建队列
    return (this.context.persistence.read(parentSessionId)?.subagents ?? []).map((stored) => project(parentSessionId, stored, undefined))
  }

  /**
   * 父会话回退预检：首次启动调用落在被丢弃片段里的子会话。status=active 含运行/排队/装配中
   * （调用方必须拒绝回退，等它们收口）；一次性技能 fork 与普通子会话同等处理。
   */
  discardedChildren(parentSessionId: string, removedCallIds: ReadonlySet<string>): Array<{ id: string; name: string; active: boolean }> {
    if (removedCallIds.size === 0) return []
    const dir = this.directory(parentSessionId)
    if (dir === undefined) return []
    return dir.records
      .filter((record) => removedCallIds.has(record.stored.parentCallId))
      .map((record) => ({ id: record.stored.id, name: record.stored.name, active: this.recordActive(record) }))
  }

  /**
   * 父会话回退：移除首次启动调用落在被丢弃片段里的子会话记录（父目录索引 + 未送达队列）。
   * 只认显式传入的 removedCallIds —— 父调用 id 缺失/未知的记录保留，不扩大删除面。
   * 子转录文件保留在盘上（不可达），随父会话删除时按现有回收清理；不在回退事务里做级联删除。
   * 运行/排队中的记录一律拒绝（调用方预检已拦；这里再防一次并发启动）。
   */
  onParentRewound(parentSessionId: string, removedCallIds: ReadonlySet<string>): string[] {
    const dir = this.directory(parentSessionId)
    if (dir === undefined || removedCallIds.size === 0) return []
    const removed = dir.records.filter((record) => removedCallIds.has(record.stored.parentCallId))
    if (removed.length === 0) return []
    if (removed.some((record) => this.recordActive(record))) throw new Error('子会话仍在运行或排队，无法回退')
    const previousRecords = dir.records
    const previousIndex = dir.index.subagents
    const names = new Set(removed.map((record) => record.stored.name))
    dir.records = previousRecords.filter((record) => !names.has(record.stored.name))
    dir.index.subagents = dir.records.map((record) => record.stored)
    try {
      this.context.persistence.write(parentSessionId, dir.index)
    } catch (error) {
      dir.records = previousRecords
      dir.index.subagents = previousIndex
      throw error
    }
    dir.queue.dropFor(names)
    this.publish(dir)
    return [...names]
  }

  /** 有运行/排队/装配中的激活，或落盘状态仍是 running/queued（重启对账之前），都算占着父会话的历史。 */
  private recordActive(record: ChildRecord): boolean {
    return record.activation !== undefined || record.stored.status === 'running' || record.stored.status === 'queued'
  }

  /** 子会话转录的呈现投影；子会话不属于该父会话（或父会话不存在）返回 undefined */
  messages(parentSessionId: string, childId: string): ChatMessage[] | undefined {
    const record = this.recordById(parentSessionId, childId)
    return record === undefined ? undefined : this.context.ports.readChildMessages(parentSessionId, childId, record.stored.transcriptCwd)
  }

  /** 子会话转录的目录锚点（文件服务按改动回合取来源时据此定位子转录）；子会话不属于该父会话返回 undefined */
  transcriptCwd(parentSessionId: string, childId: string): string | undefined {
    const record = this.recordById(parentSessionId, childId)
    return record === undefined ? undefined : record.stored.transcriptCwd
  }

  /** 用户中止子会话的当前激活（过程页与会话状态浮窗的停止钮）：false = 此刻没有在跑的激活，undefined = 子会话不属于该父会话 */
  interruptFromUser(parentSessionId: string, childId: string): boolean | undefined {
    const record = this.recordById(parentSessionId, childId)
    if (record === undefined) return undefined
    if (record.activation === undefined || record.activation.settled) return false
    record.activation.ledger.requestStop('cancelled', 'user')
    return true
  }

  /** 当前是否有可立即起合成回合的待送子会话通知（Shell 空闲通知据此让路，不合并两类来源）。 */
  hasPending(parentSessionId: string): boolean {
    return this.directories.get(parentSessionId)?.queue.hasRoutable === true
  }

  /** M1b：父会话熔断后暂缓结算/消息/停滞提醒自动唤醒，持久化并保留通知直到下一次用户主动输入。 */
  deferParentDelivery(parentSessionId: string): void {
    this.deferredParents.add(parentSessionId)
    const dir = this.directories.get(parentSessionId)
      ?? (this.context.persistence.exists(parentSessionId) ? this.directory(parentSessionId) : undefined)
    dir?.queue.setDeferred(true)
  }

  /** M1b：用户主动输入时解除父会话暂缓态，通知随即由 takeHostPrefix 按序随本回合送达。 */
  resumeParentDelivery(parentSessionId: string): void {
    this.deferredParents.delete(parentSessionId)
    const dir = this.directories.get(parentSessionId)
      ?? (this.context.persistence.exists(parentSessionId) ? this.directory(parentSessionId) : undefined)
    dir?.queue.setDeferred(false)
  }

  /** 父回合结束：挂起的条目再路由一次（父会话已空闲即起合成回合）。退出中不路由——合成回合没有接收方 */
  onParentRunEnded(parentSessionId: string): void {
    if (this.shuttingDown) return
    this.directories.get(parentSessionId)?.queue.flush()
  }

  /**
   * 父回合完成一批工具调用且即将进入下一次模型请求（zcode tool_batch 对齐）：
   * 把等待中的通知合批经 steer 注入这一步之前；纯文本回复收尾不调此方法。
   */
  async onParentToolBatchEnd(parentSessionId: string): Promise<void> {
    if (this.shuttingDown) return
    const queue = this.directories.get(parentSessionId)?.queue
    if (queue === undefined) return
    await queue.drainForActiveToolBatch()
  }

  /** 归档中断其在跑的子会话并关闭准入（再次启动与投递会被拒）；恢复后把挂起的通知送出去 */
  onParentArchived(parentSessionId: string, archived: boolean): void {
    const dir = this.directories.get(parentSessionId)
    if (dir === undefined) return
    if (archived) {
      for (const record of dir.records) record.activation?.ledger.requestStop('cancelled')
      return
    }
    dir.queue.flush()
  }

  /** 彻底删除父会话：中止在跑的子会话、丢弃待送达的通知、级联删除子目录 */
  onParentDeleted(parentSessionId: string): void {
    this.deferredParents.delete(parentSessionId)
    const dir = this.directories.get(parentSessionId)
    if (dir !== undefined) {
      dir.closed = true
      for (const record of dir.records) record.activation?.ledger.requestStop('cancelled')
      dir.queue.dropAll()
      this.directories.delete(parentSessionId)
    }
    this.context.persistence.remove(parentSessionId)
  }

  /**
   * 异步删除父会话（SessionManager.delete 用）：同步封闭目录并中止在跑子会话，
   * 随后在有界超时内等子会话 pi 实例释放后再删子目录，避免 Windows 句柄占用与清理竞态。
   */
  stopParentForDelete(parentSessionId: string, timeoutMs = 5_000): Promise<void> {
    this.deferredParents.delete(parentSessionId)
    const dir = this.directories.get(parentSessionId)
    const actives: ActiveActivation[] = []
    if (dir !== undefined) {
      dir.closed = true
      for (const record of dir.records) {
        if (record.activation === undefined) continue
        actives.push(record.activation)
        record.activation.ledger.requestStop('cancelled')
      }
      dir.queue.dropAll()
      this.directories.delete(parentSessionId)
    }
    const waitChildren = async (): Promise<void> => {
      if (actives.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.allSettled(actives.map((activation) => activation.done)),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timeoutMs)
              timer.unref()
            })
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
      this.context.persistence.remove(parentSessionId)
    }
    return waitChildren()
  }

  /** 该父会话是否有正在运行、排队或装配中的子会话（项目换根预检用） */
  hasActive(parentSessionId: string): boolean {
    const dir = this.directories.get(parentSessionId)
    return dir !== undefined && dir.records.some((record) => record.activation !== undefined)
  }

  /**
   * 父会话下一次运行在首次模型请求前代送的宿主消息：失联说明（只此一次）与挂起、交还的条目，
   * 直接进转录，不自行起回合。条目带的用量记到这个回合（它就是接收结算的父回合），
   * 来源随消息落盘，历史投影据它还原
   */
  takeHostPrefix(parentSessionId: string): HostPrefixMessage[] {
    // 没加载过但有目录（重启后第一次开这个会话）：此刻才建目录，把失联说明与挂起条目带出来
    const dir = this.directories.get(parentSessionId)
      ?? (this.context.persistence.exists(parentSessionId) ? this.directory(parentSessionId) : undefined)
    if (dir === undefined) return []
    const messages: HostPrefixMessage[] = []
    const lost = dir.records.filter((record) => record.stored.lostNoticePending === true)
    if (lost.length > 0) {
      messages.push({ text: subagentHostMessage('subagent_notice', lostNoticeText(lost.map((record) => record.stored.name))) })
      for (const record of lost) delete record.stored.lostNoticePending
      this.persist(dir)
    }
    let usage: SubagentUsageSummary | undefined
    for (const item of dir.queue.takePrefix()) {
      messages.push({ text: item.text, origin: { names: item.names, ...(item.usage !== undefined && { usage: item.usage }) } })
      usage = addSubagentUsageSummary(usage, item.usage)
    }
    if (usage !== undefined) this.context.ports.noteUsage(parentSessionId, usage, 'host')
    return messages
  }

  /** M1a：自动化子任务发送前原子预留查询额度（落盘成功才放行；失败回滚内存并返回 0）。 */
  reserveWebSearchQueries(parentSessionId: string, childId: string, requested: number, limit: number): number {
    if (requested <= 0 || limit <= 0) return 0
    const dir = this.directories.get(parentSessionId)
      ?? (this.context.persistence.exists(parentSessionId) ? this.directory(parentSessionId) : undefined)
    const record = dir?.records.find((item) => item.stored.id === childId)
    if (dir === undefined || record === undefined) return 0
    const prev = record.stored.webSearchQueriesUsed
    const used = prev ?? 0
    const remaining = Math.max(0, limit - used)
    const granted = Math.min(requested, remaining)
    if (granted <= 0) return 0
    record.stored.webSearchQueriesUsed = used + granted
    if (!this.persist(dir)) {
      if (prev === undefined) delete record.stored.webSearchQueriesUsed
      else record.stored.webSearchQueriesUsed = prev
      return 0
    }
    return granted
  }

  /** M1a：仅退还尚未发起网络请求的预留查询额度（落盘失败则回滚内存计数）。 */
  releaseWebSearchQueries(parentSessionId: string, childId: string, count: number): void {
    if (count <= 0) return
    const dir = this.directories.get(parentSessionId)
      ?? (this.context.persistence.exists(parentSessionId) ? this.directory(parentSessionId) : undefined)
    const record = dir?.records.find((item) => item.stored.id === childId)
    if (dir === undefined || record === undefined) return
    const prev = record.stored.webSearchQueriesUsed
    const used = prev ?? 0
    const next = Math.max(0, used - count)
    if (next === used) return
    record.stored.webSearchQueriesUsed = next
    if (!this.persist(dir)) {
      if (prev === undefined) delete record.stored.webSearchQueriesUsed
      else record.stored.webSearchQueriesUsed = prev
    }
  }

  /** 合成回合没等到回答就失败：通知交还队列，只在下一回合首次模型请求前再送（不会被反复重起） */
  requeueHostMessage(parentSessionId: string, text: string, names: readonly string[], usage: SubagentUsageSummary | undefined): void {
    this.directories.get(parentSessionId)?.queue.requeue({ kind: 'notice', text, names: [...names], usage })
  }

  /** Host 正常退出：在跑的子会话全部置 interrupted，不发通知；等到它们的 pi 实例都释放 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const actives = this.activeActivations()
    for (const activation of actives) activation.ledger.requestStop('host_restart')
    await Promise.all(actives.map((activation) => activation.done))
  }

  /** 强制收尾（退出超时后的兜底）：清计时器，在跑的激活随 pi 实例的 dispose 自行了结 */
  dispose(): void {
    this.shuttingDown = true
    for (const dir of this.directories.values()) {
      if (dir.activityTimer !== undefined) clearTimeout(dir.activityTimer)
      dir.activityTimer = undefined
      for (const record of dir.records) {
        const timer = record.activation?.stallTimer
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  }

  // ———— 五个模型工具（tools.ts 的薄封装委托到这里）————

  async launch(caller: DelegationCaller, args: SubagentArgs, signal: AbortSignal | undefined, callId: string): Promise<ChildToolResult> {
    const dir = this.directory(caller.parentSessionId)
    if (dir === undefined) return failure('父会话已不存在，无法启动子智能体')
    const config = this.context.registry.getConfig()
    if (!canDelegate(caller.depth, config.limits.maxDepth)) return failure(`委派深度已达上限 ${config.limits.maxDepth}，这里不能再启动子智能体`)
    const admission = this.assertAdmission(dir)
    if (admission !== undefined) return failure(admission)
    const type = resolveAgentType(args.subagent_type, caller.definitions)
    if (!type.ok) return failure(type.error)
    // 准入上限按活子会话（排队 + 在跑）计，自动随并行数放大、超限拒绝不排队
    const activeCap = this.activeLimit(config.limits.maxRunningPerSession)
    if (dir.records.filter((record) => record.activation !== undefined).length >= activeCap) {
      return failure(activeLimitMessage(activeCap))
    }
    const name = allocateAgentName(args.name, new Set(dir.records.map((record) => record.stored.name)), dir.index.seq + 1)
    if (!name.ok) return failure(name.error)
    const definition = type.definition
    const background = args.background ?? definition.background ?? config.defaultBackground
    const stored: StoredSubagent = {
      id: randomUUID(),
      name: name.name,
      type: definition.name,
      description: args.description.trim(),
      depth: caller.depth + 1,
      fork: args.fork === true,
      background,
      launchedBy: caller.selfName,
      parentCallId: callId,
      createdAt: this.now(),
      activations: 0,
      lastSeq: 0,
      // 子转录的目录锚点：首次激活时父会话的工作目录，之后不变
      transcriptCwd: this.context.ports.workspaceOf(caller.parentSessionId)?.cwd ?? homedir(),
      status: 'queued',
      color: pickInstanceColor(dir, definition.color)
    }
    // 先持久化再发布：索引写不进去就没有这个子会话（保留 deferred / pendingQueue 等既有索引字段）
    const index: SubagentIndex = { ...dir.index, subagents: [...dir.index.subagents, stored] }
    try {
      this.context.persistence.write(caller.parentSessionId, index)
    } catch (error) {
      return failure(`子会话目录写入失败，子智能体未启动：${messageOf(error)}`)
    }
    dir.index = index
    const record: ChildRecord = { dir, stored, activation: undefined }
    dir.records.push(record)
    const activation = this.activate(dir, record, {
      officeInputs: args.office_inputs,
      prompt: formatAgentMessage(caller.selfName, args.prompt),
      background,
      launcher: caller.selfName,
      definitions: caller.definitions,
      callId
    })
    if (background) {
      // 回执只给名字与去向；对话里的行据 details.subagent 绑定子会话（与前台报告同一个键）
      const state = record.stored.status
      return {
        text: backgroundLaunchReceipt(stored.name),
        details: {
          kind: 'activation',
          name: stored.name,
          id: stored.id,
          status: state,
          subagent: { childSessionId: stored.id, name: stored.name, type: stored.type, status: state, turns: 0, durationMs: 0, truncated: false }
        }
      }
    }
    // 前台：父回合被它阻塞，父停止则子也停（工具调用的 signal 即父回合的中止信号）
    const onAbort = (): void => activation.ledger.requestStop('cancelled')
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    const outcome = await activation.done
    signal?.removeEventListener('abort', onAbort)
    const report = resolveReport(outcome, this.source(record))
    this.attributeUsage(caller, report.usage)
    return { text: report.text, details: { subagent: { ...report.details } }, ...(report.details.status === 'failed' && { isError: true }) }
  }

  /** 根会话里的技能 fork（主会话的 skill 工具）：调用方身份 = main、深度 0、本回合的类型快照 */
  forkFromRoot(parentSessionId: string, request: SkillForkRequest, signal: AbortSignal | undefined, callId: string): Promise<SkillForkResult> {
    return this.runSkill(this.rootCaller(parentSessionId), request, signal, callId)
  }

  /**
   * 技能座的前台 fork（skill 工具对 `context: fork` 的技能；docs/模块/技能座.md）：技能正文作 system prompt、
   * 参数作任务，在**一次性**子会话里前台执行，报告作工具结果回去——父回合被它阻塞，父停止则子也停。
   * 一次性 = 结束后不能续聊、不再委派：它的定义（技能正文）不进类型清单，唤醒它也无从解析。
   * 委派关闭或深度已满时不执行，回 unavailable 让调用方退回当前会话加载；其余没跑起来的原因回 rejected。
   */
  async runSkill(caller: DelegationCaller, request: SkillForkRequest, signal: AbortSignal | undefined, callId: string): Promise<SkillForkResult> {
    const maxDepth = this.context.registry.getConfig().limits.maxDepth
    if (!canDelegate(caller.depth, maxDepth)) {
      return { kind: 'unavailable', reason: maxDepth === 0 ? '委派已关闭' : `委派深度已达上限 ${maxDepth}` }
    }
    const definition = this.skillDefinition(caller, request)
    if (!definition.ok) return { kind: 'rejected', reason: definition.error }
    const dir = this.directory(caller.parentSessionId)
    if (dir === undefined) return { kind: 'rejected', reason: '父会话已不存在' }
    const admission = this.assertAdmission(dir)
    if (admission !== undefined) return { kind: 'rejected', reason: admission }
    const limit = this.activeLimit(this.context.registry.getConfig().limits.maxRunningPerSession)
    if (dir.records.filter((record) => record.activation !== undefined).length >= limit) return { kind: 'rejected', reason: activeLimitMessage(limit) }
    const stored: StoredSubagent = {
      id: randomUUID(),
      name: this.allocateSkillName(dir),
      type: `${SKILL_TYPE_PREFIX}${request.skill}`,
      description: request.description,
      depth: caller.depth + 1,
      fork: false,
      background: false,
      launchedBy: caller.selfName,
      parentCallId: callId,
      createdAt: this.now(),
      activations: 0,
      lastSeq: 0,
      transcriptCwd: this.context.ports.workspaceOf(caller.parentSessionId)?.cwd ?? homedir(),
      status: 'queued',
      color: pickInstanceColor(dir),
      skill: request.skill
    }
    // 先持久化再发布：索引写不进去就没有这个子会话（保留 deferred / pendingQueue 等既有索引字段）
    const index: SubagentIndex = { ...dir.index, subagents: [...dir.index.subagents, stored] }
    try {
      this.context.persistence.write(caller.parentSessionId, index)
    } catch (error) {
      return { kind: 'rejected', reason: `子会话目录写入失败：${messageOf(error)}` }
    }
    dir.index = index
    const record: ChildRecord = { dir, stored, activation: undefined }
    dir.records.push(record)
    const activation = this.activate(dir, record, {
      prompt: skillForkPrompt(caller.selfName, request.skill, request.task),
      background: false,
      launcher: caller.selfName,
      definitions: caller.definitions,
      definition: definition.definition,
      callId
    })
    const onAbort = (): void => activation.ledger.requestStop('cancelled')
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    const outcome = await activation.done
    signal?.removeEventListener('abort', onAbort)
    const report = resolveReport(outcome, this.source(record), { resumable: false })
    this.attributeUsage(caller, report.usage)
    return { kind: 'report', text: report.text, ...(report.details.status === 'failed' && { isError: true }), subagent: report.details }
  }

  /**
   * 技能 fork 的定义：正文是技能说明，其余（工具面、模型、权限、轮数、技能与 MCP 范围）取 `agent` 点名的类型；
   * 没点名 = 不限工具面的通用形态。点名解析不出就拒绝，不静默换成别的类型。
   */
  private skillDefinition(caller: DelegationCaller, request: SkillForkRequest): { ok: true; definition: AgentDefinition } | { ok: false; error: string } {
    const type = `${SKILL_TYPE_PREFIX}${request.skill}`
    const identity = { name: type, description: request.description, systemPrompt: request.instructions }
    if (request.agent === undefined) {
      return {
        ok: true,
        definition: {
          ...identity, source: 'builtin', origin: 'cogent', injectAgentsMd: true, planOnly: false, unsupportedFields: [], diagnostics: [], readonly: true
        }
      }
    }
    const resolved = resolveAgentType(request.agent, caller.definitions)
    if (!resolved.ok) return { ok: false, error: `技能 "${request.skill}" 的 agent "${request.agent}" 不可用（${resolved.error}）` }
    return { ok: true, definition: { ...resolved.definition, ...identity } }
  }

  /** 技能 fork 的实例名：skill-<序号>，被显式占用时顺延（allocateAgentName 只给缺省形态顺延） */
  private allocateSkillName(dir: ParentDirectory): string {
    const taken = new Set(dir.records.map((record) => record.stored.name))
    for (let index = dir.index.seq + 1; ; index++) {
      const name = `${SKILL_RUN_NAME_PREFIX}${index}`
      if (!taken.has(name)) return name
    }
  }

  send(caller: DelegationCaller, args: SendMessageArgs, callId: string): ChildToolResult {
    const to = args.to.trim()
    if (to === caller.selfName) return failure('不能给自己发消息。要向启动你的智能体汇报，收件人填 main；任务结论仍要写进最终答复')
    const dir = this.directory(caller.parentSessionId)
    if (dir === undefined) return failure('父会话已不存在，消息未送达')
    const admission = this.assertAdmission(dir)
    if (admission !== undefined) return failure(admission)
    const messageId = `msg-${randomUUID()}`
    if (to === AGENT_ROOT_NAME) {
      // 给根会话的消息进结算队列：父会话忙则下一步合流，闲则起合成回合
      const messageSummary = oneLineSummary(args.message)
      const outcome = dir.queue.enqueue({
        kind: 'message',
        text: subagentHostMessage('subagent_message', formatAgentMessage(caller.selfName, args.message)),
        names: [caller.selfName],
        usage: undefined,
        ...(messageSummary !== undefined && { summary: messageSummary })
      })
      if (outcome === 'dropped') return failure('父会话已不存在，消息未送达')
      // 临结束前最后一个是给父会话发消息时，结算通知省略结尾
      if (caller.childId !== undefined) this.recordById(caller.parentSessionId, caller.childId)?.activation?.ledger.noteMessageToParent()
      const delivery = receiptDelivery(outcome)
      return { text: messageReceipt(messageId, to, delivery), details: { messageId, delivery } }
    }
    const target = dir.records.find((record) => record.stored.name === to)
    if (target === undefined) return failure(`没有名为 "${to}" 的智能体。用 list_agents 查看名字；根会话是 main`)
    // 技能 fork 是一次性的：在跑时可以投递，结束后（含收尾窗口）没有可续聊的定义
    if (target.stored.skill !== undefined && (target.activation === undefined || target.activation.settled)) {
      return failure(`"${to}" 是一次性的技能执行，已经结束，不能再续聊；需要再做一次就重新调用 skill 工具`)
    }
    const source: 'auto' | 'explicit' = caller.childId === undefined ? 'explicit' : 'auto'
    const delivery = receiptDelivery(this.deliverToChild(dir, target, formatAgentMessage(caller.selfName, args.message), undefined, callId, source))
    return { text: messageReceipt(messageId, to, delivery), details: { messageId, delivery } }
  }

  list(caller: DelegationCaller): ChildToolResult {
    const records = this.directories.get(caller.parentSessionId)?.records ?? []
    const config = this.context.registry.getConfig()
    // 技能 fork 只在运行中列出：它占着执行闸门、可以被中止，结束后既不能续聊也不该当成可用的智能体
    const listed = records.filter((record) => record.stored.skill === undefined || record.activation !== undefined)
    const rows: AgentListRow[] = [
      {
        name: AGENT_ROOT_NAME,
        type: AGENT_ROOT_NAME,
        status: this.context.ports.parentBusy(caller.parentSessionId) ? 'running' : 'idle',
        description: '根会话（与用户对话的那个）',
        self: caller.childId === undefined
      },
      ...listed.map((record) => ({
        name: record.stored.name,
        type: record.stored.type,
        status: liveStatus(record),
        description: record.stored.description,
        ...(record.activation !== undefined && { activity: record.activation.ledger.activity }),
        self: record.stored.id === caller.childId
      }))
    ]
    // 运行数与活子会话数按全部记录算：技能 fork 同样占着两道上限
    const running = records.filter((record) => liveStatus(record) === 'running').length
    const active = records.filter((record) => record.activation !== undefined).length
    const activeCap = this.activeLimit(config.limits.maxRunningPerSession)
    return {
      text: formatAgentList({ running, runningLimit: config.limits.maxRunningPerSession, active, activeLimit: activeCap, rows }),
      details: { running, limit: config.limits.maxRunningPerSession, agents: rows }
    }
  }

  async wait(caller: DelegationCaller, timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<ChildToolResult> {
    const timeout = timeoutMs ?? WAIT_AGENT_DEFAULT_MS
    const arrived = caller.childId === undefined ? await this.waitForRoot(caller.parentSessionId, timeout, signal) : await this.waitForChild(caller, timeout, signal)
    return {
      text: arrived ? '有新的输入，将在本会话下一次请求前送达。' : '等待超时，没有新的输入。',
      details: { timedOut: !arrived }
    }
  }

  interrupt(caller: DelegationCaller, to: string): ChildToolResult {
    const dir = this.directories.get(caller.parentSessionId)
    const target = dir?.records.find((record) => record.stored.name === to.trim())
    if (dir === undefined || target === undefined) return failure(`没有名为 "${to}" 的智能体。用 list_agents 查看名字`)
    // 寻址范围不是授权，是分工：只停自己启动的，或自己这一支里更下级的（根会话是全部子会话的祖先）
    if (caller.childId !== undefined && !this.isDescendant(dir, target, caller.selfName)) {
      return failure(`"${to}" 不是你启动的子智能体，也不是你这一支的下级，不能中止它`)
    }
    const activation = target.activation
    if (activation === undefined || activation.settled) return failure(`"${to}" 此刻没有在运行，不需要中止`)
    activation.ledger.requestStop('cancelled', 'model')
    return { text: `已请求中止 ${target.stored.name}。它停下后你会收到通知；它的对话保留，之后可以用 send_message 让它接着做。`, details: { accepted: true } }
  }

  // ———— 激活 ————

  /**
   * 开始一次激活：预约序号与改动回合、把收件箱里的旧消息排在首条消息之前、进执行闸门。
   * 起步放在微任务里——调用方先拿到激活句柄（前台要挂等待），装配才开始
   */
  private activate(dir: ParentDirectory, record: ChildRecord, input: ActivationInput): ActiveActivation {
    const stored = record.stored
    const limits = this.context.registry.getConfig().limits
    const configuredTurns =
      input.definition?.maxTurns
        ?? input.definitions.find((agent) => agent.name === stored.type)?.maxTurns
        ?? limits.maxTurns
    const maxTurns = configuredTurns > 0 ? Math.min(configuredTurns, AGENT_MAX_TURNS_CAP) : undefined
    const maxDurationMinutes = limits.maxDurationMinutes
    const maxDurationMs = maxDurationMinutes > 0 ? maxDurationMinutes * 60_000 : 0
    const seq = dir.index.seq + 1
    dir.index.seq = seq
    stored.activations++
    stored.lastSeq = seq
    stored.status = 'queued'
    // 归属锁定首次启动的那次父工具调用：后续 send_message（含兄弟互发）不能覆盖它，否则回退归属与 UI 绑定都会串位
    if (stored.parentCallId === '' && input.callId !== undefined) stored.parentCallId = input.callId
    delete stored.stopReason
    delete stored.endedAt
    delete stored.guardrailDeferred
    delete stored.guardrailReason
    delete stored.lastError
    // 收件箱里的旧消息（上次没来得及消费的投递）首先送达，新消息排在其后；随信暂存的用量一并转入本次激活且只消费一次
    const inbox = stored.inbox ?? []
    const inboxUsage = stored.inboxUsage
    stored.inbox = []
    delete stored.inboxUsage
    const outcome = deferred<ActivationOutcome>()
    const activation: ActiveActivation = {
      controller: new AbortController(),
      officeInputs: input.officeInputs,
      seq,
      ledger: new Activation({ maxTurns, foreground: !input.background, maxDurationMs }, () => this.halt(record, activation)),
      maxTurns,
      maxDurationMinutes,
      background: input.background,
      launcher: input.launcher,
      prompt: [...inbox, ...(input.prompt === '' ? [] : [input.prompt])].join('\n\n'),
      definitions: input.definitions,
      definition: input.definition,
      changeTurn: { turnId: changeTurnId(stored.id, seq), owner: {} },
      origin: {
        kind: 'subagent',
        name: stored.name,
        type: stored.type,
        childSessionId: stored.id,
        parentSessionId: dir.parentSessionId,
        parentCallId: stored.parentCallId,
        activationSeq: seq
      },
      done: outcome.promise,
      resolveOutcome: outcome.resolve,
      waiters: new Set(),
      nested: inboxUsage === undefined ? [] : [inboxUsage],
      phase: 'queued',
      run: undefined,
      preStart: [],
      missedSteers: [],
      failedSteers: [],
      deferredResumes: [],
      stopAfterStart: false,
      streamOpen: false,
      inputs: 0,
      settled: false,
      pendingInputs: inbox.length,
      stallTimer: undefined,
      stallInterval: STALL_FIRST_MS,
      stallBase: { at: this.now(), seq: 0 },
      stallFiredAt: undefined
    }
    record.activation = activation
    this.persist(dir)
    this.publish(dir)
    dir.waiting.push({ record, activation })
    this.pump(dir)
    return activation
  }

  /** 执行闸门：每会话并行上限可配，全局上限随它自动放宽；先到先起 */
  private pump(dir: ParentDirectory): void {
    const limits = this.context.registry.getConfig().limits
    const globalCap = this.globalLimit(limits.maxRunningPerSession)
    while (!this.shuttingDown && !dir.closed && dir.waiting.length > 0 && dir.running.size < limits.maxRunningPerSession && this.globalRunning < globalCap) {
      // 排队期间已被停下或不再是当前激活的条目直接跳过；绑定这次激活进微任务，防立即续聊时错启动或双计 globalRunning
      const entry = dir.waiting.shift()
      if (entry === undefined) break
      const { record, activation } = entry
      if (record.activation !== activation || activation.settled) continue
      if (dir.running.has(record.stored.id)) continue
      dir.running.add(record.stored.id)
      this.globalRunning++
      void Promise.resolve().then(() => this.start(dir, record, activation))
    }
  }

  /** 全局名额让出后先推当前会话，再依次推其余有排队项的会话，防止跨会话饿死 */
  private pumpAll(priorityDir: ParentDirectory): void {
    this.pump(priorityDir)
    if (this.shuttingDown) return
    const maxGlobal = this.globalLimit(this.context.registry.getConfig().limits.maxRunningPerSession)
    for (const other of this.directories.values()) {
      if (this.globalRunning >= maxGlobal) break
      if (other !== priorityDir && !other.closed && other.waiting.length > 0) this.pump(other)
    }
  }

  /** 装配并启动（闸门放行后）：预约改动回合 → 交给 child-bridge → 补投启动前收到的消息 */
  private async start(dir: ParentDirectory, record: ChildRecord, activation: ActiveActivation): Promise<void> {
    if (record.activation !== activation || activation.settled) return
    activation.phase = 'starting'
    const parentSessionId = dir.parentSessionId
    const roots = this.context.ports.workspaceOf(parentSessionId)?.roots ?? []
    let run: ChildRun
    try {
      this.context.ports.changes.begin(parentSessionId, activation.changeTurn.turnId, activation.changeTurn.owner, roots)
      run = await this.context.ports.startChild(
        this.spec(dir, record, activation),
        (event) => this.onChildEvent(dir, record, activation, event)
      )
    } catch (error) {
      // 没进入运行就失败（装配炸、首条消息被拒、定义已不存在）：按 error 收口，首条消息回收入件箱
      activation.ledger.fail(messageOf(error))
      await this.settle(dir, record, activation, undefined)
      return
    }
    // startChild 交回运行句柄后立即接管 run.done，确保后续排空与中止分支抛错也不会漏掉结算
    void run.done.then(
      (done) => this.settle(dir, record, activation, done),
      (error: unknown) => {
        activation.ledger.fail(messageOf(error))
        return this.settle(dir, record, activation, undefined)
      }
    )
    /** 跨 await 读 settled 要走函数：直接读属性会被流分析收窄成恒假 */
    const isSettled = (): boolean => activation.settled || record.activation !== activation
    // 先排空排队与装配期间收到的 preStart，再公开 activation.run，保证消息严格按到达顺序进 steer 队列；若已待中止则不必再 steer，留给 settle 收进收件箱
    while (activation.preStart.length > 0 && !isSettled() && !activation.stopAfterStart) {
      const text = activation.preStart.shift()!
      await this.deliverSteer(dir, record, activation, run, text)
    }
    if (isSettled()) return
    activation.run = run
    activation.phase = 'running'
    record.stored.status = 'running'
    record.stored.startedAt = this.now()
    this.persist(dir)
    this.publish(dir)
    if (activation.background) this.armStall(dir, record)
    // 观测：激活开始记进父会话的运行时控制台（来源标在条目键值位）
    this.context.ports.noteStarted(parentSessionId, activation.origin, { background: activation.background })
    // 装配（含 preStart 排空）期间收到中止：现在才拿得到句柄
    if (activation.stopAfterStart) {
      void run.abort().catch((error: unknown) => {
        process.stderr.write(`[host] 子会话中止未正常完成（${record.stored.name}）: ${messageOf(error)}\n`)
      })
    }
  }

  /** ChildRunSpec：定义、深度、上限与这次激活的类型快照；还能再委派时才给 subagent 工具 */
  private spec(dir: ParentDirectory, record: ChildRecord, activation: ActiveActivation): ChildRunSpec {
    const stored = record.stored
    // 技能 fork 的定义不在回合快照里：用启动时随激活保存的那一份
    const definition = activation.definition ?? activation.definitions.find((agent) => agent.name === stored.type)
    if (definition === undefined) throw new Error(`子智能体类型 "${stored.type}" 的定义已不存在，无法启动 ${stored.name}`)
    const maxDepth = this.context.registry.getConfig().limits.maxDepth
    // 技能 fork 是一次性的工作者，不再委派：它不会成为任何子会话的启动方，也就不会被下级的结算唤醒
    const delegate = stored.skill === undefined && canDelegate(stored.depth, maxDepth) && activation.definitions.length > 0
    const caller: DelegationCaller = { parentSessionId: dir.parentSessionId, selfName: stored.name, depth: stored.depth, childId: stored.id, definitions: activation.definitions }
    return {
      childId: stored.id,
      parentSessionId: dir.parentSessionId,
      origin: activation.origin,
      definition,
      transcriptCwd: stored.transcriptCwd,
      depth: stored.depth,
      maxDepth,
      // 子会话里的技能 fork 与它自己的委派工具看同一份类型快照
      definitions: activation.definitions,
      tools: delegate ? createDelegationTools(this, () => caller) : [],
      agentsSection: delegate
        ? agentsSectionText(activation.definitions.map((agent) => toAgentSummary(agent, true)), this.context.registry.getConfig().limits.maxRunningPerSession)
        : null,
      launchedBy: activation.launcher,
      prompt: activation.prompt,
      // 续聊回放自己的转录，不重新分叉
      fork: stored.fork && stored.activations === 1,
      changeTurn: activation.changeTurn,
      signal: activation.controller.signal,
      limits: {
        ...(activation.maxTurns !== undefined && { maxTurns: activation.maxTurns }),
        foreground: !activation.background,
        maxDurationMs: activation.maxDurationMinutes > 0 ? activation.maxDurationMinutes * 60_000 : 0
      },
      ...(activation.officeInputs === undefined ? {} : { officeInputs: activation.officeInputs })
    }
  }

  /** bridge 折叠好的子会话事件：喂账本、维护输入计数与停滞提醒、转发实时镜像与过程直播 */
  private onChildEvent(dir: ParentDirectory, record: ChildRecord, activation: ActiveActivation, event: ChildEvent): void {
    if (record.activation !== activation || activation.settled) return
    activation.ledger.handle(event)
    if (event.type === 'settled') return
    if (event.type === 'runStart') {
      // 过程直播从这里开始：先给此前历史的快照，此后的直播项接在它后面。此刻新激活的首条消息还没进转录，
      // 快照恰好只含历史；读不出转录就不带 messages，宿主保留手里的内容
      activation.streamOpen = true
      const messages = this.snapshot(record)
      this.emitStream(record, { method: 'run.started', params: { runId: activation.changeTurn.turnId, ...(messages !== undefined && { messages }) } })
      return
    }
    const stream = this.streamEvent(activation, event)
    if (stream !== undefined) this.emitStream(record, stream)
    if (event.type === 'retryChanged') {
      const slot = event.state.scope === 'compaction' ? 'compaction' : 'dialogue'
      const active = event.state.status === 'waiting' || event.state.status === 'retrying'
      const nextRetries = { ...activation.retries }
      if (active) nextRetries[slot] = event.state
      else delete nextRetries[slot]
      activation.retries = nextRetries.dialogue !== undefined || nextRetries.compaction !== undefined ? nextRetries : undefined
      this.publish(dir)
      return
    }
    if (event.type === 'turnStart') {
      // turn_start = 上一步的 steering 已被消费
      activation.pendingInputs = 0
      return
    }
    if (event.type === 'interactionStart') {
      // 等用户裁决不是子会话停滞：停表，裁决结束（算一次进展）再从头排
      if (activation.stallTimer !== undefined) clearTimeout(activation.stallTimer)
      activation.stallTimer = undefined
      this.publish(dir)
      return
    }
    if (event.type === 'interactionEnd') this.publish(dir)
    record.stored.lastActivityAt = this.now()
    if (activation.background) this.armStall(dir, record)
    this.scheduleActivity(dir, record)
  }

  /** 中止的发起方（账本的 abort 回调）：按阶段分派，先到先得由账本保证 */
  private halt(record: ChildRecord, activation: ActiveActivation): void {
    activation.controller.abort()
    if (activation.settled) return
    // 还在排队等闸门：不必为一个立刻要停的运行去装配，从等候队列摘除并直接落定
    if (activation.phase === 'queued') {
      const index = record.dir.waiting.findIndex((entry) => entry.activation === activation)
      if (index >= 0) record.dir.waiting.splice(index, 1)
      void this.settle(record.dir, record, activation, undefined)
      return
    }
    if (activation.run === undefined) {
      activation.stopAfterStart = true
      return
    }
    void activation.run.abort().catch((error: unknown) => {
      process.stderr.write(`[host] 子会话中止未正常完成（${record.stored.name}）: ${messageOf(error)}\n`)
    })
  }

  /** 运行落定：先完成改动回合异步收尾，再原子落定状态/收件箱/用量/发布与放门，最后续跑窗口期排入的消息 */
  private async settle(dir: ParentDirectory, record: ChildRecord, activation: ActiveActivation, done: RunDone | undefined): Promise<void> {
    if (activation.settled || record.activation !== activation) return
    activation.settled = true
    if (activation.stallTimer !== undefined) clearTimeout(activation.stallTimer)
    activation.stallTimer = undefined
    for (const wake of activation.waiters) wake()
    activation.waiters.clear()
    const outcome = activation.ledger.finish()
    if (done?.officeCandidates !== undefined && outcome.stopReason === 'completed') outcome.text += `\n\nHost 已验收办公候选（只转授给父会话，尚未申报交付）：${done.officeCandidates.join('；')}`
    if (activation.phase !== 'queued') {
      const turn = activation.changeTurn
      const result = outcome.stopReason === 'completed' ? 'completed' : outcome.stopReason === 'error' ? 'error' : 'aborted'
      try {
        if (!this.context.ports.changes.finishEmpty(dir.parentSessionId, turn.turnId, turn.owner)) {
          await this.context.ports.changes.finalize(dir.parentSessionId, turn.turnId, turn.owner, result)
        }
      } catch (error) {
        process.stderr.write(`[host] 子会话改动回合收尾失败（${turn.turnId}）: ${messageOf(error)}\n`)
      }
    }
    const stored = record.stored
    stored.status = statusForStopReason(outcome.stopReason)
    stored.stopReason = outcome.stopReason
    stored.endedAt = this.now()
    if (outcome.guardrailReason !== undefined) {
      stored.guardrailReason = outcome.guardrailReason
      if (outcome.error !== undefined) stored.lastError = outcome.error
      stored.guardrailDeferred = true
    } else {
      delete stored.guardrailReason
      delete stored.lastError
      delete stored.guardrailDeferred
    }
    // 过程直播收尾：以权威转录整段替换此前的直播项（pi 实例已释放，转录在此刻定稿）。
    // 排队中被停、装配前就失败的激活没有直播（streamOpen 为假），不发终态
    if (activation.streamOpen) {
      activation.streamOpen = false
      this.emitStream(record, this.streamOutcome(activation, outcome, this.snapshot(record)))
    }
    // 没进转录的消息先全部回收入件箱落盘（崩溃安全）：首条消息没被接受，或已接收却没来得及在本次运行里消费
    const undelivered = done?.undelivered ?? []
    const missedSteers = activation.missedSteers
    const preStart = activation.preStart
    const leftover = [...(done?.delivered === true ? [] : [activation.prompt]), ...undelivered, ...missedSteers, ...activation.failedSteers, ...preStart]
    activation.preStart = []
    activation.missedSteers = []
    activation.failedSteers = []
    if (leftover.length > 0) stored.inbox = [...(stored.inbox ?? []), ...leftover]
    stored.usage = addSubagentUsage(stored.usage, outcome.usage)
    record.activation = undefined
    if (dir.running.delete(stored.id)) this.globalRunning--
    if (!dir.closed) {
      this.persist(dir)
      this.publish(dir)
    }
    activation.resolveOutcome(outcome)
    this.pumpAll(dir)
    // 观测：激活收尾（状态、轮次、用量、耗时）
    this.context.ports.noteSettled(dir.parentSessionId, activation.origin, {
      status: stored.status,
      turns: outcome.turns,
      durationMs: outcome.durationMs,
      ...(outcome.usage !== undefined && { totalTokens: outcome.usage.totalTokens })
    })
    // 前台的报告经工具结果回去；Host 退出与父会话被删没有接收方。其余每次激活恰好一条通知
    if (!dir.closed && !this.shuttingDown && activation.background && outcome.stopReason !== 'host_restart') {
      // 用量 = 本次激活自己的 + 下级结算带回的，随通知给接收方；下级的由此一层层往上汇总
      const usage = activation.nested.reduce<SubagentUsageSummary | undefined>((sum, item) => addSubagentUsageSummary(sum, item), toSummary(outcome.usage, 1))
      const text = subagentHostMessage('subagent_notice', settlementBody(outcome, this.source(record)))
      const launcher = dir.records.find((candidate) => candidate.stored.name === activation.launcher)
      // 启动方是根会话（或已不在目录里）：进它的结算队列。是子会话：投给它——在跑则下一步送达，
      // 空闲则带着通知开始新的一轮，它的结算再往上走
      if (launcher === undefined || activation.launcher === AGENT_ROOT_NAME) {
        const summary = settlementSummary(outcome)
        dir.queue.enqueue({
          kind: 'settlement',
          text,
          names: [stored.name],
          usage,
          status: stored.status,
          ...(summary !== undefined && { summary })
        })
      } else {
        this.deliverToChild(dir, launcher, text, usage, undefined, 'auto')
      }
    }
    const hasWakeLeftover =
      outcome.stopReason === 'completed' &&
      done?.delivered === true &&
      stored.skill === undefined &&
      stored.guardrailDeferred !== true &&
      (undelivered.length > 0 || missedSteers.length > 0 || preStart.length > 0)
    const deferredResumes = activation.deferredResumes.splice(0)
    if (deferredResumes.length > 0) {
      if (this.canAutoResume(dir) && stored.skill === undefined && stored.guardrailDeferred !== true) {
        for (const pending of deferredResumes) {
          this.deliverToChild(dir, record, pending.text, pending.usage, pending.callId, 'auto')
        }
      } else if (!dir.closed && this.context.ports.parentState(dir.parentSessionId) !== 'missing') {
        stored.inbox = [...(stored.inbox ?? []), ...deferredResumes.map((pending) => pending.text)]
        for (const pending of deferredResumes) {
          if (pending.usage !== undefined) stored.inboxUsage = addSubagentUsageSummary(stored.inboxUsage, pending.usage)
        }
        this.persist(dir)
      }
    } else if (hasWakeLeftover && (stored.inbox?.length ?? 0) > 0 && this.canAutoResume(dir)) {
      const idle = (): boolean => record.activation === undefined
      if (!idle()) return
      // 自然完成瞬间抵达或未消费的投递/下级结算已落盘 inbox；立刻唤醒，避免消息永久滞留
      this.activate(dir, record, {
        prompt: '',
        background: true,
        launcher: stored.launchedBy,
        definitions: this.turnDefinitions(dir),
        callId: undefined
      })
    }
  }

  // ———— 投递 ————

  /**
   * 把一条消息投给子会话：在跑则进它的 steer 队列（下一步送达），排队或装配中则启动后首先送达，
   * 空闲（含冷态）则开始新的一轮。usage 是下级结算带回的用量，记到它接收的那次激活里
   */
  private deliverToChild(
    dir: ParentDirectory,
    target: ChildRecord,
    text: string,
    usage: SubagentUsageSummary | undefined,
    callId: string | undefined,
    source: 'auto' | 'explicit'
  ): ChildDelivery {
    const activation = target.activation
    if (activation !== undefined) {
      if (activation.settled) {
        activation.deferredResumes.push({ text, usage, callId })
        return 'queued'
      }
      if (!this.canAutoResume(dir) || (source === 'auto' && target.stored.guardrailDeferred === true)) {
        // 退出、归档、回退窗口或子会话熔断暂缓态内不向在跑子会话自动 steer，改为落盘收件箱留待显式恢复
        if (!dir.closed && this.context.ports.parentState(dir.parentSessionId) !== 'missing') {
          target.stored.inbox = [...(target.stored.inbox ?? []), text]
          if (usage !== undefined) target.stored.inboxUsage = addSubagentUsageSummary(target.stored.inboxUsage, usage)
          this.persist(dir)
        }
        return 'queued'
      }
      if (usage !== undefined) activation.nested.push(usage)
      this.noteInput(activation)
      if (activation.run === undefined) activation.preStart.push(text)
      else void this.deliverSteer(dir, target, activation, activation.run, text)
      return activation.run === undefined ? 'queued' : 'steered'
    }
    if (!this.canAutoResume(dir) || (source === 'auto' && target.stored.guardrailDeferred === true)) {
      // 退出、归档、已删、回退窗口或子会话熔断暂缓态内绝不自动新起激活（也不把状态写成 queued）
      if (!dir.closed && this.context.ports.parentState(dir.parentSessionId) !== 'missing') {
        target.stored.inbox = [...(target.stored.inbox ?? []), text]
        if (usage !== undefined) target.stored.inboxUsage = addSubagentUsageSummary(target.stored.inboxUsage, usage)
        this.persist(dir)
      }
      return 'queued'
    }
    const resumed = this.activate(dir, target, {
      prompt: text,
      background: true,
      launcher: target.stored.launchedBy,
      definitions: this.turnDefinitions(dir),
      callId
    })
    if (usage !== undefined) resumed.nested.push(usage)
    return 'started'
  }

  /** 向在跑的子会话 steer 一条消息；拒收或抛错时按是否已落定归入 missedSteers/failedSteers、延后队列或收件箱 */
  private async deliverSteer(
    dir: ParentDirectory,
    record: ChildRecord,
    activation: ActiveActivation,
    run: ChildRun,
    text: string
  ): Promise<void> {
    let rejectedGracefully = false
    try {
      if (await run.steer(text)) return
      rejectedGracefully = true
    } catch (error) {
      process.stderr.write(`[host] 子会话消息投递失败（${record.stored.name}）: ${messageOf(error)}\n`)
    }
    // 运行恰好结束：这条消息没进转录。结算还没走就归入本次激活的清单（优雅拒收在自然完成时唤醒）
    if (!activation.settled) {
      if (rejectedGracefully) activation.missedSteers.push(text)
      else activation.failedSteers.push(text)
      return
    }
    // 仍处于 finalize 收尾窗口：进 deferredResumes，由 settle 统一决定唤醒或落盘
    if (record.activation === activation) {
      activation.deferredResumes.push({ text, usage: undefined, callId: undefined })
      return
    }
    if (rejectedGracefully && record.stored.skill === undefined && this.canAutoResume(dir) &&
      record.stored.guardrailDeferred !== true &&
      (record.activation !== undefined || record.stored.stopReason === 'completed')) {
      this.deliverToChild(dir, record, text, undefined, undefined, 'auto')
      return
    }
    if (!dir.closed && this.context.ports.parentState(dir.parentSessionId) !== 'missing') {
      record.stored.inbox = [...(record.stored.inbox ?? []), text]
      this.persist(dir)
    }
  }

  /** 前台报告的用量：归到工具调用所在的父回合；启动方是子会话时记到它这次激活里，随它的结算往上走 */
  private attributeUsage(caller: DelegationCaller, usage: SubagentUsageSummary): void {
    if (caller.childId === undefined) {
      this.context.ports.noteUsage(caller.parentSessionId, usage, 'tool')
      return
    }
    const activation = this.recordById(caller.parentSessionId, caller.childId)?.activation
    if (activation !== undefined) activation.nested.push(usage)
  }

  /** 根会话的输入 = 结算队列里的新条目，或本回合内已合流、下一步才送达的宿主消息；等待不消费输入 */
  private async waitForRoot(parentSessionId: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<boolean> {
    const queue = this.directories.get(parentSessionId)?.queue
    if ((queue?.pending ?? 0) > 0 || this.context.ports.pendingInput(parentSessionId)) return true
    return queue === undefined ? false : queue.waitForInput(timeoutMs, signal)
  }

  /** 子会话的输入 = 投给它的消息、下级的结算通知；已在途的（上一步之后到的）立即返回 */
  private async waitForChild(caller: DelegationCaller, timeoutMs: number, signal: AbortSignal | undefined): Promise<boolean> {
    const activation = caller.childId === undefined ? undefined : this.recordById(caller.parentSessionId, caller.childId)?.activation
    if (activation === undefined) return false
    if (activation.pendingInputs > 0) return true
    return new Promise<boolean>((resolve) => {
      const finish = (arrived: boolean): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        activation.waiters.delete(wake)
        resolve(arrived)
      }
      const wake = (): void => finish(true)
      const onAbort = (): void => finish(false)
      const timer = setTimeout(() => finish(false), timeoutMs)
      activation.waiters.add(wake)
      signal?.addEventListener('abort', onAbort)
      if (signal?.aborted) onAbort()
    })
  }

  /** 一条输入进了某次激活：计数并唤醒等输入的 wait_agent */
  private noteInput(activation: ActiveActivation): void {
    activation.pendingInputs++
    for (const wake of activation.waiters) wake()
    activation.waiters.clear()
  }

  // ———— 停滞提醒（只针对后台子会话；只报告不停止，停不停由主智能体判断）————

  /** 排程下一次检查：进展的序号变了就从头算（15 分钟起），否则接着上次的间隔 */
  private armStall(dir: ParentDirectory, record: ChildRecord): void {
    const activation = record.activation
    if (activation === undefined || activation.settled || activation.stallTimer !== undefined) return
    const progress = activation.ledger.stallProgress
    if (progress.seq !== activation.stallBase.seq) {
      activation.stallBase = progress
      activation.stallInterval = STALL_FIRST_MS
    }
    const due = Math.max(activation.stallBase.at, activation.stallFiredAt ?? 0) + activation.stallInterval
    activation.stallTimer = setTimeout(() => {
      activation.stallTimer = undefined
      this.stallFired(dir, record)
    }, Math.max(0, due - this.now()))
    activation.stallTimer.unref()
  }

  private stallFired(dir: ParentDirectory, record: ChildRecord): void {
    const activation = record.activation
    if (activation === undefined || activation.settled) return
    const ledger = activation.ledger
    const progress = ledger.stallProgress
    // 刚有进展（事件与计时器竞态）：不报，按新的基准重排
    if (progress.seq !== activation.stallBase.seq) {
      this.armStall(dir, record)
      return
    }
    dir.queue.enqueue({
      kind: 'stall',
      text: subagentHostMessage(
        'subagent_stall',
        stallReminderText({ name: record.stored.name, description: record.stored.description, idleMs: this.now() - progress.at, activity: ledger.activity })
      ),
      names: [record.stored.name],
      usage: undefined,
      // 出队时仍在跑且进展未变才送（挂起过的条目可能已经过时）
      valid: () => !activation.settled && ledger.stallProgress.seq === progress.seq
    })
    activation.stallFiredAt = this.now()
    activation.stallInterval = Math.min(activation.stallInterval * 2, STALL_MAX_MS)
    this.armStall(dir, record)
  }

  // ———— 实时镜像 ————

  /** 节流 300ms：窗口内的最后一个镜像延迟一帧下发（流式 token 很密） */
  private scheduleActivity(dir: ParentDirectory, record: ChildRecord): void {
    dir.activityPending.set(record.stored.id, record)
    if (dir.activityTimer !== undefined) return
    dir.activityTimer = setTimeout(() => {
      dir.activityTimer = undefined
      const pending = [...dir.activityPending.values()]
      dir.activityPending.clear()
      for (const pendingRecord of pending) this.emitActivity(pendingRecord)
    }, ACTIVITY_THROTTLE_MS)
    dir.activityTimer.unref()
  }

  private emitActivity(record: ChildRecord): void {
    const activation = record.activation
    if (activation === undefined || activation.settled || record.dir.closed) return
    this.context.ports.notifyActivity({
      sessionId: record.dir.parentSessionId,
      subagentId: record.stored.id,
      origin: { parentSessionId: record.dir.parentSessionId, parentCallId: record.stored.parentCallId },
      activity: activation.ledger.activity
    })
  }

  // ———— 过程直播（subagents.stream：过程页逐字直播）————

  /** ChildEvent → 直播事件。账本专用的信号（轮次起止、审批与提问的挂起起止）没有直播对应，返回 undefined */
  private streamEvent(activation: ActiveActivation, event: ChildEvent): SubagentStreamEvent | undefined {
    const runId = activation.changeTurn.turnId
    switch (event.type) {
      case 'inputDelivered':
        activation.inputs++
        return { method: 'input.delivered', params: { messageId: `${runId}:${activation.inputs}`, text: event.text, timestamp: event.timestamp } }
      case 'textDelta':
        return { method: 'message.delta', params: { messageId: runId, delta: event.delta, kind: 'text' } }
      case 'thinkingDelta':
        return { method: 'message.delta', params: { messageId: runId, delta: event.delta, kind: 'thinking' } }
      case 'toolStart':
        return { method: 'tool.started', params: { callId: event.callId, name: event.name, kind: event.kind, summary: event.summary } }
      case 'toolProgress':
        // 工具还没有可显示的输出（空快照）不发
        return event.text === '' ? undefined : { method: 'tool.progress', params: { callId: event.callId, text: event.text } }
      case 'toolEnd':
        return {
          method: 'tool.completed',
          params: {
            callId: event.callId,
            isError: event.isError,
            summary: event.summary,
            ...(event.diff !== undefined && { diff: event.diff }),
            ...(event.fileRefs.length > 0 && { fileRefs: event.fileRefs }),
            ...(event.mcpResult !== undefined && { mcpResult: event.mcpResult }),
            ...(event.webResult !== undefined && { webResult: event.webResult }),
            ...(event.subagent !== undefined && { subagent: event.subagent }),
            ...(event.htmlRender !== undefined && { htmlRender: event.htmlRender })
          }
        }
      case 'retryChanged': {
        const { sessionId: _ignored, ...rest } = event.state
        return { method: 'retry.changed', params: rest }
      }
      case 'runStart':
      case 'turnStart':
      case 'turnEnd':
      case 'interactionStart':
      case 'interactionEnd':
      case 'settled':
        return undefined
    }
  }

  /** 激活落定时的直播终态：完成是 run.completed，其余都是 run.failed——出错带原因，被停下带说明 */
  private streamOutcome(activation: ActiveActivation, outcome: ActivationOutcome, messages: ChatMessage[] | undefined): SubagentStreamEvent {
    const runId = activation.changeTurn.turnId
    const snapshot = messages === undefined ? {} : { messages }
    if (outcome.stopReason === 'error') {
      return {
        method: 'run.failed',
        params: {
          runId,
          reason: 'error',
          ...(outcome.guardrailReason !== undefined && { guardrailReason: outcome.guardrailReason }),
          message: outcome.error ?? '子会话运行失败',
          ...snapshot
        }
      }
    }
    if (outcome.stopReason === 'completed') return { method: 'run.completed', params: { runId, ...snapshot } }
    const note =
      outcome.stopReason === 'max_turns' ? `已达轮数上限（${activation.maxTurns ?? 0} 轮），运行被中止`
        : outcome.stopReason === 'timeout' ? `已达运行时长上限（${activation.maxDurationMinutes} 分钟），运行被中止`
          : outcome.stopReason === 'inactivity' ? '长时间没有活动，运行被中止'
            : outcome.stopReason === 'host_restart' ? '宿主退出，运行被中断'
              : '已停止'
    return { method: 'run.failed', params: { runId, reason: 'aborted', message: note, ...snapshot } }
  }

  /**
   * 子转录的呈现快照（直播用）。读不出来不拦运行：返回 undefined，直播里不带 messages，
   * 宿主保留手里的内容；回查路径（session.subagentMessages）仍会如实报错
   */
  private snapshot(record: ChildRecord): ChatMessage[] | undefined {
    try {
      return this.context.ports.readChildMessages(record.dir.parentSessionId, record.stored.id, record.stored.transcriptCwd)
    } catch (error) {
      process.stderr.write(`[host] 子会话转录快照读取失败（${record.stored.name}）: ${messageOf(error)}\n`)
      return undefined
    }
  }

  /** 父会话已删或 Host 退出中：没有接收方，不再发直播事件 */
  private emitStream(record: ChildRecord, event: SubagentStreamEvent): void {
    if (record.dir.closed || this.shuttingDown) return
    this.context.ports.notifyStream({ sessionId: record.dir.parentSessionId, subagentId: record.stored.id, event })
  }

  // ———— 内部 ————

  /** 父会话的子会话目录：首次用到时从盘上加载。父会话不存在返回 undefined */
  private directory(parentSessionId: string): ParentDirectory | undefined {
    if (this.context.ports.parentState(parentSessionId) === 'missing') return undefined
    const existing = this.directories.get(parentSessionId)
    if (existing !== undefined) return existing
    const index = this.context.persistence.read(parentSessionId) ?? { version: 1, seq: 0, subagents: [] }
    const dir: ParentDirectory = {
      parentSessionId,
      index,
      records: [],
      queue: new SettlementQueue(parentSessionId, this.context.ports, () => this.syncQueue(dir)),
      running: new Set(),
      waiting: [],
      turnKey: undefined,
      definitions: undefined,
      activityPending: new Map(),
      activityTimer: undefined,
      closed: false
    }
    dir.records = dir.index.subagents.map((stored) => ({ dir, stored, activation: undefined }))
    dir.queue.hydrate(index.deferred === true || this.deferredParents.has(parentSessionId), index.pendingQueue ?? [])
    this.directories.set(parentSessionId, dir)
    return dir
  }

  /** 将父会话暂缓态与待送达队列同步写回 index.json，避免 Host 重启丢失通知或解除熔断保护。 */
  private syncQueue(dir: ParentDirectory): void {
    if (dir.closed) return
    if (dir.queue.isDeferred) dir.index.deferred = true
    else delete dir.index.deferred
    const pending = dir.queue.snapshot()
    if (pending.length > 0) dir.index.pendingQueue = pending
    else delete dir.index.pendingQueue
    this.persist(dir)
  }

  /** 准入：退出中、父会话已删或已归档时拒绝新的启动与投递（在跑的照旧收尾） */
  private activeLimit(maxRunningPerSession: number): number {
    return this.context.limits?.maxActivePerSession ?? Math.max(maxRunningPerSession * 4, 32)
  }

  private globalLimit(maxRunningPerSession: number): number {
    return this.context.limits?.maxRunningGlobal ?? Math.max(maxRunningPerSession * 2, 16)
  }

  private isParentRewinding(dir: ParentDirectory): boolean {
    return this.context.ports.isParentRewinding?.(dir.parentSessionId) === true
  }

  private canAutoResume(dir: ParentDirectory): boolean {
    return !dir.closed && !this.shuttingDown && this.context.ports.parentState(dir.parentSessionId) === 'active' && !this.isParentRewinding(dir)
  }

  private assertAdmission(dir: ParentDirectory): string | undefined {
    if (this.shuttingDown || dir.closed) return '宿主正在退出，子智能体不再受理新的工作'
    if (this.context.ports.parentState(dir.parentSessionId) === 'archived') return '父会话已归档，子智能体暂停受理；恢复父会话后再试'
    if (this.isParentRewinding(dir)) return '父会话正在回退对话，子智能体暂停受理；回退完成后再试'
    return undefined
  }

  private recordById(parentSessionId: string, childId: string): ChildRecord | undefined {
    if (childId === '') return undefined
    return this.directory(parentSessionId)?.records.find((record) => record.stored.id === childId)
  }

  /** ancestor 是不是 target 的某一层启动方（含它自己被谁启动）；沿 launchedBy 向上走，防同名环 */
  private isDescendant(dir: ParentDirectory, target: ChildRecord, ancestor: string): boolean {
    const visited = new Set<string>()
    let launcher = target.stored.launchedBy
    while (launcher !== AGENT_ROOT_NAME && !visited.has(launcher)) {
      if (launcher === ancestor) return true
      visited.add(launcher)
      launcher = dir.records.find((record) => record.stored.name === launcher)?.stored.launchedBy ?? AGENT_ROOT_NAME
    }
    return false
  }

  private rootCaller(parentSessionId: string): DelegationCaller {
    const dir = this.directory(parentSessionId)
    return { parentSessionId, selfName: AGENT_ROOT_NAME, depth: 0, definitions: dir === undefined ? [] : this.turnDefinitions(dir) }
  }

  /** 本回合的定义快照：回合身份变了才重读，回合内固定用这份（与 cogent_agents 段同一份） */
  private turnDefinitions(dir: ParentDirectory): AgentDefinition[] {
    const cached = dir.definitions
    const key = this.context.ports.parentRun(dir.parentSessionId)
    if (cached !== undefined && (key === undefined || key === dir.turnKey)) return cached
    dir.turnKey = key
    const fresh = this.snapshotDefinitions(dir.parentSessionId)
    dir.definitions = fresh
    return fresh
  }

  private snapshotDefinitions(parentSessionId: string): AgentDefinition[] {
    const snapshot = this.context.registry.snapshot(this.context.ports.workspaceOf(parentSessionId)?.roots ?? [])
    if (snapshot.errors.length > 0) {
      process.stderr.write(`[host] 子智能体定义诊断（会话 ${parentSessionId}）: ${snapshot.errors.join('；')}\n`)
    }
    return snapshot.agents
  }

  private source(record: ChildRecord): ReportSource {
    return { name: record.stored.name, type: record.stored.type, childSessionId: record.stored.id }
  }

  private activeActivations(): ActiveActivation[] {
    return [...this.directories.values()].flatMap((dir) => dir.records.flatMap((record) => (record.activation === undefined ? [] : [record.activation])))
  }

  /** 落盘（尽力：失败只记诊断并返回 false，供预算等硬约束调用方回滚） */
  private persist(dir: ParentDirectory): boolean {
    if (dir.closed) return false
    dir.index.subagents = dir.records.map((record) => record.stored)
    try {
      this.context.persistence.write(dir.parentSessionId, dir.index)
      return true
    } catch (error) {
      process.stderr.write(`[host] 子会话索引写入失败（${dir.parentSessionId}）: ${messageOf(error)}\n`)
      return false
    }
  }

  private publish(dir: ParentDirectory): void {
    if (dir.closed) return
    this.context.ports.notify('subagents.updated', { sessionId: dir.parentSessionId, subagents: this.states(dir.parentSessionId) })
  }
}

/** 为新建子会话挑一枚实例颜色：优先避开本会话已有记录与在跑兄弟的配色，在剩余调色盘里随机选取 */
function pickInstanceColor(dir: ParentDirectory, preferred?: AgentColor): AgentColor {
  const historyUsed = new Set(
    dir.records.map((record) => record.stored.color).filter((color): color is AgentColor => color !== undefined)
  )
  let pool = AGENT_COLORS.filter((color) => !historyUsed.has(color))
  if (pool.length === 0) {
    const activeUsed = new Set(
      dir.records
        .filter((record) => {
          const status = liveStatus(record)
          return status === 'running' || status === 'queued'
        })
        .map((record) => record.stored.color)
        .filter((color): color is AgentColor => color !== undefined)
    )
    pool = AGENT_COLORS.filter((color) => !activeUsed.has(color))
  }
  const candidates = pool.length > 0 ? pool : AGENT_COLORS
  if (preferred !== undefined && candidates.includes(preferred)) return preferred
  return candidates[randomInt(candidates.length)]
}

/** 激活存在时的对外状态：排队/装配中算 queued，运行句柄就绪才算 running */
function statusOf(stored: StoredSubagent, activation: ActiveActivation | undefined): SubagentState['status'] {
  if (activation === undefined) return stored.status
  return activation.run === undefined ? 'queued' : 'running'
}

/** 有激活时的对外状态（list_agents 与计运行数共用） */
function liveStatus(record: ChildRecord): SubagentState['status'] {
  return statusOf(record.stored, record.activation)
}

/** 父会话视角的快照行 */
function project(parentSessionId: string, stored: StoredSubagent, activation: ActiveActivation | undefined): SubagentState {
  const waitingFor = activation?.ledger.waitingFor
  const retries = activation?.retries === undefined
    ? []
    : [activation.retries.dialogue, activation.retries.compaction].filter((item): item is import('../../../protocol').RetryState => item !== undefined)
  return {
    id: stored.id,
    parentSessionId,
    name: stored.name,
    type: stored.type,
    description: stored.description,
    status: statusOf(stored, activation),
    depth: stored.depth,
    fork: stored.fork,
    background: stored.background,
    activations: stored.activations,
    createdAt: stored.createdAt,
    ...(stored.startedAt !== undefined && { startedAt: stored.startedAt }),
    ...(stored.endedAt !== undefined && { endedAt: stored.endedAt }),
    ...(stored.lastActivityAt !== undefined && { lastActivityAt: stored.lastActivityAt }),
    ...(stored.stopReason !== undefined && { stopReason: stored.stopReason }),
    ...(waitingFor !== undefined && { waitingFor }),
    ...(activation !== undefined && { activity: activation.ledger.activity }),
    ...(activation !== undefined
      ? { changeTurnId: activation.changeTurn.turnId }
      : stored.lastSeq > 0 ? { changeTurnId: changeTurnId(stored.id, stored.lastSeq) } : {}),
    ...(retries.length > 0 && { retries }),
    ...(stored.guardrailReason !== undefined && { guardrailReason: stored.guardrailReason }),
    ...(stored.lastError !== undefined && { lastError: stored.lastError }),
    ...(stored.usage !== undefined && { usage: stored.usage }),
    ...(stored.color !== undefined && { color: stored.color }),
    ...(stored.skill !== undefined && { skill: stored.skill }),
    parentCallId: stored.parentCallId
  }
}
