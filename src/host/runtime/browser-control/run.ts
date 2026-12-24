/** 每次输入独占许可与临时证据。取消立即中断在途操作，不进入等待人工交还状态。 */
import { randomUUID } from 'node:crypto'
import { isSecretRef } from '../../../shared/secrets'
import type { ActionLedger } from './ledger'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
  explainBrowserCommandError, isBrowserReadOnlyCommand, isBrowserTool,
  type BrowserCommand, type BrowserFeature, type BrowserInterruption, type BrowserOperation, type BrowserReply, type BrowserTool
} from '../../../protocol'

type Verdict = { block: boolean; reason?: string }
type Request = (runId: string, op: BrowserOperation, signal: AbortSignal, timeout: number) => Promise<BrowserReply>
type Ticket = {
  site?: string
  object?: string
  name: BrowserTool
  callId: string
  args: string
  permit: string
  policy: string
  runId: string
  timeout: number
  scrubbed?: BrowserCommand
}
const blocked = (reason: string) => ({ block: true, reason })
const SAFE_BROWSER_REASONS = new Set([
  '控件为只读或已禁用',
  '控件不支持此输入',
  '目标控件无法聚焦',
  '目标控件未持有焦点，已停止',
  '等待超时',
  '页面已切换到新文档，停止使用旧观察编号继续操作',
  '已有新窗口或下载，停止后续步骤',
  '已触发新窗口或下载，停止后续步骤',
  '已触发页面导航，停止使用旧观察继续写入',
  '序列总超时',
  '缺少有效观察编号',
  '日期格式或范围不符合网页要求',
  '下拉选项已变化',
  '当前值与输入值不同（可能被页面改写或联动）',
  '主文档仍在加载',
  '网页尚不可读取或已变化',
  '网页调试连接正在使用',
  '新标签尚未就绪，可按 target 观察',
  '新标签尚未提交文档，可按 target 观察',
  '新标签加载失败',
  '请对新页 target 单独观察',
  '请核对工作区的新页面或原生弹窗'
])

function safeBrowserReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (SAFE_BROWSER_REASONS.has(raw)) return raw
  const ambig = /^控件 (\d+)（[^）]{0,64}）存在多个候选匹配/.exec(raw)
  if (ambig) return `控件 ${ambig[1]} 存在多个候选匹配，请重新观察或换用坐标`
  const gone = /^控件 (\d+)（[^）]{0,64}）已消失或发生变化/.exec(raw)
  if (gone) return `控件 ${gone[1]} 已消失或发生变化，请重新观察`
  return undefined
}

/** 持久化在转录里的不可变短回执：不含网页正文/URL/凭据，仅透出安全的步骤/回读状态与临时观察句柄编号。 */
function formatBrowserReceipt(name: BrowserTool, state: 'done' | 'conflict' | 'pending', data: string): string {
  if (name === 'browser_evaluate' && state === 'done') return '脚本已执行，返回值见下方紧随消息'
  let obs: string | undefined
  let parsed: { observation?: unknown; stoppedAt?: unknown; reason?: unknown; readbackReason?: unknown } | undefined
  try {
    const raw: unknown = JSON.parse(data)
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw
      if (typeof parsed.observation === 'string' && /^[\w-]{1,64}$/.test(parsed.observation)) obs = parsed.observation
    }
  } catch { /* 非 JSON 回执沿用默认提示 */ }
  const obsTag = obs !== undefined ? `（observation: ${obs}）` : ''
  if (state === 'done') return `已完成${obsTag}，最新页面观察见下方紧随消息`
  if (state === 'conflict') return '网页核对不一致'
  if (parsed !== undefined) {
    const reason = safeBrowserReason(parsed.reason)
    const stoppedAt = typeof parsed.stoppedAt === 'number' && Number.isInteger(parsed.stoppedAt) && parsed.stoppedAt > 0 ? parsed.stoppedAt : undefined
    if (stoppedAt !== undefined && reason !== undefined) return `网页操作未完成（第 ${stoppedAt} 步：${reason}）${obsTag}`
    if (reason !== undefined) return `网页操作结果待确认（${reason}）${obsTag}`
    const readbackReason = safeBrowserReason(parsed.readbackReason)
    if (readbackReason !== undefined) return `网页操作结果待确认（${readbackReason}）${obsTag}`
  }
  return `网页操作结果待确认，请先核对页面${obsTag}`
}

