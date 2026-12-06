/** SessionTitleCoordinator拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type {
  ModelRuntime
} from '@earendil-works/pi-coding-agent'
import type { KernelNotifier } from '../../kernel/contract'
import { generateSessionTitle } from '../../kernel/session-title'
import { SessionInspector, type TitleTrace } from '../inspector'
import { Session, StreamingState } from './state'
interface SessionTitleCoordinatorContext {
  readonly ensureInspector: (session: Session) => SessionInspector
  readonly modelRuntime: ModelRuntime
  readonly sessions: Map<string, Session>
  readonly writeSession: (session: Session, deleted?: boolean) => void
  readonly notify: KernelNotifier
}
export class SessionTitleCoordinator {
  constructor(private readonly context: SessionTitleCoordinatorContext) { }

  titleTasks = new Map<string, {
    controller: AbortController; trace: TitleTrace; inspector: SessionInspector; owner: StreamingState; response?: AssistantMessage
  }>()


  /** 标题不占 streaming；任务对象独立存活到主回合之后，所有写回都核对同一 owner。 */
  startTitle(session: Session, streaming: StreamingState): void {
    const input = streaming.titleInput
    streaming.titleInput = undefined
    if (input === undefined || streaming.stopRequested || session.summary.titleManual === true) return
    const sessionId = session.summary.id
    const model = session.pi!.model as Model<Api> | undefined
    if (model === undefined) {
      process.stderr.write(`[host] 自动标题未启动（${sessionId}）：首条输入没有有效模型\n`)
      return
    }
    const inspector = this.context.ensureInspector(session)
    const trace = inspector.titleStarted({ provider: model.provider, id: model.id }, input.text,
      [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite].some((price) => price > 0))
    const task = { controller: new AbortController(), trace, inspector, owner: streaming, response: undefined as AssistantMessage | undefined }
    this.titleTasks.set(sessionId, task)
    // 从这里开始是模型 API/磁盘的辅助任务边界，失败只记录诊断，不翻译为主回合失败。
    void (async () => {
      const title = await generateSessionTitle(this.context.modelRuntime, structuredClone(model), input.text,
        task.controller.signal, (message) => { task.response = message })
      if (this.titleTasks.get(sessionId) !== task || this.context.sessions.get(sessionId) !== session || session.summary.titleManual === true) return
      const summary = { ...session.summary, title }
      this.context.writeSession({ ...session, summary })
      session.summary = summary
      this.context.notify('session.summaryChanged', { summary: { ...summary } })
      this.recordTitleUsage(session, task)
      inspector.titleFinished(trace, 'completed', title, task.response)
    })().catch((error: unknown) => {
      if (this.titleTasks.get(sessionId) !== task) return
      const reason = error instanceof Error ? error.message : String(error)
      this.recordTitleUsage(session, task)
      inspector.titleFinished(trace, 'failed', reason, task.response)
      process.stderr.write(`[host] 自动标题失败（${sessionId}）: ${reason}\n`)
    }).finally(() => { if (this.titleTasks.get(sessionId) === task) this.titleTasks.delete(sessionId) })
  }

  /**
   * 标题生成用量写进转录（不参与 LLM 上下文的 usage 条目）：设置页总账因此
   * 含辅助请求，聊天消息的 usage 与主回合总账不受影响（模块页验收不变）。
   */
  private recordTitleUsage(
    session: Session,
    task: { trace: TitleTrace; response?: AssistantMessage }
  ): void {
    const usage = task.response?.usage
    if (usage === undefined || session.pi === undefined) return
    try {
      session.pi.sessionManager.appendUsage('aux_title', task.trace.model.provider, task.trace.model.id, usage)
    } catch (error) {
      process.stderr.write(`[host] 标题用量写入转录失败（${session.summary.id}）：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }


  cancelTitle(sessionId: string, reason: string): void {
    const task = this.titleTasks.get(sessionId)
    if (task === undefined) return
    this.titleTasks.delete(sessionId)
    task.controller.abort(new Error(reason))
    const session = this.context.sessions.get(sessionId)
    if (session !== undefined) this.recordTitleUsage(session, { trace: task.trace, ...(task.response !== undefined ? { response: task.response } : {}) })
    task.inspector.titleFinished(task.trace, 'cancelled', reason, task.response)
  }
}
