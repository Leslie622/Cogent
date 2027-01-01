/** SessionEventProjector拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type {
  AgentSessionEvent
} from '@earendil-works/pi-coding-agent'
import type {
  CompactionReason,
  MessageUsage,
  RetryState,
  SubagentOrigin,
  ToolCallRecord
} from '../../../protocol'
import { HTML_RENDER_TOOL_NAME, htmlRenderOf, type HtmlRenderReference } from '../../../protocol'
import type { OutputOutcome } from '../../../shared/outputs'
import type { KernelNotifier } from '../../kernel/contract'
import { guardAttachmentPayload } from '../attachments/request-limits'
import type { HtmlRenderService } from '../html-render/service'
import { SessionInspector } from '../inspector'
import { McpRuntimeManager } from '../mcp/runtime'
import { accumulateUsage, addSubagentUsageSummary, extractMcpResult, extractResultDiff, extractSubagentDetails, projectUsage, summarizeToolResult, sumOptional, tailToolResult, withSubagentUsage } from '../message-projection'
import { extractWebResult } from '../web/redact'
import { OutputsService } from '../outputs/service'
import { SessionRetryController, type CompactionRetryCallbackEvent } from '../resilience/retry-state'
import { CompactionCircuitBreaker, extractToolObservation, LoopSoftReminderGuard, type ToolTurnCallObservation } from './guardrails'
import { SUBAGENT_TOOL } from '../subagents/types'
import { toolKindOf, toolMeta } from '../tool-meta'
import { displaySegments } from './segments'
import { Session, StreamingState } from './state'
import { omitWorkspaceObservation, type WorkspaceObservation } from '../workspace-context/status'
interface SessionEventProjectorContext {
  readonly ensureInspector: (session: Session) => SessionInspector
  readonly sessions: Map<string, Session>
  readonly streaming: Map<string, StreamingState>
  readonly notify: KernelNotifier
  readonly mcpRuntime: McpRuntimeManager
  readonly projectIdOf: (session: Session) => string | undefined
  readonly outputs: OutputsService
  /** 对话内 HTML 可视化 owner：引用的转录提交确认与一轮结束时的收口 */
  readonly htmlRenders?: HtmlRenderService
  readonly compacting: Map<string, { operationId: string; stopRequested: boolean }>
  readonly finishRun: (session: Session, streaming: StreamingState, outcome: OutputOutcome, complete: () => void) => Promise<void>
  readonly lengthContinuable: (agent: Agent, sessionId: string) => boolean
  readonly ensureSystemPrompt: (session: Session) => string
  /** 首字耗时旁路（请求打开时刻 = assistant 时间戳；首个文本/思考增量到达时记录一次） */
  readonly recordFirstToken?: (sessionId: string, requestStartedAt: number, arrivedAt: number) => void
}
export class SessionEventProjector {
  constructor(private readonly context: SessionEventProjectorContext) { }

  messageSources = new WeakMap<AgentMessage, string>()

  /** html_render 已完成、还在等转录提交的完成投影；随工具记录一起存活，运行结束即散。 */
  private readonly heldHtmlRenders = new WeakMap<ToolCallRecord, { summary: string; htmlRender: HtmlRenderReference }>()

  /** M0a：每个会话共用的重试控制器（对话/压缩同操作身份、终态优先级、toolcall 部分输出与 message_end 提前收口）。 */
  private readonly retryControllers = new Map<string, SessionRetryController>()
  /** M1a：本轮工具调用完整观察（tool_execution_start 记参数、end 补完整结果，turn_end 交给 loopGuard）。 */
  private readonly turnToolObservations = new Map<string, Map<string, {
    name: string
    arguments: unknown
    isError?: boolean
    resultText?: string
    uncertain?: boolean
    userRejectedOrAborted?: boolean
  }>>()

  private controllerOf(session: Session): SessionRetryController {
    const sessionId = session.summary.id
    let controller = this.retryControllers.get(sessionId)
    if (controller === undefined) {
      controller = new SessionRetryController({
        sessionId,
        dialogueScope: 'dialogue',
        emit: (state) => this.context.notify('session.retry.changed', state),
        recordTelemetry: (snapshot) => {
          const live = this.context.sessions.get(sessionId)
          live?.inspector?.retryTelemetry(snapshot)
        }
      })
      this.retryControllers.set(sessionId, controller)
    }
    return controller
  }

  /** 当前会话尚未结束的重试快照（供 session.messages 水合）。 */
  activeRetries(sessionId: string): RetryState[] {
    return this.retryControllers.get(sessionId)?.activeRetries() ?? []
  }