function extractPageKey(data: string): string {
  try {
    const raw: unknown = JSON.parse(data)
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as { page?: unknown; sourcePage?: unknown }
      if (typeof rec.page === 'string' && rec.page) return rec.page
      if (typeof rec.sourcePage === 'string' && rec.sourcePage) return rec.sourcePage
    }
  } catch { /* 非 JSON 回执使用默认页键 */ }
  return 'default'
}

function isObservationMessage(message: AgentMessage): boolean {
  return message.role === 'custom' && message.customType === 'cogent-workspace-observation'
}
const result = (text: string, observationId?: string, isError = observationId === undefined) => ({
  content: [{ type: 'text' as const, text }], details: observationId ? { observationId } : null, isError
})

export const unavailable = '本轮无法控制网页，请从桌面聊天明确选择原网页。'

function commandTimeout(command: BrowserCommand): number {
  if (command.kind === 'evaluate') return Math.min(35000, (command.timeoutMs ?? 10000) + 5000)
  if (isBrowserReadOnlyCommand(command)) return 8000
  if (command.action === 'upload') return 120000
  if (command.action === 'wait') return Math.min(35000, (command.timeoutMs ?? 5000) + 5000)
  if (command.action === 'batch') return 45000
  if (['reload', 'open', 'navigate', 'follow', 'back', 'forward', 'drag'].includes(command.action)) return 30000
  return 10000
}

interface SecretRefBinding {
  ref: string
  scope: { step: number } | 'flat'
}

interface ParsedBrowserArgs {
  command: BrowserCommand
  bindings: SecretRefBinding[]
}

/** 工具参数里的 secretRef 归一成仅含展示标记的预备命令：真实值在批准后消费并二次准备。 */
function parseBrowserArgs(name: BrowserTool, rawArgs: unknown): ParsedBrowserArgs {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) throw new Error('浏览器工具参数必须是对象')
  const args = rawArgs as Record<string, unknown>
  if ('kind' in args) throw new Error('参数中不要包含保留字段 kind')
  const command: Record<string, unknown> = { ...args, kind: name.slice(8) }
  const bindings: SecretRefBinding[] = []
  const refOf = (value: unknown): string => {
    if (!isSecretRef(value)) throw new Error('secretRef 格式无效，请重新调用 request_secret')
    return value
  }
  const kind = command.kind
  if (kind === 'act' && command.action === 'fill' && command.secretRef !== undefined) {
    const ref = refOf(command.secretRef)
    if (command.value !== undefined) throw new Error('fill 的 value 与 secretRef 只能二选一')
    delete command.secretRef
    command.value = ''
    command.secret = true
    bindings.push({ ref, scope: 'flat' })
  } else if (kind === 'act' && command.action === 'batch' && Array.isArray(command.steps)) {
    const steps: readonly unknown[] = command.steps
    command.steps = steps.map((raw: unknown, index: number): unknown => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw
      const step = { ...(raw as Record<string, unknown>) }
      if (step.secretRef === undefined) {
        if ('secretRef' in step) delete step.secretRef
        return step
      }
      if (step.op !== 'fill') throw new Error(`第 ${index + 1} 步无效：仅 fill 支持 secretRef`)
      const ref = refOf(step.secretRef)
      if (step.value !== undefined) throw new Error(`第 ${index + 1} 步无效：fill 的 value 与 secretRef 只能二选一`)
      delete step.secretRef
      step.value = ''
      step.secret = true
      bindings.push({ ref, scope: { step: index } })
      return step
    })
  }
  if (command.secretRef !== undefined) throw new Error('仅 browser_act 的 fill 支持 secretRef')
  if ('secretRef' in command) delete command.secretRef
  return { command: command as unknown as BrowserCommand, bindings }
}

