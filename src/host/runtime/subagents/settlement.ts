/**
 * 结算与消息队列（docs/计划/子会话座实现.md §3.6）：每个父会话一条有序队列，结算通知、子会话发来的
 * 消息、停滞提醒共用，先发生先送达——子会话的消息因此先于它自己的结算通知。
 *
 * 投递路由（zcode a4b4445141eb core/runtime/methods/turn-loop.ts:81-98、turn-stop.ts:169-213、
 * runtime-command-queue.ts:353-440 与 runtime-command-active-loop.ts:22-91）：
 * - 父会话空闲：合批交给 RunCoordinator.deliver 起一个合成回合（只起一次，不分条）；
 * - 父会话在回合中：先留在队列里，绝不在纯文本回复途中用 steer 劫持用户回合；只在确定继续的
 *   工具批次边界（drainForActiveToolBatch）合批经 steer 注入下一次模型请求前，否则等父回合结束后起合成回合；
 * - 已归档：挂起，恢复或下次回合再送；已删除或退出中：丢弃。
 * 另有一条不经模型回合的路：挂起的与「只在此路送达」的条目，由父会话下一次运行在首次模型请求前
 * 直接写进转录（service.takeHostPrefix）。重启对账的失联说明与失败交还的通知只走这一条——
 * 它们不自行起回合，也不会因为合成回合失败而被反复重起。
 */
import type { SubagentStatus, SubagentTurnOrigin, SubagentUsageSummary } from '../../../protocol'
import { addSubagentUsageSummary } from '../message-projection'
import type { PersistedQueueItem } from './persistence'
import { oneLineSummary } from './result'
import type { Delivery, SubagentServicePorts } from './types'

/** 后台子会话多久没有进展第一次提醒；之后间隔翻倍，封顶 STALL_MAX_MS（zcode core/subagent/background-stall.ts 同值） */
export const STALL_FIRST_MS = 15 * 60_000
export const STALL_MAX_MS = 4 * 60 * 60_000

export type QueueKind = 'settlement' | 'message' | 'stall' | 'notice'

export interface QueueItem {
  seq: number
  kind: QueueKind
  /** 模型可见的完整正文：隐藏前缀、横幅与 system-reminder 都已套好 */
  text: string
  /** 触发这条消息的子会话名字（run.started.origin 用） */
  names: string[]
  usage: SubagentUsageSummary | undefined
  /** 结算时的状态快照与一行结果预览（合成回合通知头呈现用；消息/失联等非结算条目缺省） */
  status?: SubagentStatus
  summary?: string
  /** 只在下一回合首次模型请求前送达，不经合成回合（失联说明、失败交还的通知） */
  prefixOnly: boolean
  /** 出队时再核一次：null = 已失效，丢弃（停滞提醒：子会话已结束或已有新的进展） */
  valid: (() => boolean) | undefined
}

/** 一条消息入队时及其后的去向（send_message 的回执与 service 的判定共用） */
export type QueueOutcome = Delivery

export class SettlementQueue {
  private items: QueueItem[] = []
  private seq = 0
  private waiters = new Set<() => void>()
  /** 正在执行工具批次边界的 steer 排空（保证先后与并发串行） */
  private draining: Promise<void> | undefined
  /** M1b：父会话熔断后暂缓自动唤醒与批次注入，直到下一次用户主动输入时解除。 */
  private deferred = false

  constructor(
    private readonly parentSessionId: string,
    private readonly ports: SubagentServicePorts,
    private readonly onChange?: () => void
  ) {}

  /** 当前是否处于熔断暂缓自动唤醒态。 */
  get isDeferred(): boolean {
    return this.deferred
  }

  /** 当前是否有可立即起合成回合的待投递条目（用于与后台 Shell 错开，不合并两类来源）。 */
  get hasRoutable(): boolean {
    return !this.deferred && this.items.some((item) => !item.prefixOnly)
  }

  /** 从持久化索引静默恢复暂缓状态与队列（不触发回写）。 */
  hydrate(deferred: boolean, items: readonly PersistedQueueItem[]): void {
    this.deferred = deferred
    // 临时 stall 提醒的 valid 回调无法跨重启恢复，丢弃以免过期提醒复活
    this.items = items
      .filter((item) => item.kind !== 'stall')
      .map((item) => ({
        ...item,
        names: [...item.names],
        usage: item.usage,
        seq: ++this.seq,
        valid: undefined
      }))
  }