  /** 当前会话是否存在活跃压缩操作（手动或自动；供 session.messages 重载恢复压缩条与停止钮）。 */
  hasActiveCompaction(sessionId: string): boolean {
    return this.context.compacting.has(sessionId) || this.retryControllers.get(sessionId)?.hasActiveCompaction() === true
  }

  /** 用户主动停止时优先收口活跃重试为 stopped，防 pi 随后误发 success: true。 */
  markRetryStopped(sessionId: string): void {
    this.retryControllers.get(sessionId)?.markStopped()
  }

  /** 删除会话时释放重试控制器与观测态。 */
  forgetSession(sessionId: string): void {
    this.retryControllers.delete(sessionId)
    this.turnToolObservations.delete(sessionId)
  }

  /** 自定义 beforeCompact 的 RetryCallbacks 与回落默认压缩观测入口（不改变 pi 请求次数与策略）。 */
  handleCompactionRetry(session: Session, event: CompactionRetryCallbackEvent): void {
    const sessionId = session.summary.id
    if (this.context.sessions.get(sessionId) !== session) return
    const manual = this.context.compacting.get(sessionId)
    this.controllerOf(session).onCompactionRetry(event, manual, manual?.stopRequested === true)
  }

  /** 工具结果写入转录（kernel-bridge 的 onMessageCommitted）：html_render 的引用自此才发布。 */
  committed(sessionId: string, message: AgentMessage): void {
    if (message.role !== 'toolResult') return
    const record = this.context.streaming.get(sessionId)?.tools.find((tool) => tool.callId === message.toolCallId)
    if (record === undefined) return
    const held = this.heldHtmlRenders.get(record)
    if (held === undefined) return
    this.heldHtmlRenders.delete(record)
    // 条目里的引用必须与 Host 发布的一致；不一致的按未发布收口，不投影候选页面
    if (this.context.htmlRenders?.committed(sessionId, message.toolCallId, htmlRenderOf(message.toolName, message.details)) !== true) {
      this.failHtmlRender(sessionId, record, '可视化未发布：转录里的结果与发布内容不一致')
      return
    }
    record.htmlRender = held.htmlRender
    this.context.notify('tool.completed', { sessionId, callId: message.toolCallId, isError: false, summary: held.summary, htmlRender: held.htmlRender })
  }

  /** 一轮终态：还在等提交的引用没有被持久化，按未发布收口，记录随这一轮封存。 */
  private flushHtmlRenders(sessionId: string): void {
    // 先让 owner 撤销还在等提交的引用（快照随之回收），再收口这一轮的记录；已提交的在 committed 里删掉了
    this.context.htmlRenders?.finishRun(sessionId)
    for (const record of this.context.streaming.get(sessionId)?.tools ?? []) {
      const held = this.heldHtmlRenders.get(record)
      if (held === undefined) continue
      this.heldHtmlRenders.delete(record)
      this.failHtmlRender(sessionId, record, '可视化未发布：转录没有保存这次结果')
    }
  }

  private failHtmlRender(sessionId: string, record: ToolCallRecord, summary: string): void {
    record.status = 'error'
    record.resultSummary = summary
    this.context.notify('tool.completed', { sessionId, callId: record.callId, isError: true, summary })
  }


  /**
   * 子会话的观测归属（子会话座）：子会话的模型请求与轮次记进**父会话**的同一条时间线，
   * 来源经 overview 键值位标注（不改条目 schema、不另开 kind）。链式包裹的纪律同上——
   * 直接赋值会拆掉 pi 自己的钩子接线。
   */
  attachSubagentInspector(agent: Agent, session: Session, origin: SubagentOrigin): void {
    const inspector = (): SessionInspector => this.context.ensureInspector(session)
    agent.onPayload = guardAttachmentPayload(agent.onPayload, (payload, model) => {
      inspector().subagentApiRequest(origin, payload, model)
    })
    const prevResponse = agent.onResponse
    agent.onResponse = (response, model) => {
      inspector().subagentApiResponse(origin, response)
      return prevResponse?.(response, model)
    }
    const prevStream = agent.onProviderStreamEvent
    agent.onProviderStreamEvent = (data, model) => {
      inspector().subagentStreamChunk(origin, data)
      return prevStream?.(data, model)
    }
  }

  /** 子会话一轮的终态（child-bridge 的 turn_end 调）：记本轮的模型与用量，冲刷它的分片档 */
  noteSubagentTurn(session: Session, origin: SubagentOrigin, message: AssistantMessage): void {
    this.context.ensureInspector(session).subagentTurn(origin, message)
  }