function fillSecretValues(
  command: BrowserCommand,
  bindings: readonly SecretRefBinding[],
  values: readonly string[]
): BrowserCommand {
  let resolved = command
  for (let i = 0; i < bindings.length; i++) {
    const binding = bindings[i]
    const value = values[i]
    if (binding.scope === 'flat') {
      resolved = { ...resolved, value } as BrowserCommand
      continue
    }
    if (resolved.kind !== 'act' || resolved.action !== 'batch') throw new Error('安全凭据绑定的步骤已失效')
    const index = binding.scope.step
    resolved = {
      ...resolved,
      steps: resolved.steps.map((step, at) => at === index && step.op === 'fill' ? { ...step, value } : step)
    }
  }
  return resolved
}

type RunSecretConsumer = (refs: readonly string[], validate?: (values: readonly string[]) => string | null) => string[]

function applySecretBindings(
  command: BrowserCommand,
  bindings: readonly SecretRefBinding[],
  consume: RunSecretConsumer | undefined
): BrowserCommand {
  if (consume === undefined) throw new Error('安全凭据不可用，请重新调用 request_secret 或改用 value')
  let resolved: BrowserCommand | undefined
  let values: string[]
  try {
    values = consume(bindings.map((binding) => binding.ref), (candidate) => {
      const next = fillSecretValues(command, bindings, candidate)
      const invalid = explainBrowserCommandError(next)
      if (invalid === null) resolved = next
      return invalid
    })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : '安全凭据不可用，请重新调用 request_secret')
  }
  return resolved ?? fillSecretValues(command, bindings, values)
}

export class BrowserRun {
  private static readonly MAX_EVAL_RUN_BYTES = 256 * 1024
  private static readonly MAX_RETAINED_PAGES = 2
  private static readonly MAX_RETAINED_PAGE_BYTES = 32 * 1024
  private controller = new AbortController()
  private ticket?: Ticket
  private closed = false
  private reads = new Set<string>()
  private readonly evidence = new Map<string, { name: BrowserTool; data: string; image?: string; page: string }>()
  private readonly evalEvidence = new Map<string, string>()
  private evalBytes = 0
  constructor(private readonly request: Request, private readonly release: () => void, private readonly ledger: ActionLedger, private readonly features: readonly BrowserFeature[] = [], private readonly consumeSecrets?: RunSecretConsumer) {}

  private async discardPermit(runId: string, scrubbed: BrowserCommand): Promise<void> {
    // 二次准备已把明文命令放入 Main 许可位；必须使用未中止的短超时信号覆盖，避免因 caller abort 跳过清理。
    try { await this.request(runId, { type: 'prepare', command: scrubbed }, AbortSignal.timeout(1000), 1000) }
    catch { /* 会话已关闭或连接断开时许可随会话释放 */ }
  }

  get available() { return !this.closed }

  get availableToolNames(): readonly BrowserTool[] {
    if (this.closed) return []
    return this.features.includes('evaluate')
      ? ['browser_observe', 'browser_act', 'browser_verify', 'browser_evaluate']
      : ['browser_observe', 'browser_act', 'browser_verify']
  }

  /** 人工核对只解除指定记录的未决状态，不强杀本轮会话。 */
  settle(action: string) {
    if (this.closed) return
    this.ledger.finish(action, 'reviewed')
    this.reads.clear()
  }

  interrupt(action: BrowserInterruption['action']) {
    if (this.closed) return
    this.ticket = undefined
    this.reads.clear()
    if (action === 'stop' || action === 'restrict') {
      this.evidence.clear()
      this.evalEvidence.clear()
      this.evalBytes = 0
    }
    this.controller.abort()
    if (action === 'stop') {
      this.closed = true
      this.release()
    } else {
      // cancel / restrict / 兼容旧端 take / resume：仅中止当前在途请求并重建控制器，不进入暂停锁死状态。
      this.controller = new AbortController()
    }
  }