  /** 导出当前仍有效的队列项（按原始投递顺序，供持久化；跳过临时 stall 提醒）。 */
  snapshot(): PersistedQueueItem[] {
    return this.items
      .filter((item) => item.kind !== 'stall' && item.valid?.() !== false)
      .map((item) => ({
        kind: item.kind,
        text: item.text,
        names: [...item.names],
        ...(item.usage !== undefined && { usage: item.usage }),
        ...(item.status !== undefined && { status: item.status }),
        ...(item.summary !== undefined && { summary: item.summary }),
        prefixOnly: item.prefixOnly
      }))
  }

  /** 待送达的条数（含挂起与只走前缀的） */
  get pending(): number {
    return this.items.length
  }

  /** 入队并立刻尝试路由；返回这条消息此刻的去向 */
  enqueue(item: Omit<QueueItem, 'seq' | 'prefixOnly' | 'valid'> & { prefixOnly?: boolean; valid?: () => boolean }): QueueOutcome {
    this.items.push({ prefixOnly: false, valid: undefined, ...item, seq: ++this.seq })
    this.onChange?.()
    for (const wake of this.waiters) wake()
    this.waiters.clear()
    return this.route()
  }

  /** 失败交还：留在队列头部（现有 prefixOnly 之后、后到的普通通知之前），保留原始投递顺序。 */
  requeue(item: Omit<QueueItem, 'seq' | 'prefixOnly' | 'valid'>): void {
    const entry: QueueItem = { ...item, prefixOnly: true, valid: undefined, seq: ++this.seq }
    const insertAt = this.items.findIndex((existing) => !existing.prefixOnly)
    if (insertAt === -1) this.items.push(entry)
    else this.items.splice(insertAt, 0, entry)
    this.onChange?.()
  }

  /** 暂缓或恢复自动唤醒路由；暂缓期间入队的通知完整保留，等用户下次主动输入经 takePrefix 一并送达。 */
  setDeferred(deferred: boolean): void {
    if (this.deferred === deferred) return
    this.deferred = deferred
    this.onChange?.()
  }

  /** 父回合结束、父会话恢复时调用：有可路由的条目就再投一次（空闲即起合成回合） */
  flush(): void {
    if (this.deferred) return
    if (this.items.some((item) => !item.prefixOnly)) this.route()
  }

  /**
   * 下一次运行在首次模型请求前代送：全部待送达条目按序交出（已失效的丢弃）。
   * 紧接着的这次模型请求本来就要发生，所以不必再分「能否路由」——这就是最早的送达时机
   */
  takePrefix(): QueueItem[] {
    if (this.items.length === 0) return []
    const taken = this.items.filter((item) => item.valid?.() !== false)
    this.items = []
    this.onChange?.()
    return taken
  }

  /** 父会话被彻底删除：没有接收方 */
  dropAll(): void {
    if (this.items.length === 0) return
    this.items = []
    this.onChange?.()
  }

  /** 父会话回退：丢弃被移除子会话仍挂着的结算/消息/提醒（按来源名字精确匹配，不碰保留子会话） */
  dropFor(names: ReadonlySet<string>): void {
    if (names.size === 0) return
    const next = this.items.filter((item) => !item.names.some((name) => names.has(name)))
    if (next.length === this.items.length) return
    this.items = next
    this.onChange?.()
  }

