/**
 * 结算与消息队列（docs/计划/子会话座实现.md §3.6）：每个父会话一条有序队列，结算通知、子会话发来的
 * 消息、停滞提醒共用，先发生先送达——子会话的消息因此先于它自己的结算通知。
 *
 * 投递路由（zcode a4b4445141eb core/runtime/methods/runtime-command-queue.ts:353-440 与
 * runtime-command-active-loop.ts:22-91 的两条路）：
 * - 父会话在回合中：合批经 steer 在下一步模型请求前与当前工具结果合流，来源随消息落盘（历史不丢用量）；
 * - 父会话空闲：合批交给 RunCoordinator.deliver 起一个合成回合（只起一次，不分条）；
 * - 已归档：挂起，恢复或下次回合再送；已删除或退出中：丢弃。
 * 另有一条不经模型回合的路：挂起的与「只在此路送达」的条目，由父会话下一次运行在首次模型请求前
 * 直接写进转录（service.takeHostPrefix）。重启对账的失联说明与失败交还的通知只走这一条——
 * 它们不自行起回合，也不会因为合成回合失败而被反复重起。
 */
import type { SubagentTurnOrigin, SubagentUsageSummary } from '../../../protocol'
import { addSubagentUsageSummary } from '../message-projection'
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
  /** 有一批正在经 steer 投递：其后入队的等它落地再路由，保证先后有序 */
  private steering = false

  constructor(
    private readonly parentSessionId: string,
    private readonly ports: SubagentServicePorts
  ) {}

  /** 待送达的条数（含挂起与只走前缀的） */
  get pending(): number {
    return this.items.length
  }

  /** 入队并立刻尝试路由；返回这条消息此刻的去向 */
  enqueue(item: Omit<QueueItem, 'seq' | 'prefixOnly' | 'valid'> & { prefixOnly?: boolean; valid?: () => boolean }): QueueOutcome {
    this.items.push({ prefixOnly: false, valid: undefined, ...item, seq: ++this.seq })
    for (const wake of this.waiters) wake()
    this.waiters.clear()
    return this.route()
  }

  /** 失败交还：留在队列里，等下一回合首次模型请求前再送 */
  requeue(item: Omit<QueueItem, 'seq' | 'prefixOnly' | 'valid'>): void {
    this.items.push({ ...item, prefixOnly: true, valid: undefined, seq: ++this.seq })
  }

  /** 父回合结束、父会话恢复时调用：有可路由的条目就再投一次（空闲即起合成回合） */
  flush(): void {
    if (this.items.some((item) => !item.prefixOnly)) this.route()
  }

  /**
   * 下一次运行在首次模型请求前代送：全部待送达条目按序交出（已失效的丢弃）。
   * 紧接着的这次模型请求本来就要发生，所以不必再分「能否路由」——这就是最早的送达时机
   */
  takePrefix(): QueueItem[] {
    const taken = this.items.filter((item) => item.valid?.() !== false)
    this.items = []
    return taken
  }

  /** 父会话被彻底删除：没有接收方 */
  dropAll(): void {
    this.items = []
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

  private route(): QueueOutcome {
    // 有一批在 steer 途中：它落地后会再路由，这里不抢（两批并发进 pi 的队列保不了先后）
    if (this.steering) return 'held'
    const routable = this.items.filter((item) => !item.prefixOnly)
    if (routable.length === 0) return this.items.length > 0 ? 'held' : 'dropped'
    const state = this.ports.parentState(this.parentSessionId)
    if (state === 'missing') {
      this.dropRouted(routable)
      return 'dropped'
    }
    if (state === 'archived') return 'held'
    // 出队时核对时效（停滞提醒）：已失效的不送
    const batch = routable.filter((item) => item.valid?.() !== false)
    this.dropRouted(routable)
    if (batch.length === 0) return 'held'
    if (this.ports.parentBusy(this.parentSessionId)) {
      this.steering = true
      void this.steer(batch).catch((error: unknown) => {
        process.stderr.write(`[host] 子会话消息合流失败（${this.parentSessionId}）: ${error instanceof Error ? error.message : String(error)}\n`)
        this.putBack(batch)
      }).finally(() => {
        this.steering = false
        this.flush()
      })
      return 'steered'
    }
    const text = batch.map((item) => item.text).join('\n\n')
    const delivery = this.ports.deliver(this.parentSessionId, text, originOf(batch), usageOf(batch))
    if (delivery !== 'started' && delivery !== 'dropped') this.putBack(batch)
    return delivery
  }

  private async steer(batch: QueueItem[]): Promise<void> {
    const usage = usageOf(batch)
    const accepted = await this.ports.steerParent(this.parentSessionId, batch.map((item) => item.text).join('\n\n'), {
      names: originOf(batch).names,
      ...(usage !== undefined && { usage })
    })
    // 进不去运行循环（回合收尾中、手动压缩）：放回队首等回合结束再路由
    if (!accepted) {
      this.putBack(batch)
      return
    }
    if (usage !== undefined) this.ports.noteUsage(this.parentSessionId, usage, 'host')
  }

  private dropRouted(items: QueueItem[]): void {
    const dropped = new Set(items)
    this.items = this.items.filter((item) => !dropped.has(item))
  }

  private putBack(batch: QueueItem[]): void {
    // 它们的序号最小：放回队首，后到的不插队
    this.items = [...batch, ...this.items]
  }
}

function originOf(batch: QueueItem[]): SubagentTurnOrigin {
  return { kind: 'subagent', names: [...new Set(batch.flatMap((item) => item.names))] }
}

function usageOf(batch: QueueItem[]): SubagentUsageSummary | undefined {
  return batch.reduce<SubagentUsageSummary | undefined>((usage, item) => addSubagentUsageSummary(usage, item.usage), undefined)
}