  async authorize(runId: string, name: BrowserTool, callId: string, args: Record<string, unknown>,
    policy: () => string, abort: AbortSignal | undefined, decide: (summary: string, signal: AbortSignal) => Promise<Verdict>): Promise<Verdict> {
    this.ticket = undefined
    if (this.closed) return blocked(unavailable)
    let parsed: ParsedBrowserArgs
    try { parsed = parseBrowserArgs(name, args) }
    catch (error) { return blocked(error instanceof Error ? error.message : '浏览器工具参数无效') }
    const invalid = explainBrowserCommandError(parsed.command)
    if (invalid !== null) return blocked(invalid)
    const typed = parsed.command
    if (typed.kind === 'act' && typed.action === 'display' && !this.features.includes('page-results')) delete typed.returnObservation
    const read = isBrowserReadOnlyCommand(typed)
    const version = policy()
    if (!read && version.endsWith(':plan')) return blocked('计划模式仅允许只读观察')
    const signal = abort ? AbortSignal.any([abort, this.controller.signal]) : this.controller.signal
    const stillAllowed = (): boolean => !signal.aborted && policy() === version
    const prepared = await this.request(runId, { type: 'prepare', command: typed }, signal, 5000)
    if (prepared.state !== 'prepared') return blocked(prepared.state === 'blocked' ? prepared.reason : unavailable)
    // 仅在桌面显式返回业务对象身份（如 P5/显式提交）时走 ActionLedger 防重提。
    if (prepared.object) {
      try {
        if (this.ledger.pending(prepared.object)) return blocked('该业务对象仍有未核实的提交，请先核对后再继续')
      } catch { return blocked('无法读取网页操作记录，请先检查本机资料') }
    }
    const scope = version + ':' + prepared.scope
    if (!read || !this.reads.has(scope)) {
      const verdict = await decide(prepared.summary, signal)
      if (verdict.block) return verdict
    }
    if (!stillAllowed()) return blocked('权限或页面已变化，请重新确认')
    let finalPrepared: BrowserReply = prepared
    if (parsed.bindings.length > 0) {
      // 凭据只在批准通过后原子批量消费：预检失败、重复引用或拒绝均不误烧句柄。
      let resolved: BrowserCommand
      try { resolved = applySecretBindings(typed, parsed.bindings, this.consumeSecrets) }
      catch (error) { return blocked(error instanceof Error ? error.message : '安全凭据不可用，请重新调用 request_secret') }
      finalPrepared = await this.request(runId, { type: 'prepare', command: resolved }, signal, 5000)
      if (finalPrepared.state !== 'prepared') return blocked(finalPrepared.state === 'blocked' ? finalPrepared.reason : unavailable)
      if (finalPrepared.scope !== prepared.scope || finalPrepared.site !== prepared.site || finalPrepared.object !== prepared.object) {
        await this.discardPermit(runId, typed)
        return blocked('审批期间页面或目标已变化，请重新操作')
      }
      if (finalPrepared.object) {
        try {
          if (this.ledger.pending(finalPrepared.object)) {
            await this.discardPermit(runId, typed)
            return blocked('该业务对象仍有未核实的提交，请先核对后再继续')
          }
        } catch {
          await this.discardPermit(runId, typed)
          return blocked('无法读取网页操作记录，请先检查本机资料')
        }
      }
      if (!stillAllowed()) {
        await this.discardPermit(runId, typed)
        return blocked('权限或页面已变化，请重新确认')
      }
    }
    if (read) this.reads.add(scope)
    this.ticket = {
      site: finalPrepared.site, object: finalPrepared.object, name, callId, args: JSON.stringify(args),
      permit: finalPrepared.permit, policy: version, runId, timeout: commandTimeout(typed),
      ...(parsed.bindings.length > 0 && { scrubbed: typed })
    }
    return { block: false }
  }