  /** 等新的输入入队；有入队返回 true，等到超时仍没有返回 false。等待不消费输入 */
  waitForInput(timeoutMs: number, signal: AbortSignal | undefined): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const finish = (arrived: boolean): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.waiters.delete(wake)
        resolve(arrived)
      }
      const wake = (): void => finish(true)
      const onAbort = (): void => finish(false)
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.waiters.add(wake)
      signal?.addEventListener('abort', onAbort)
      if (signal?.aborted) onAbort()
    })
  }

  /**
   * 父回合完成一批工具调用且即将进入下一次模型请求（zcode tool_batch 对齐）：
   * 仅在回合确定继续的边界把等待中的可投递条目合批经 steer 注入下一次请求前；
   * 纯文本回复收尾不调此方法，避免把后台通知强行并入无关的用户回合。
   */
  async drainForActiveToolBatch(): Promise<void> {
    if (this.deferred) return
    if (this.draining !== undefined) {
      await this.draining
      return
    }
    const run = async (): Promise<void> => {
      while (this.items.some((item) => !item.prefixOnly)) {
        const routable = this.items.filter((item) => !item.prefixOnly)
        const state = this.ports.parentState(this.parentSessionId)
        if (state === 'missing') {
          this.dropRouted(routable)
          break
        }
        if (state === 'archived' || !this.ports.parentBusy(this.parentSessionId)) break
        const batch = routable.filter((item) => item.valid?.() !== false)
        this.dropRouted(routable)
        if (batch.length === 0) break
        const accepted = await this.steer(batch)
        if (!accepted) break
      }
    }
    this.draining = run().finally(() => {
      this.draining = undefined
    })
    await this.draining
  }

  private route(): QueueOutcome {
    if (this.deferred) return 'held'
    const routable = this.items.filter((item) => !item.prefixOnly)
    if (routable.length === 0) return this.items.length > 0 ? 'held' : 'dropped'
    const state = this.ports.parentState(this.parentSessionId)
    if (state === 'missing') {
      this.dropRouted(routable)
      return 'dropped'
    }
    if (state === 'archived') return 'held'
    // 父会话在回合中：不清走条目、也不抢在文本回复途中 steer；留在队列等工具批次边界或回合结束再路由
    if (this.ports.parentBusy(this.parentSessionId)) {
      this.dropStaleRoutable()
      return this.items.some((item) => !item.prefixOnly) ? 'busy' : 'held'
    }
    // 出队时核对时效（停滞提醒）：已失效的不送
    const batch = routable.filter((item) => item.valid?.() !== false)
    this.dropRouted(routable)
    if (batch.length === 0) return 'held'
    const text = batch.map((item) => item.text).join('\n\n')
    const delivery = this.ports.deliver(this.parentSessionId, text, originOf(batch), usageOf(batch))
    if (delivery !== 'started' && delivery !== 'dropped') this.putBack(batch)
    return delivery
  }

  private async steer(batch: QueueItem[]): Promise<boolean> {
    const origin = originOf(batch)
    const usage = usageOf(batch)
    try {
      const accepted = await this.ports.steerParent(this.parentSessionId, batch.map((item) => item.text).join('\n\n'), {
        names: origin.names,
        ...(origin.status !== undefined && { status: origin.status }),
        ...(origin.summary !== undefined && { summary: origin.summary }),
        ...(usage !== undefined && { usage })
      })
      // 进不去运行循环（回合已中止/收尾中、手动压缩）：放回队首等回合结束再路由
      if (!accepted) {
        this.putBack(batch)
        return false
      }
      if (usage !== undefined) this.ports.noteUsage(this.parentSessionId, usage, 'host')
      return true
    } catch (error: unknown) {
      process.stderr.write(`[host] 子会话消息合流失败（${this.parentSessionId}）: ${error instanceof Error ? error.message : String(error)}\n`)
      this.putBack(batch)
      return false
    }
  }

  private dropStaleRoutable(): void {
    const next = this.items.filter((item) => item.prefixOnly || item.valid?.() !== false)
    if (next.length === this.items.length) return
    this.items = next
    this.onChange?.()
  }

  private dropRouted(items: QueueItem[]): void {
    const dropped = new Set(items)
    const next = this.items.filter((item) => !dropped.has(item))
    if (next.length === this.items.length) return
    this.items = next
    this.onChange?.()
  }

  private putBack(batch: QueueItem[]): void {
    if (batch.length === 0) return
    // 它们的序号最小：放回队首，后到的不插队
    this.items = [...batch, ...this.items]
    this.onChange?.()
  }
}

function originOf(batch: QueueItem[]): SubagentTurnOrigin {
  const names = [...new Set(batch.flatMap((item) => item.names))]
  const statuses = [...new Set(batch.map((item) => item.status).filter((status): status is SubagentStatus => status !== undefined))]
  const status = statuses.length === 1 ? statuses[0] : statuses.includes('failed') ? 'failed' : undefined
  const summaries = batch.map((item) => item.summary).filter((item): item is string => item !== undefined && item !== '')
  const summary = summaries.length === 0 ? undefined : oneLineSummary(summaries.join('；'))
  return {
    kind: 'subagent',
    names,
    ...(status !== undefined && { status }),
    ...(summary !== undefined && { summary })
  }
}

function usageOf(batch: QueueItem[]): SubagentUsageSummary | undefined {
  return batch.reduce<SubagentUsageSummary | undefined>((usage, item) => addSubagentUsageSummary(usage, item.usage), undefined)
}
