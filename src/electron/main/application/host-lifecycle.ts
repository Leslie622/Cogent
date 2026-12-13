/** 实例拥有全部 Host 启动事务；撤销先于排空，迟到的重启不能再生成写者。 */
import type { HostManager } from '../host/manager'
import { runShutdownSteps } from '../../../node/shutdown'

type ManagedHost = Pick<HostManager, 'start' | 'stop' | 'getStatus' | 'replaceDevelopmentEntry'>

export class ApplicationHostLifecycle {
  private tail: Promise<void> = Promise.resolve()
  private starting: Promise<void> | undefined
  private restarting: Promise<void> | undefined
  private stopping: Promise<void> | undefined

  constructor(
    private readonly host: ManagedHost,
    private readonly lifetime: AbortController,
    private readonly afterStart: () => Promise<void>
  ) {}

  /** 同步撤销入口，必须在释放其他页面、协议或锁之前执行。 */
  revoke(): void { this.lifetime.abort() }

  private assertActive(): void {
    if (this.lifetime.signal.aborted) throw new Error('应用实例已停止')
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.reject(new Error('应用实例已停止'))
    const operation = this.tail.then(async () => {
      this.assertActive()
      await work()
      this.assertActive()
    })
    // 原调用者接收失败；排序尾部仍保留完成边界，取消不能阻断后续清理。
    this.tail = operation.catch(() => {})
    return operation
  }

  private async startHost(): Promise<void> {
    this.assertActive()
    await this.host.start()
    this.assertActive()
    await this.afterStart()
    this.assertActive()
  }

  start(): Promise<void> {
    if (this.starting) return this.starting
    const starting = this.enqueue(async () => {
      if (this.host.getStatus().state !== 'running') await this.startHost()
    })
    this.starting = starting
    void starting.finally(() => { if (this.starting === starting) this.starting = undefined }).catch(() => {})
    return starting
  }

  restart(): Promise<void> {
    if (this.restarting) return this.restarting
    const restarting = this.enqueue(async () => {
      await this.host.stop()
      this.assertActive()
      await this.startHost()
    })
    this.restarting = restarting
    void restarting.finally(() => { if (this.restarting === restarting) this.restarting = undefined }).catch(() => {})
    return restarting
  }

  replaceDevelopmentEntry(entry: string, worker: string): Promise<void> {
    return this.enqueue(async () => {
      await this.host.replaceDevelopmentEntry(entry, worker, this.lifetime.signal)
      this.assertActive()
      await this.afterStart()
    })
  }

  dispose(): Promise<void> {
    this.revoke()
    // 先停止当前进程，使正在等待握手的启动有机会结算；再等待已受理事务，最后复核退出。
    this.stopping ??= runShutdownSteps([
      { name: '当前 Host', close: () => this.host.stop() },
      { name: 'Host 生命周期事务', close: () => this.tail },
      { name: 'Host 最终退出确认', close: () => this.host.stop() }
    ]).catch(error => { this.stopping = undefined; throw error })
    return this.stopping
  }
}