  async execute(name: BrowserTool, callId: string, args: unknown, policy: string, abort?: AbortSignal) {
    const ticket = this.ticket
    this.ticket = undefined
    const clear = async (): Promise<void> => {
      if (ticket?.scrubbed !== undefined) await this.discardPermit(ticket.runId, ticket.scrubbed)
    }
    if (!ticket || ticket.name !== name || ticket.callId !== callId || ticket.policy !== policy || ticket.args !== JSON.stringify(args)) {
      await clear()
      return result('网页操作许可失效，请重新核对目标')
    }
    const signal = abort ? AbortSignal.any([abort, this.controller.signal]) : this.controller.signal
    if (abort?.aborted || this.controller.signal.aborted) {
      await clear()
      return result('网页操作已取消')
    }
    let action: string | undefined
    if (ticket.object) {
      try { action = this.ledger.begin(ticket.runId, ticket.object) }
      catch {
        await clear()
        return result('网页操作记录写入失败，未派发')
      }
      if (!action) {
        await clear()
        return result('上次提交结果待确认，禁止重发')
      }
    }
    let pending
    if (ticket.site && name === 'browser_observe') {
      try {
        const record = this.ledger.pending(ticket.site)
        if (record) pending = { action: record.action, timestamp: record.timestamp }
      } catch { return result('无法核对网页操作记录') }
    }
    const reply = await this.request(ticket.runId, { type: 'execute', permit: ticket.permit, actionId: action, pending }, signal, ticket.timeout)
    if (action && (reply.state === 'done' || reply.state === 'blocked' && reply.unsent === true)) {
      try { this.ledger.finish(action, reply.state === 'done' ? 'confirmed' : 'unexecuted') }
      catch { return result('执行后未能保存核对结果，禁止重发') }
    }
    if (signal.aborted || reply.state === 'prepared') return result('网页操作已中断，请先核对实际结果')
    if (reply.state === 'blocked') return result(reply.reason)
    const observationId = randomUUID()
    if (name === 'browser_evaluate') {
      const bytes = Buffer.byteLength(reply.data, 'utf8')
      if (this.evalBytes + bytes <= BrowserRun.MAX_EVAL_RUN_BYTES) {
        this.evalEvidence.set(observationId, reply.data)
        this.evalBytes += bytes
      } else {
        // 单轮脚本总字节超限时退回尾部槽位，不淘汰已内联的历史脚本结果以保住 Prefix Cache。
        if (this.evidence.size >= 12) this.evidence.delete(this.evidence.keys().next().value!)
        this.evidence.set(observationId, { name, data: reply.data, page: `eval:${observationId}` })
      }
    } else {
      if (this.evidence.size >= 12) this.evidence.delete(this.evidence.keys().next().value!)
      if (reply.image) for (const item of this.evidence.values()) delete item.image
      this.evidence.set(observationId, { name, data: reply.data, image: reply.image, page: extractPageKey(reply.data) })
    }
    return result(formatBrowserReceipt(name, reply.state, reply.data), observationId, reply.state !== 'done')
  }

  private images = false
  setImageSupport(supported: boolean) { this.images = supported }