  /**
   * 观测三钩挂载（factory 的 observe 回调）：**链式包裹**而非直赋 —— sdk.ts
   * 构造 Agent 时已占用三钩做扩展事件桥（before_provider_request 等），
   * 直赋会拆掉 pi 的接线。请求原钩子变换后检查额度，再记录实际载荷；透传返回值（onPayload
   * 契约 = 返回 undefined 保留原载荷 / 变换后载荷）。
   */
  attachInspector(agent: Agent, session: Session): void {
    const inspector = (): SessionInspector => this.context.ensureInspector(session)
    const previousPayload = agent.onPayload
    // 将 WorkspaceObservation 绑定到当次 onPayload 同步入口：即使前驱异步挂起期间发生 restrict/revoke 或回合结束，
    // 诊断脱敏仍沿用该次请求对应的观察哈希集，不因撤绑清空而漏脱敏。
    const inFlightObservations = new WeakMap<object, WorkspaceObservation | undefined>()
    let lastCapturedObservation: WorkspaceObservation | undefined
    const capturingPrevious: NonNullable<Agent['onPayload']> = (payload, model) => {
      const captured = this.context.streaming.get(session.summary.id)?.workspaceObservation
      lastCapturedObservation = captured
      if (typeof payload === 'object' && payload !== null) inFlightObservations.set(payload, captured)
      return previousPayload?.(payload, model)
    }
    agent.onPayload = guardAttachmentPayload(capturingPrevious, (payload, model) => {
      const bound = (typeof payload === 'object' && payload !== null ? inFlightObservations.get(payload) : undefined)
        ?? lastCapturedObservation
        ?? this.context.streaming.get(session.summary.id)?.workspaceObservation
      lastCapturedObservation = undefined
      inspector().apiRequest(bound === undefined ? payload : omitWorkspaceObservation(payload, bound), model)
    })
    const prevResponse = agent.onResponse
    agent.onResponse = (response, model) => {
      inspector().apiResponse(response)
      return prevResponse?.(response, model)
    }
    const prevStream = agent.onProviderStreamEvent
    agent.onProviderStreamEvent = (data, model) => {
      inspector().apiStreamChunk(data)
      return prevStream?.(data, model)
    }
  }