  /**
   * 保持同轮运行内历史 messages 前缀严格 append-only（永不回改旧 toolResult 或删除旧图）：
   * - browser_evaluate 结果固定内联在其 toolResult 组之后（不落盘 .jsonl、不淘汰旧项），避免跨轮失忆与重复查同一脚本；
   * - browser_observe / browser_act / browser_verify 页面观察投影在尾部，跨工具保留最多 2 个最近页面的最新快照（不重发历史截图）。
   */
  project(messages: AgentMessage[]): AgentMessage[] {
    const images = this.images
    if ((!this.evidence.size && !this.evalEvidence.size) || messages.length === 0) return messages

    const observationIdOf = (message: AgentMessage): string | undefined => {
      if (message.role !== 'toolResult' || !isBrowserTool(message.toolName)) return undefined
      const details: unknown = message.details
      if (!details || typeof details !== 'object' || !('observationId' in details) || typeof details.observationId !== 'string') return undefined
      return details.observationId
    }

    let withEval: AgentMessage[] = messages
    if (this.evalEvidence.size > 0) {
      const next: AgentMessage[] = []
      for (let i = 0; i < messages.length;) {
        if (messages[i].role !== 'toolResult') {
          next.push(messages[i++])
          continue
        }
        const groupStart = i
        while (i < messages.length && messages[i].role === 'toolResult') next.push(messages[i++])
        while (i < messages.length && isObservationMessage(messages[i])) next.push(messages[i++])
        const evalParts: Array<{ type: 'text'; text: string }> = []
        for (let j = groupStart; j < i; j++) {
          const msg = messages[j]
          if (msg.role !== 'toolResult' || msg.toolName !== 'browser_evaluate') continue
          const id = observationIdOf(msg)
          const data = id !== undefined ? this.evalEvidence.get(id) : undefined
          if (data !== undefined) {
            evalParts.push({ type: 'text', text: '<cogent-workspace-observation>' + data.replaceAll('<', '\\u003c') + '</cogent-workspace-observation>' })
          }
        }
        if (evalParts.length > 0) {
          next.push({
            role: 'custom' as const,
            customType: 'cogent-workspace-observation',
            display: false,
            timestamp: 0,
            content: evalParts
          })
        }
      }
      withEval = next
    }

    if (!this.evidence.size) return withEval

    let tailEnd = messages.length
    while (tailEnd > 0 && isObservationMessage(messages[tailEnd - 1])) tailEnd--
    let tailStart = tailEnd
    while (tailStart > 0 && messages[tailStart - 1].role === 'toolResult') tailStart--

    const latestIds = new Set<string>()
    const latestParts: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []
    const coveredPages = new Set<string>()
    for (let i = tailStart; i < tailEnd; i++) {
      const message = messages[i]
      if (message.role !== 'toolResult' || !isBrowserTool(message.toolName)) continue
      const id = observationIdOf(message)
      if (!id) continue
      const item = this.evidence.get(id)
      if (!item || item.name !== message.toolName) continue
      latestIds.add(id)
      coveredPages.add(item.page)
      const text = '<cogent-workspace-observation>' + item.data.replaceAll('<', '\\u003c') + '</cogent-workspace-observation>' +
        (item.image && !images ? '当前模型不支持图片，已省略截图。' : '')
      latestParts.push({ type: 'text', text })
      if (item.image && images) latestParts.push({ type: 'image', data: item.image, mimeType: 'image/png' })
    }

    const retainedParts: Array<{ type: 'text'; text: string }> = []
    let retainedBytes = 0
    for (let i = tailStart - 1; i >= 0 && coveredPages.size < BrowserRun.MAX_RETAINED_PAGES; i--) {
      const message = messages[i]
      if (message.role !== 'toolResult' || !isBrowserTool(message.toolName)) continue
      const id = observationIdOf(message)
      if (!id || latestIds.has(id)) continue
      const item = this.evidence.get(id)
      if (!item || item.name !== message.toolName || item.name === 'browser_evaluate' || coveredPages.has(item.page)) continue
      const bytes = Buffer.byteLength(item.data, 'utf8')
      if (retainedBytes + bytes > BrowserRun.MAX_RETAINED_PAGE_BYTES) continue
      coveredPages.add(item.page)
      retainedBytes += bytes
      retainedParts.unshift({ type: 'text', text: '<cogent-workspace-observation>' + item.data.replaceAll('<', '\\u003c') + '</cogent-workspace-observation>' })
    }

    const parts = [...retainedParts, ...latestParts]
    if (parts.length === 0) return withEval
    return [...withEval, {
      role: 'custom' as const,
      customType: 'cogent-workspace-observation',
      display: false,
      timestamp: 0,
      content: parts
    }]
  }

  redact(value: string) {
    for (const item of this.evidence.values()) if (item.image && value.includes(item.image)) return '[网页截图]'
    return value
  }
}