  /**
   * pi 事件 → 协议事件的单向转译（onEvent 闭包按会话直连，无实例查表）。
   * 事件面 = AgentSessionEvent：核心 AgentEvent（message_update、turn_*、
   * tool_execution_* 等）同源直转；会话层事件里 agent_settled（终态）与
   * compaction_start/end（压缩）有协议对应，其余（queue_update、auto_retry_*、
   * session_info_changed 等）暂无协议消费面，落 default（需要时再扩展协议）。
   */
  translateEvent(session: Session, event: AgentSessionEvent): void {
    const sessionId = session.summary.id
    if (this.context.sessions.get(sessionId) !== session) return

    switch (event.type) {
      case 'message_end': {
        const streaming = this.context.streaming.get(sessionId)
        if (streaming !== undefined && event.message.role === 'user') streaming.inputDelivered = true
        if (streaming !== undefined && event.message.role === 'assistant') {
          this.retryControllers.get(sessionId)?.onMessageEnd(event.message, streaming.runId, streaming.stopRequested)
        }
        return
      }
      case 'message_update': {
        // 正文/思考两路增量各自转发（kind 分流）；toolcall_start/delta 也计入部分输出统计（先于早退）
        const delta = event.assistantMessageEvent
        const streaming = this.context.streaming.get(sessionId)
        if (!streaming) return
        this.controllerOf(session).onMessageUpdate(delta, streaming.runId)
        if (delta.type !== 'text_delta' && delta.type !== 'thinking_delta') return
        const kind = delta.type === 'thinking_delta' ? ('thinking' as const) : ('text' as const)
        // 首字：每个 assistant 请求只记一次（工具循环多轮各自有新的请求时间戳）
        if (streaming.firstTokenRequest !== delta.partial.timestamp) {
          streaming.firstTokenRequest = delta.partial.timestamp
          this.context.recordFirstToken?.(sessionId, delta.partial.timestamp, Date.now())
        }
        if (kind === 'thinking') streaming.thinking += delta.delta
        else streaming.text += delta.delta
        this.context.notify('message.delta', {
          sessionId,
          messageId: streaming.messageId,
          kind,
          delta: delta.delta
        })
        return
      }
      case 'turn_start': {
        session.inspector?.turnStarted()
        this.turnToolObservations.delete(sessionId)
        const streaming = this.context.streaming.get(sessionId)
        streaming?.executionFileReferences?.clear()
        this.controllerOf(session).onTurnStart(streaming?.runId)
        // turn_start = 上一步的 steering 已被消费：本轮以宿主消息开头，记一笔供封段时隔断
        if (streaming?.hostInputs !== undefined && streaming.hostInputs.seen < streaming.hostInputs.delivered) {
          streaming.hostInputs.seen = streaming.hostInputs.delivered
          streaming.hostInputs.steered = true
        }
        return
      }
      case 'turn_end': {
        // 记录停止原因与用量：length = 输出被 token 上限截断；usage/durationMs/
        // model 同样只在 turn_end 的 message 上到达 —— 终态（agent_settled）只剩
        // 聚合态转录，此处不摘即永久丢失（协议事件不回头）
        if (event.message.role === 'assistant') {
          const streaming = this.context.streaming.get(sessionId)
          if (streaming) {
            streaming.stopReason = event.message.stopReason
            streaming.usage = accumulateUsage(streaming.usage, projectUsage(event.message.usage))
            streaming.durationMs = sumOptional(streaming.durationMs, event.message.durationMs)
            streaming.model = event.message.model
            // 段封存：本轮 text/thinking + 本轮工具调用 → 一段
            // ChatMessage（段内 usage 是本轮自己的，非全 run 累计 —— 分段后
            // 每段的统计行各自成立）。三缓冲全空的轮不落段（pi 每轮至少有
            // text 或 toolCall 之一，此分支实际只挡极端 provider 怪癖）。
            // 段时间戳取 event.message.timestamp：pi 的
            // assistant timestamp = 请求打开时刻，与历史回查路径（树里的同一
            // 消息）完全一致 —— 气泡 HH:MM / 时长起点重启前后不漂移（不取
            // 轮结束墙钟：那样流式期与重载后能差出整个回合时长）
            // 子会话用量单列：前台报告随它所在的这一轮；宿主消息带来的挂在读到那条消息的那一段——
            // 已合流、下一步才送达的（seen < delivered）本轮还没看到，留到下一段（与历史投影同则）
            const hostPending = streaming.hostInputs !== undefined && streaming.hostInputs.seen < streaming.hostInputs.delivered
            if (streaming.text !== '' || streaming.thinking !== '' || streaming.tools.length > 0) {
              const index = streaming.segments.length
              if (streaming.hostInputs?.steered === true) streaming.hostInputs.barriers.add(index)
              streaming.segments.push({
                // id 带 run 级前缀：段序号只在 run 内唯一，同会话多 run 会撞
                // （宿主把段直接铺进消息列表作 React key）
                id: `${streaming.messageId}-${index}`,
                role: 'assistant',
                turnId: streaming.turnId,
                fileContext: streaming.fileContext,
                content: streaming.text,
                sources: this.messageSources.has(event.message) ? [{ id: this.messageSources.get(event.message)!, start: 0, end: streaming.text.length }] : undefined,
                thinking: streaming.thinking || undefined,
                toolCalls: streaming.tools.length > 0 ? streaming.tools.map((t) => ({ ...t })) : undefined,
                // 本轮归集到的子会话用量单列挂上（前台：subagent 工具调用的报告；后台：结算通知带来的）
                usage: withSubagentUsage(projectUsage(event.message.usage), addSubagentUsageSummary(streaming.turnToolUsage, hostPending ? undefined : streaming.turnHostUsage)),
                durationMs: event.message.durationMs,
                model: event.message.model,
                timestamp: event.message.timestamp,
                // 合成回合的来源只标在首段（ChatMessage.origin；历史投影读回同一个值）
                ...(index === 0 && streaming.origin !== undefined && { origin: streaming.origin })
              })
            }
            streaming.turnToolUsage = undefined
            if (!hostPending) streaming.turnHostUsage = undefined
            if (streaming.hostInputs !== undefined) streaming.hostInputs.steered = false
            streaming.text = ''
            streaming.thinking = ''
            streaming.tools = []
            // 轮终实报落地：工具循环每轮 turn_end 发一份本轮
            // usage —— 上下文指示器 run 内实时跟随（此前只随 run.completed
            // 落账，多轮工具的 run 全程冻结在 run 前的值，中途触发的压缩
            // 看起来"远未到线"）。终态后 segments 内 usage 为准
            this.context.notify('context.updated', { sessionId, usage: projectUsage(event.message.usage) })
          }
          // 观测快照取 turn_end 终态消息（usage/stopReason/diagnostics 齐全）
          session.inspector?.turnCompleted(event.message)
          // M1a：将本轮完整工具调用与结果交给循环软提醒（只入队隐藏提示，不触发硬熔断）
          const observations = this.turnToolObservations.get(sessionId)
          this.turnToolObservations.delete(sessionId)
          if (streaming !== undefined && observations !== undefined && event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted') {
            const calls: ToolTurnCallObservation[] = []
            for (const block of event.message.content) {
              if (block.type !== 'toolCall') continue
              const obs = observations.get(block.id)
              if (obs === undefined || obs.isError === undefined || obs.resultText === undefined) continue
              calls.push({
                name: obs.name,
                arguments: obs.arguments,
                isError: obs.isError,
                resultText: obs.resultText,
                ...(obs.uncertain === true && { uncertain: true }),
                ...(obs.userRejectedOrAborted === true && { userRejectedOrAborted: true })
              })
            }
            if (calls.length > 0) {
              streaming.loopGuard ??= new LoopSoftReminderGuard()
              streaming.loopGuard.recordTurn({ calls })
              streaming.compactionGuard ??= new CompactionCircuitBreaker()
              streaming.compactionGuard.recordToolTurn()
            }
          }
          // 终态优先级：只在非 error/非 aborted 的真实完成轮才判 recovered（避免取消后误报已恢复）
          this.retryControllers.get(sessionId)?.onTurnEnd(event.message, streaming?.runId, streaming?.stopRequested === true)
        }
        return
      }
      case 'tool_execution_start': {
        // 观测条目带 callId 与参数摘要：轨迹图节点标题直接可读，并行同名工具能配对
        const meta = toolMeta(event.toolName)
        session.inspector?.toolStarted(event.toolName, event.args, {
          callId: event.toolCallId,
          summary: meta?.summarize(event.args)
        })
        const streaming = this.context.streaming.get(sessionId)
        if (!streaming) return
        // kind 取静态元数据表与 MCP 注解的同一求值（toolKindOf，与子会话的过程直播共用）；
        // 摘要取静态元数据表（与 buildTools 同源；不依赖会话工具实例 ——
        // 事件路径上两者必然一致，表查询天然覆盖历史工具名）
        const mcp = event.toolName.startsWith('mcp__') ? this.context.mcpRuntime.getToolMeta({ cwd: streaming.workspace.cwd, projectId: this.context.projectIdOf(session) }, event.toolName) : undefined
        if (meta === undefined) {
          // pi 只执行注册过的工具，未知名字 = 引擎注册表与循环不一致的 bug：
          // 事件流不炸、stderr 留诊断、呈现按只读兜底（fail-visible，不静默）
          process.stderr.write(`[host] 未注册的工具名出现在执行事件: ${event.toolName}\n`)
        }
        const record: ToolCallRecord = {
          callId: event.toolCallId,
          name: event.toolName,
          kind: toolKindOf(event.toolName, mcp),
          summary: meta !== undefined ? meta.summarize(event.args) : `${event.toolName}(?)`,
          status: 'ok',
          // 工具时长区间起点（UI 聚合「模型 Xs · 工具 Ys」分解用）
          startedAt: Date.now()
        }
        streaming.tools.push(record)
        if (streaming.executionFileReferences !== undefined) {
          for (const key of [...streaming.executionFileReferences.keys()]) {
            if (key === event.toolCallId || key.startsWith(event.toolCallId + '/')) {
              streaming.executionFileReferences.delete(key)
            }
          }
        }
        let obsMap = this.turnToolObservations.get(sessionId)
        if (obsMap === undefined) {
          obsMap = new Map()
          this.turnToolObservations.set(sessionId, obsMap)
        }
        obsMap.set(event.toolCallId, { name: event.toolName, arguments: event.args })
        this.context.notify('tool.started', {
          sessionId,
          callId: event.toolCallId,
          name: event.toolName,
          kind: record.kind,
          summary: record.summary
        })
        return
      }
      case 'tool_execution_update': {
        // 工具流式进度（当前消费者 = bash 的 OutputAccumulator 快照，100ms 节流
        // 已在工具内做了，这里只透传）。快照语义（整段替换非增量），UI 直接渲染；
        // 文本取尾部 2000 字符 —— 比 resultSummary 的 200 字符宽（bash 直播窗
        // 要看得见量），又比accumulator 全量快照窄（100ms 一帧不搬 50KB）
        const streaming = this.context.streaming.get(sessionId)
        if (!streaming) return
        const text = tailToolResult(event.partialResult)
        if (text === '') return
        this.context.notify('tool.progress', {
          sessionId,
          callId: event.toolCallId,
          text
        })
        return
      }
      case 'tool_execution_end': {
        session.inspector?.toolCompleted(
          event.toolName,
          event.result,
          event.isError,
          event.durationMs,
          { callId: event.toolCallId }
        )
        const streaming = this.context.streaming.get(sessionId)
        if (!streaming) {
          // 运行之外到达的 HTML 完成没有投影可等：引用没有机会进入转录，立即撤销
          if (event.toolName === HTML_RENDER_TOOL_NAME) this.context.htmlRenders?.finishRun(sessionId)
          return
        }
        if (!event.isError && (event.toolName === 'write' || event.toolName === 'edit') && streaming.turnId !== undefined) this.context.outputs.wrote(sessionId, streaming.turnId)
        const obs = this.turnToolObservations.get(sessionId)?.get(event.toolCallId)
        if (obs !== undefined) {
          Object.assign(obs, extractToolObservation(event.result, event.isError, streaming.stopRequested))
        }
        const summary = summarizeToolResult(event.result, event.toolName)
        const diff = extractResultDiff(event.result)
        const mcpResult = extractMcpResult(event.result, event.toolName)
        const webResult = event.toolName === 'web_fetch' || event.toolName === 'web_search' ? extractWebResult(event.result) : undefined
        // subagent 调用与技能 fork（skill 工具）绑定的子会话（工具结果 details.subagent）：对话里的行据此跟随子会话状态
        const subagent = event.toolName === SUBAGENT_TOOL || event.toolName === 'skill' ? extractSubagentDetails(event.result) : undefined
        const record = streaming.tools.findLast((t) => t.callId === event.toolCallId)
        const execRefs = streaming.executionFileReferences
        const fileRefs: NonNullable<ToolCallRecord['fileRefs']> = []
        if (execRefs !== undefined) {
          for (const [id, refs] of [...execRefs]) {
            if (id === event.toolCallId || id.startsWith(event.toolCallId + '/')) {
              fileRefs.push(...refs)
              execRefs.delete(id)
            }
          }
        }
        const bound = subagent === undefined ? undefined : { childSessionId: subagent.childSessionId, name: subagent.name, type: subagent.type }
        if (record !== undefined) {
          if (fileRefs.length > 0) record.fileRefs = fileRefs
          record.status = event.isError ? 'error' : 'ok'
          record.resultSummary = summary
          if (mcpResult !== undefined) record.mcpResult = mcpResult
          if (webResult !== undefined) record.webResult = webResult
          if (diff !== undefined) record.diff = diff
          if (bound !== undefined) record.subagent = bound
          // 区间终点（与 startedAt 同为引擎打点；历史回查路径另从 toolResult
          // 消息重建，两条来源同一形状）
          record.endedAt = Date.now()
        }
        // html_render 的引用要等工具结果真正写入转录（onMessageCommitted）才发布：这次完成先暂存，
        // 其他工具的时序不变
        const htmlRender = event.isError ? undefined : htmlRenderOf(event.toolName, (event.result as { details?: unknown }).details)
        if (htmlRender !== undefined && record !== undefined) {
          this.heldHtmlRenders.set(record, { summary, htmlRender })
          return
        }
        this.context.notify('tool.completed', {
          sessionId,
          callId: event.toolCallId,
          isError: event.isError,
          summary,
          ...(mcpResult !== undefined && { mcpResult }),
          ...(webResult !== undefined && { webResult }),
          ...(fileRefs.length > 0 && { fileRefs }),
          diff,
          ...(bound !== undefined && { subagent: bound })
        })
        return
      }
      case 'compaction_start': {
        // pi 压缩启动（manual = session.compact；threshold/overflow = pi 自动路，
        // 后者发生在 run 生命周期内，宿主据此可呈"压缩中"状态）
        const operation = this.context.compacting.get(sessionId)
        this.controllerOf(session).onCompactionStart(event.reason, operation, operation?.stopRequested === true)
        if (event.reason === 'manual' && operation?.stopRequested === true) session.pi?.abortCompaction()
        this.context.notify('compaction.started', { sessionId, reason: event.reason })
        return
      }
      case 'compaction_end': {
        const streaming = this.context.streaming.get(sessionId)
        const manualStop = this.context.compacting.get(sessionId)?.stopRequested === true
        const stopRequested = manualStop || streaming?.stopRequested === true
        const compactionGuard =
          streaming === undefined
            ? undefined
            : event.reason === 'manual'
              ? streaming.compactionGuard
              : (streaming.compactionGuard ??= new CompactionCircuitBreaker())
        const tripped = compactionGuard?.recordCompactionEnd({
          reason: event.reason,
          succeeded: event.result !== undefined && event.errorMessage === undefined && !event.aborted,
          aborted: event.aborted,
          errorMessage: event.errorMessage
        }, stopRequested)
        if (tripped !== undefined && event.reason !== 'manual') {
          void session.pi?.abort().catch(() => {})
        }
        this.retryControllers.get(sessionId)?.onCompactionEnd(event, manualStop)
        const guardrailError = event.reason !== 'manual' ? tripped?.message : undefined
        if (event.errorMessage !== undefined) {
          this.context.notify('compaction.completed', {
            sessionId,
            reason: event.reason,
            error: guardrailError ?? event.errorMessage
          })
          return
        }
        if (event.result === undefined) {
          // 类型面允许（pi 溢出恢复二次失败时 result 缺省 + errorMessage 已带，
          // 走不到这）；aborted 或 M1b 扩展取消到此 —— 优先使用 Host 记录的熔断文案
          this.context.notify('compaction.completed', {
            sessionId,
            reason: event.reason,
            error: guardrailError ?? (event.aborted ? '压缩已中止' : '压缩未产生结果')
          })
          return
        }
        const result = event.result
        // summarizedUntil = 保留区首条的时间戳（宿主据此把该时刻及之前的
        // 消息原位换折叠条）：从 pi 会话树按 firstKeptEntryId 反查
        const firstKept = session.pi?.sessionManager.getEntry(result.firstKeptEntryId)
        const summarizedUntil =
          firstKept !== undefined ? new Date(firstKept.timestamp).getTime() : undefined
        this.context.notify('compaction.completed', {
          sessionId,
          reason: event.reason,
          tokensBefore: result.tokensBefore,
          ...(result.estimatedTokensAfter !== undefined && { tokensAfter: result.estimatedTokensAfter }),
          summary: result.summary,
          ...(summarizedUntil !== undefined && { summarizedUntil }),
          // 摘要请求自身的账：不走 run 分段、不进回合统计 —— 宿主折叠
          // 条小字呈现；端点未报 usage 时缺省
          ...(result.usage !== undefined && { summaryUsage: projectUsage(result.usage) })
        })
        return
      }
      case 'auto_retry_start': {
        const streaming = this.context.streaming.get(sessionId)
        if (streaming === undefined) return
        this.controllerOf(session).onAutoRetryStart(streaming.runId, event, streaming.stopRequested)
        return
      }
      case 'auto_retry_end': {
        const streaming = this.context.streaming.get(sessionId)
        this.retryControllers.get(sessionId)?.onAutoRetryEnd(streaming?.runId, event, streaming?.stopRequested === true)
        return
      }
      case 'summarization_retry_scheduled': {
        const manual = this.context.compacting.get(sessionId)
        this.controllerOf(session).onSummarizationScheduled(event, manual, manual?.stopRequested === true)
        return
      }
      case 'summarization_retry_attempt_start': {
        const reason: CompactionReason = event.source === 'compaction' ? event.reason : 'manual'
        this.controllerOf(session).onSummarizationAttemptStart(reason, this.context.compacting.get(sessionId))
        return
      }
      case 'summarization_retry_finished': {
        // 终态留待 compaction_end 按整个压缩操作（含自定义回落默认后）的最终结果收口，避免双终态。
        return
      }
      case 'agent_settled': {
        // 终态（每轮 prompt 生命周期恰一次，晚于全部内聚恢复/重试 —— 见类头
        // "终态纪律"）。正/负路径都在此收口
        const streaming = this.context.streaming.get(sessionId)
        if (streaming === undefined) return
        session.summary.updatedAt = Date.now()

        // aborted 属于整个 run；收口钩子期间中止时，最后回答仍可成功且没有 errorMessage。
        // 停止事实取公开终态字段，不能从一条消息或界面的停止按钮反推。
        const pi = session.pi
        const errorMessage = pi?.agent.state.errorMessage
        const guardrail = streaming.compactionGuard?.tripped
        if (guardrail !== undefined || event.aborted || errorMessage) {
          const reason = guardrail !== undefined ? 'error' : event.aborted ? 'aborted' : 'error'
          const message = guardrail?.message ?? errorMessage ?? '已停止'
          const guardrailReason = guardrail?.reason
          this.retryControllers.get(sessionId)?.onSettled(streaming.runId, {
            aborted: guardrail === undefined && event.aborted,
            stopRequested: guardrail === undefined && streaming.stopRequested,
            errorMessage: reason === 'aborted' ? undefined : message
          })
          this.turnToolObservations.delete(sessionId)
          session.inspector?.runFailed(message)
          // aborted/error 也会经过 turn_end，已封存段包含被打断那轮的正文与 usage。
          // Host 给完整快照，宿主不可再补一份流式占位；相邻纯文本段按完成路径合并。
          if (streaming.usage) {
            streaming.usage = withSubagentUsage(streaming.usage, streaming.subagentUsage)
          }
          // 还在等转录提交的 HTML 引用没有被持久化：先按未发布收口，终态快照里带上最终记录
          this.flushHtmlRenders(sessionId)
          void this.context.finishRun(session, streaming, reason === 'aborted' ? 'aborted' : 'error', () => this.context.notify('run.failed', {
            runId: streaming.runId,
            turnId: streaming.turnId,
            sessionId,
            reason,
            message,
            ...(guardrailReason !== undefined && { guardrailReason }),
            messages: displaySegments(streaming)
          }))
          return
        }
        // length 截断可续写：抑制终态、streaming 保活 ——
        // settleRun 注入显式 continue 消息接着跑;预算尽或续写完成时由下一轮
        // agent_settled 正常收尾。抑制意味着本轮转录不重写盘:续写中途崩溃
        // 丢当前段（pi JSONL 已逐条落盘的除外），与"尽力落盘"语义一致可接受
        if (!streaming.stopRequested && session.pi !== undefined && this.context.lengthContinuable(session.pi.agent, sessionId)) return

        this.retryControllers.get(sessionId)?.onSettled(streaming.runId, {
          aborted: false,
          stopRequested: streaming.stopRequested
        })
        this.turnToolObservations.delete(sessionId)
        // 运行真正收口：还在等转录提交的 HTML 引用没有被持久化，先按未发布收口，下面的分段封存带上最终记录
        this.flushHtmlRenders(sessionId)
        if (streaming.usage) {
          // 聚合账挂上本回合归集的子会话用量（段上各自带自己那笔）
          streaming.usage = withSubagentUsage(streaming.usage, streaming.subagentUsage)
        }
        // 观测快照吃结构类型（顶层 text/thinking）—— 段化后顶层缓冲已清空，
        // 传各段聚合值（口径 = 拼接后总字符）
        session.inspector?.runCompleted({
          text: streaming.segments.map((s) => s.content).join(''),
          thinking: streaming.segments.map((s) => s.thinking ?? '').join(''),
          usage: streaming.usage,
          durationMs: streaming.durationMs,
          model: streaming.model,
          stopReason: streaming.stopReason
        })
        // 相邻纯文本段合并（续写的呈现形态）：length 段 + 续写段
        // → 单段。run 内相邻纯文本段只可能来自续写注入（无工具的轮会终结
        // run，带工具的 length 轮段里必带工具卡），合并无歧义；正文无缝拼接
        // （续写指令就是"从截断处接着写"），用量/耗时相加 = 计费真相
        const segments = displaySegments(streaming)
        const firstSegment = segments.at(0)
        if (streaming.origin !== undefined && firstSegment !== undefined) segments[0] = { ...firstSegment, origin: streaming.origin }
        const displayUsage = segments.reduce<MessageUsage | undefined>((usage, segment) =>
          segment.usage !== undefined ? accumulateUsage(usage, segment.usage) : usage, undefined)
        const displayDuration = segments.reduce<number | undefined>((duration, segment) => sumOptional(duration, segment.durationMs), undefined)
        void this.context.finishRun(session, streaming, 'completed', () => this.context.notify('run.completed', {
          runId: streaming.runId, turnId: streaming.turnId,
          sessionId,
          // 分段终态（优先消费）：text 段与工具段按发生序 —— 交错保真的代价是
          // 一 run 多条消息，宿主用它整体替换流式占位（含流式期插入的工具卡）
          messages: segments.length > 0 ? segments : undefined,
          // 聚合兼容形态（老宿主只读 message）：全段拼接。思考/正文任一非空
          // 都落消息（只有思考没有正文的极端截断也可见）；usage 三件套是
          // turn_end 的逐轮累计（计费口径，见 accumulateUsage）
          message:
            segments.some((s) => s.content || s.thinking)
              ? {
                id: streaming.messageId,
                role: 'assistant',
                content: segments.map((s) => s.content).filter((c) => c !== '').join('\n\n'),
                thinking: segments.some((s) => s.thinking)
                  ? segments.map((s) => s.thinking ?? '').join('\n\n')
                  : undefined,
                toolCalls: segments.some((s) => (s.toolCalls ?? []).length > 0)
                  ? segments.flatMap((s) => s.toolCalls ?? [])
                  : undefined,
                usage: displayUsage,
                durationMs: displayDuration,
                model: streaming.model,
                timestamp: Date.now(),
                ...(streaming.origin !== undefined && { origin: streaming.origin })
              }
              : undefined,
          stopReason: streaming.stopReason
        }))
        return
      }
      // agent_start、message_start/end、agent_end（pi 版带 willRetry，终态已归
      // agent_settled）、queue_update、auto_retry_*、session_info_changed 等：
      // 协议暂无对应事件，转译为空（需要时再扩展协议）
      default:
        return
    }
  }
}
