/** session 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import {
  ProtocolError,
  RpcErrorCode,
  isWorkspaceId,
  parseWorkspaceStatus,
  parseReferenceInput,
  WORKSPACE_SUMMARY_LIMIT,
  SessionContinueParams,
  type ApprovalRespondParams,
  type PermissionMode,
  type PlanRespondParams,
  type QuestionRespondParams,
  type SessionArchiveParams,
  type SessionCompactParams,
  type SessionContextImageParams,
  type SessionContextItemParams,
  type SessionContextReplyParams,
  type SessionContextTextParams,
  type SessionMessagesParams,
  type UsageSessionsParams,
  type UsageSummaryParams,
  type SessionRenameParams,
  type SessionRewindParams,
  type SessionSetPermissionParams,
  type SessionSetPinnedParams,
  type SessionSetPlanModeParams,
  type SubmittedSkillRef,
  type ThinkingLevelWithOff
} from '../../protocol'
import { isDirectoryRef } from '../../shared/attachments'
import { isSessionSelection } from '../../shared/models/selection'
import { parseSecretRespondParams } from '../../shared/secrets'
import { defaultsPatchSchema } from '../runtime/business-config'
import type { WebCallerKind } from '../runtime/web/types'
import { parseMcpReferences } from '../runtime/mcp/handlers'
import { validateSearchQuery } from '../runtime/search/validation'
import { validateTitleSettings } from '../runtime/session/title-config'
import type { RuntimeRpcContext } from './context'
function assertSelectionRevision(value: unknown): asserts value is number | undefined {
  if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    throw new ProtocolError(RpcErrorCode.InvalidParams, 'expectedSelectionRevision 必须是非负整数')
  }
}
import { randomUUID } from 'node:crypto'
import { BROWSER_ACTIONS, BROWSER_FEATURES } from '../../protocol'

export function createSessionRpc(
  context: Pick<RuntimeRpcContext, "sessions" | "fileViews" | "files" | "notify" | "getEventWatermark">,
  workspaceBridge?: import('../runtime/workspace-context/status').WorkspaceStatusBridge,
  desktopWebCallerKind: () => WebCallerKind = () => 'restricted'
) {
  const { sessions, fileViews, files, notify, getEventWatermark } = context


  /** 会话检索与现有 HostApi 同门校验，不给 renderer 文件系统入口。 */
  function handleSessionSearch(params: unknown, allowedSessionIds?: string[], source?: string) {
    validateSearchQuery(params)
    return sessions.search(params, allowedSessionIds, source)
  }


  /** 会话快照（session.messages 与 session.rewind 的返回体共用一次组装） */
  function sessionSnapshot(sessionId: string) {
    const todos = sessions.todos(sessionId)
    const selection = sessions.selectionSnapshot(sessionId)
    // 子会话座：会话状态浮窗与对话里的行打开会话的种子（运行中增量走 subagents.updated 事件）
    const subagents = sessions.subagentStates(sessionId)
    return {
      ...selection,
      messages: sessions.snapshotMessages(sessionId),
      interactions: sessions.interactionSnapshot(sessionId),
      runtime: sessions.runtimeSnapshot(sessionId),
      eventWatermark: getEventWatermark(),
      // 交互座 4c：会话状态浮窗打开会话的种子数据（运行中增量走 todos.updated 事件）
      ...(todos.length > 0 && { todos }),
      ...(subagents.length > 0 && { subagents })
    }
  }

  /** session.messages 入口校验：sessionId 非空 string */
  function handleSessionMessages(params: unknown, desktop = false) {
    const p = params as Partial<SessionMessagesParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.messages 需要 { sessionId: string }')
    }
    const snapshot = sessionSnapshot(p.sessionId)
    const desktopDraftId = desktop ? sessions.createdAttachmentDraft(p.sessionId) : undefined
    return desktopDraftId === undefined ? snapshot : { ...snapshot, desktopDraftId }
  }

  /** session.rewind：回退后与快照同一事务返回；回填材料由 Host 从转录读出，客户端不猜。 */
  async function handleSessionRewind(params: unknown) {
    const p = params as Partial<SessionRewindParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.entryId !== 'string' || p.entryId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.rewind 需要 { sessionId: string, entryId: string }')
    }
    const result = await sessions.rewind(p.sessionId, p.entryId, p.draftId)
    return { ...sessionSnapshot(p.sessionId), restore: result.restore }
  }


  /** session.setPinned 入口校验：sessionId 非空 string + pinned 布尔 */
  function handleSessionSetPinned(params: unknown) {
    const p = params as Partial<SessionSetPinnedParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.pinned !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.setPinned 需要 { sessionId: string, pinned: boolean }')
    }
    return { summary: sessions.setPinned(p.sessionId, p.pinned) }
  }


  /** 标题来自外部请求，在统一入口校验并归一，运行时只消费合法单行标题。 */
  function handleSessionRename(params: unknown) {
    const p = params as Partial<SessionRenameParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 ||
      typeof p.title !== 'string' || p.title.trim().length === 0 || /[\r\n]/.test(p.title)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.rename 需要 { sessionId: string, title: 非空单行 string }')
    }
    return { summary: sessions.rename(p.sessionId, p.title.trim()) }
  }


  /** session.archive 入口校验 */
  function handleSessionArchive(params: unknown) {
    const p = params as Partial<SessionArchiveParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.archived !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.archive 需要 { sessionId: string, archived: boolean }')
    }
    return { summary: sessions.archive(p.sessionId, p.archived) }
  }


  /** PermissionMode 值域守卫（入口校验共用）：stdio 载荷是任意 JSON，类型声明
      不构成运行时保证，typeof 检查是真实防御（约定.md 1.1 stdio 帧边界） */
  function isPermissionMode(value: unknown): value is PermissionMode {
    return value === 'auto' || value === 'ask' || value === 'autonomous'
  }


  /** session.create 入口校验：optional 字段带了就必须合法（permissionMode 限值域）。
      逐字段独立守卫（不用 || 复合）—— TS 的控制流分析只在独立 if 里窄化类型 */
  function handleSessionCreate(params: unknown) {
    const p = params as Partial<{ title: unknown; cwd: unknown; projectId: unknown; draftId: unknown; permissionMode: unknown; planEnabled: unknown; selection: unknown }>
    if (p.title !== undefined && typeof p.title !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 title 必须是 string')
    }
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 cwd 必须是非空 string')
    }
    if (p.projectId !== undefined && (typeof p.projectId !== 'string' || p.projectId.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 projectId 必须是非空 string')
    }
    if (p.draftId !== undefined && (typeof p.draftId !== 'string' || p.draftId.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 draftId 必须是非空 string')
    }
    if (p.permissionMode !== undefined && !isPermissionMode(p.permissionMode)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 permissionMode 必须是 auto|ask|autonomous 之一')
    }
    if (p.planEnabled !== undefined && typeof p.planEnabled !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.create 的 planEnabled 必须是 boolean')
    }
    if (p.selection !== undefined && !isSessionSelection(p.selection)) throw new ProtocolError(RpcErrorCode.InvalidParams, '会话模型选择格式不合法')
    const summary = sessions.create({
      title: p.title,
      cwd: p.cwd,
      projectId: p.projectId,
      draftId: p.draftId,
      permissionMode: p.permissionMode,
      planEnabled: p.planEnabled,
      selection: p.selection
    })
    if (p.draftId !== undefined) fileViews.bindDraft(p.draftId, summary.id)
    return summary
  }


  /** session.prepareDraft 入口校验：draftId 形状由服务层再收窄（拼目录名前），这里只定类型与 reuse 布尔。 */
  function handleSessionPrepareDraft(params: unknown) {
    const p = params as Partial<{ draftId: unknown; reuse: unknown }>
    if (typeof p.draftId !== 'string' || p.draftId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.prepareDraft 需要 { draftId: string, reuse?: boolean }')
    }
    if (p.reuse !== undefined && typeof p.reuse !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.prepareDraft 的 reuse 必须是 boolean')
    }
    return sessions.prepareDraft({ draftId: p.draftId, ...(p.reuse !== undefined && { reuse: p.reuse }) })
  }


  /** session.delete 入口校验：sessionId 非空 string */
  async function handleSessionDelete(params: unknown) {
    const p = params as Partial<{ sessionId: unknown }>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.delete 需要 { sessionId: string }')
    }
    const deleted = sessions.delete(p.sessionId)
    fileViews.releaseSession(p.sessionId)
    files.releaseSession(p.sessionId)
    const cleanupError = await sessions.deletionSettled(p.sessionId)
    return { deleted, ...(cleanupError && { cleanupPending: true, cleanupError }) }
  }


  /** agent.submit 入口校验：sessionId 必填，正文/附件至少一项；其余字段带了就约束值域。
      optional 字段逐个独立守卫（TS 控制流只在独立 if 中窄化，复合 || 不窄化）。
      thinkingLevel 值域与协议 ThinkingLevelWithOff 对齐（satisfies 钉住，防白名单与
      枚举漂移）——'off' 是 pi 原生档（关闭思考），漏收它会把滑杆默认档拒之门外 */
  function handleAgentSubmit(
    params: unknown,
    workspace?: import('../../protocol').DesktopWorkspaceInput,
    desktop = false,
    allowIm3Browser = false,
    allowBackgroundShell = desktop,
    webCallerKind: WebCallerKind = 'restricted'
  ) {
    const p = params as Partial<{
      sessionId: unknown
      text: unknown
      model: unknown
      provider: unknown
      thinkingLevel: unknown
      attachmentIds: unknown
      inputId: unknown
      directories: unknown
      draftId: unknown
      skills: unknown
      command: unknown
      expectedSelectionRevision: unknown
      workspace: unknown
      snapshot: unknown
      bindingId: unknown
      references: unknown
    }>
    const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly ThinkingLevelWithOff[]
    assertSelectionRevision(p.expectedSelectionRevision)
    if (p.workspace !== undefined || p.snapshot !== undefined || p.bindingId !== undefined)
      throw new ProtocolError(RpcErrorCode.InvalidParams, '桌面工作区只能经宿主提交')
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.text !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 需要 { sessionId: string, text: string }')
    }
    if (p.model !== undefined && typeof p.model !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 model 必须是 string')
    }
    if (p.provider !== undefined && typeof p.provider !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 provider 必须是 string')
    }
    if (p.thinkingLevel !== undefined && typeof p.thinkingLevel !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 thinkingLevel 必须是 string')
    }
    if (p.thinkingLevel !== undefined && !(THINKING_LEVELS as readonly string[]).includes(p.thinkingLevel)) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        `agent.submit 的 thinkingLevel 必须是 ${THINKING_LEVELS.join('|')} 之一`
      )
    }
    // 受理后 LLM 循环在 submit 内部异步执行，进度走事件流。这里不能拿掉同步调用
    // 改成 fire-and-forget 的 promise：异步拒绝会绕过 dispatch 的 try/catch 崩掉引擎
    if (p.attachmentIds !== undefined && (!Array.isArray(p.attachmentIds) ||
      !p.attachmentIds.every((id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)))) throw new Error('attachmentIds 不合法')
    if (p.inputId !== undefined && (typeof p.inputId !== 'string' || p.inputId.length > 100)) throw new Error('inputId 不合法')
    let skills: SubmittedSkillRef[] = []
    if (p.skills !== undefined) {
      // 短名（旧客户端）与限定引用（插件座 §4.2：pluginId / ref 逐段验证，总长有界）均接受；
      // 按稳定键去重（限定引用优先于 pluginId+name，最后短名）
      if (!Array.isArray(p.skills)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 skills 必须是数组')
      const collected = new Map<string, SubmittedSkillRef>()
      for (const item of p.skills as unknown[]) {
        if (typeof item === 'string') {
          if (item.length === 0 || item.length > 200) throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的技能名必须是非空字符串且不超过 200 字符')
          collected.set(item, { name: item })
          continue
        }
        const ref = item as Partial<SubmittedSkillRef> | null
        if (ref === null || typeof ref !== 'object' || typeof ref.name !== 'string' || ref.name.length === 0 || ref.name.length > 64
          || (ref.pluginId !== undefined && (typeof ref.pluginId !== 'string' || ref.pluginId.length === 0 || ref.pluginId.length > 128))
          || (ref.ref !== undefined && (typeof ref.ref !== 'string' || ref.ref.length === 0 || ref.ref.length > 200))) {
          throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 skills 元素必须是 string 或 { name, pluginId?, ref? }')
        }
        const typed: SubmittedSkillRef = { name: ref.name, ...(ref.pluginId !== undefined && { pluginId: ref.pluginId }), ...(ref.ref !== undefined && { ref: ref.ref }) }
        collected.set(typed.ref ?? `${typed.pluginId ?? ''}:${typed.name}`, typed)
      }
      skills = [...collected.values()]
    }
    let command: { name: 'init' } | undefined
    if (p.command !== undefined) {
      if (typeof p.command !== 'object' || p.command === null || (p.command as { name?: unknown }).name !== 'init') {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.submit 的 command 仅支持 { name: "init" }')
      }
      command = { name: 'init' }
    }
    if (p.draftId !== undefined && (typeof p.draftId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.draftId))) throw new Error('draftId 不合法')
    if (p.directories !== undefined && (!Array.isArray(p.directories) || !p.directories.every(isDirectoryRef))) throw new Error('文件夹引用不合法')
    const directories = p.directories ?? []
    const mcpRefs = parseMcpReferences(p)
    const references = parseReferenceInput(p.references, p.text)
    if (p.references !== undefined && (!desktop || references === undefined || !isWorkspaceId(p.inputId) || p.draftId === undefined))
      throw new ProtocolError(RpcErrorCode.InvalidParams, '引用需要有效的桌面草稿和对应正文')
    if (
      p.text.trim().length === 0 &&
      (p.attachmentIds === undefined || p.attachmentIds.length === 0) &&
      directories.length === 0 &&
      skills.length === 0 &&
      command === undefined && references === undefined && (mcpRefs.mcpResources?.length ?? 0) === 0 && (mcpRefs.mcpPrompts?.length ?? 0) === 0
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '正文和附件不能同时为空')
    }
    // 无头普通 write token（或 stdio）在 IM3 插件态仅自动挂内部 IM3 绑定，绝不继承 external-browser 权限。
    const effectiveWorkspace = workspace ?? (
      allowIm3Browser && workspaceBridge?.canUseIm3Browser()
        ? {
            bindingId: randomUUID(),
            snapshot: { status: 'disabled' as const },
            browser: { version: 1 as const, actions: [...BROWSER_ACTIONS], features: BROWSER_FEATURES.filter(f => f !== 'external-browser') }
          }
        : undefined
    )
    const observation = effectiveWorkspace === undefined ? undefined : workspaceBridge?.bind(p.sessionId, effectiveWorkspace)
    try {
      const run = sessions.submitInput({
        sessionId: p.sessionId, text: p.text, model: p.model, thinkingLevel: p.thinkingLevel, provider: p.provider,
        attachmentIds: p.attachmentIds, inputId: p.inputId, directories, skills, command, ...mcpRefs,
        draftId: p.draftId, expectedSelectionRevision: p.expectedSelectionRevision, references
      }, observation, allowBackgroundShell, webCallerKind)
      return { accepted: true as const, ...run }
    } catch (error) {
      observation?.close()
      throw error
    }
  }

  function handleDesktopSubmit(raw: unknown) {
    if (typeof raw !== 'object' || raw === null || !('input' in raw) ||
        typeof raw.input !== 'object' || raw.input === null || Array.isArray(raw.input))
      throw new ProtocolError(RpcErrorCode.InvalidParams, '桌面提交需要输入对象')
    const desktopKind = desktopWebCallerKind()
    if (!('workspace' in raw) || raw.workspace === undefined) return handleAgentSubmit(raw.input, undefined, true, false, true, desktopKind)
    const { workspace } = raw
    if (typeof workspace !== 'object' || workspace === null || !('snapshot' in workspace) ||
        !('bindingId' in workspace) || !isWorkspaceId(workspace.bindingId))
      throw new ProtocolError(RpcErrorCode.InvalidParams, '桌面工作区格式不合法')
    const snapshot = parseWorkspaceStatus(workspace.snapshot, WORKSPACE_SUMMARY_LIMIT)
    if (snapshot === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '桌面工作区格式不合法')
    const browser = 'browser' in workspace ? workspace.browser : undefined
    if (browser === undefined) return handleAgentSubmit(raw.input, { bindingId: workspace.bindingId, snapshot }, true, false, true, desktopKind)
    if (!browser || typeof browser !== 'object' || !('version' in browser) || browser.version !== 1 ||
        !('actions' in browser) || !Array.isArray(browser.actions) || !browser.actions.every((action: unknown): action is typeof BROWSER_ACTIONS[number] => BROWSER_ACTIONS.some(known => known === action)))
      throw new ProtocolError(RpcErrorCode.InvalidParams, '桌面网页能力格式无效')
    const features = 'features' in browser && browser.features !== undefined
      ? (Array.isArray(browser.features) && browser.features.every((f: unknown): f is typeof BROWSER_FEATURES[number] => BROWSER_FEATURES.some(known => known === f))
        ? browser.features : (() => { throw new ProtocolError(RpcErrorCode.InvalidParams, '桌面网页特性格式无效') })())
      : undefined
    return handleAgentSubmit(raw.input, { bindingId: workspace.bindingId, snapshot, browser: { version: 1, actions: browser.actions, ...(features && { features }) } }, true, false, true, desktopKind)
  }


  /** approval.respond 入口校验：requestId 非空 string + approved 布尔；optional
      的 message/always/switchMode 带了就约束形状，且 always/switchMode（允许+
      升级语义）与 approved=false 同发是矛盾载荷直接拒绝。唔配对 requestId 在
      SessionManager 抛 InvalidParams —— 双击允许钮、裁决与中止竞态都属此类，
      显式报错而非静默成功 */
  function handleApprovalRespond(params: unknown) {
    const p = params as Partial<ApprovalRespondParams>
    if (typeof p.requestId !== 'string' || p.requestId.length === 0 || typeof p.approved !== 'boolean') {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'approval.respond 需要 { requestId: string, approved: boolean }'
      )
    }
    if (p.message !== undefined && typeof p.message !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'approval.respond 的 message 必须是 string')
    }
    if (p.always !== undefined && !(['workspace'] as readonly string[]).includes(p.always)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, "approval.respond 的 always 只支持 'workspace'")
    }
    if (p.always !== undefined && !p.approved) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'always（始终允许）只能伴随 approved=true')
    }
    if (p.switchMode !== undefined && !(['auto', 'autonomous'] as readonly string[]).includes(p.switchMode)) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        "approval.respond 的 switchMode 只支持 'auto' | 'autonomous'"
      )
    }
    if (p.switchMode !== undefined && !p.approved) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'switchMode（允许并切换为）只能伴随 approved=true')
    }
    const mcpAlways = (params as { mcpAlways?: unknown }).mcpAlways
    if (mcpAlways !== undefined && (mcpAlways !== 'tool' && mcpAlways !== 'server-readonly' || !p.approved || p.always !== undefined)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'MCP 会话授权必须允许本次，且不能同时授予工作区规则')
    }
    return sessions.respondApproval(p.requestId, p.approved, p.message, p.always, p.switchMode, mcpAlways)
  }


  /** question.respond 入口校验（交互座 4c-2）：requestId 非空 + answers 数组
      （元素 string 或 string[]；逐项收窄——外部输入是信任边界，风格同上） */
  function handleQuestionRespond(params: unknown) {
    const p = params as Partial<QuestionRespondParams>
    if (typeof p.requestId !== 'string' || p.requestId.length === 0 || !Array.isArray(p.answers)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'question.respond 需要 { requestId: string, answers: (string|string[])[] }')
    }
    for (const answer of p.answers) {
      const ok = typeof answer === 'string' || (Array.isArray(answer) && answer.every((a) => typeof a === 'string'))
      if (!ok) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'question.respond 的 answers 元素必须是 string 或 string[]')
      }
    }
    return sessions.respondQuestion(p.requestId, p.answers)
  }


  /** secret.respond 入口校验（通用凭据请求）：与 IPC 层共用共享严格校验。 */
  function handleSecretRespond(params: unknown) {
    let parsed
    try { parsed = parseSecretRespondParams(params) }
    catch (error) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `secret.respond：${error instanceof Error ? error.message : '参数无效'}`)
    }
    return sessions.respondSecret(parsed)
  }

  /** plan.respond 入口校验（交互座 4c-3）：requestId 非空 + approved 布尔 +
      optional message string */
  function handlePlanRespond(params: unknown) {
    const p = params as Partial<PlanRespondParams>
    if (typeof p.requestId !== 'string' || p.requestId.length === 0 || typeof p.approved !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'plan.respond 需要 { requestId: string, approved: boolean }')
    }
    if (p.message !== undefined && typeof p.message !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'plan.respond 的 message 必须是 string')
    }
    return sessions.respondPlan(p.requestId, p.approved, p.message)
  }


  /** session.setPermission 入口校验：sessionId 非空 string + mode 限值域。
      mode 不校验会被静默存脏值（约定.md 1.2-6：兜底掩盖非法状态） */
  function handleSessionSetPermission(params: unknown) {
    const p = params as Partial<SessionSetPermissionParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || !isPermissionMode(p.mode)) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'session.setPermission 需要 { sessionId: string, mode: auto|ask|autonomous }'
      )
    }
    return { summary: sessions.setPermission(p.sessionId, p.mode) }
  }


  /** session.setPlanMode 入口校验（计划开关，正交于权限档）：sessionId 非空
      string + enabled 布尔 */
  function handleSessionSetPlanMode(params: unknown) {
    const p = params as Partial<SessionSetPlanModeParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.enabled !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.setPlanMode 需要 { sessionId: string, enabled: boolean }')
    }
    return { summary: sessions.setPlanMode(p.sessionId, p.enabled) }
  }


  /** session.compact 入口校验：sessionId 非空 string，可选 instructions ≤ 2000 字符（手动压缩）。
      异步 handler —— dispatch 对 handler 结果 await，Promise 拒绝转错误帧 */
  function handleSessionCompact(params: unknown) {
    const p = params as Partial<SessionCompactParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.compact 需要 { sessionId: string }')
    }
    if (p.instructions !== undefined) {
      if (typeof p.instructions !== 'string' || p.instructions.trim().length > 2000) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.compact 的 instructions 须为不超过 2000 字符的字符串')
      }
    }
    const instructions = p.instructions?.trim()
    return sessions.compactSession(p.sessionId, instructions !== undefined && instructions.length > 0 ? instructions : undefined)
  }


  /** session.continue 入口校验：sessionId 非空 string（手动续写）。
      异步 handler —— 与 compact 同形，dispatch 对结果 await，拒绝转错误帧 */
  function handleSessionContinue(params: unknown, desktop = false, webCallerKind: WebCallerKind = 'restricted') {
    const p = params as Partial<SessionContinueParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.continue 需要 { sessionId: string }')
    }
    return sessions.continueSession(p.sessionId, desktop, webCallerKind)
  }


  /** session.context：会话 + 可选快照锚点 */
  function contextParams(params: unknown): { sessionId: string; at?: string } {
    const p = params as { sessionId?: unknown; at?: unknown }
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.context 需要 { sessionId: string }')
    }
    if (p.at !== undefined && (typeof p.at !== 'string' || p.at.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.context 的 at 必须是非空 string')
    }
    return { sessionId: p.sessionId, ...(typeof p.at === 'string' ? { at: p.at } : {}) }
  }

  function handleSessionContext(params: unknown) {
    const p = contextParams(params)
    return sessions.context(p.sessionId, p.at)
  }

  /** 分区页入口：kind 必须属于 7 类，name 非空 */
  function contextItemParams(params: unknown): { sessionId: string; kind: string; name: string; at?: string } {
    const p = params as Partial<SessionContextItemParams>
    const base = contextParams(params)
    const kinds = ['system', 'tools', 'skills', 'memory', 'files', 'results', 'chat']
    if (typeof p.kind !== 'string' || !kinds.includes(p.kind)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.contextItem 的 kind 必须是 7 类之一')
    }
    if (typeof p.name !== 'string' || p.name.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.contextItem 需要 { name: string }')
    }
    return { ...base, kind: p.kind, name: p.name }
  }

  function handleSessionContextItem(params: unknown) {
    const p = contextItemParams(params)
    const result = sessions.contextItem(p.sessionId, p.kind, p.name, p.at)
    if (result === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '上下文中没有这个条目')
    return result
  }

  function handleSessionContextText(params: unknown) {
    const p = params as Partial<SessionContextTextParams>
    const base = contextItemParams(params)
    if (typeof p.piece !== 'number' || !Number.isInteger(p.piece) || p.piece < 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.contextText 需要非负整数 piece')
    }
    if (typeof p.offset !== 'number' || !Number.isInteger(p.offset) || p.offset < 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.contextText 需要非负整数 offset')
    }
    const result = sessions.contextText(base.sessionId, base.kind, base.name, p.piece, p.offset, base.at)
    if (result === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '该段没有更多正文')
    return result
  }

  function handleSessionContextImage(params: unknown) {
    const p = params as Partial<SessionContextImageParams>
    const base = contextItemParams(params)
    if (typeof p.piece !== 'number' || !Number.isInteger(p.piece) || p.piece < 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.contextImage 需要非负整数 piece')
    }
    const result = sessions.contextImage(base.sessionId, base.kind, base.name, p.piece, base.at)
    if (result === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '该段不是图片')
    return result
  }

  function handleSessionContextReply(params: unknown) {
    const p = params as Partial<SessionContextReplyParams>
    const base = contextParams(params)
    if (p.turn !== undefined && (typeof p.turn !== 'number' || !Number.isInteger(p.turn) || p.turn < 1)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.contextReply 的 turn 必须是正整数')
    }
    return sessions.contextReply(base.sessionId, base.at, p.turn)
  }

  /** usage.* 的范围与筛选校验（本地时区的起止由渲染层算好，Host 不再解释）。 */
  function usageParams(params: unknown, method: string, requireBucket = true): UsageSummaryParams {
    const p = params as Partial<UsageSummaryParams>
    if (typeof p.from !== 'number' || !Number.isFinite(p.from) || typeof p.to !== 'number' || !Number.isFinite(p.to) || p.to < p.from) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 需要 { from: number, to: number }`)
    }
    const bucket = p.bucket
    if (requireBucket && bucket !== 'hour' && bucket !== 'day' && bucket !== 'week' && bucket !== 'auto') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 的 bucket 必须是 hour / day / week / auto`)
    }
    const filters = p.filters ?? {}
    for (const key of ['provider', 'model', 'projectId'] as const) {
      const value = (filters as Record<string, unknown>)[key]
      if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 的 filters.${key} 必须是非空 string`)
      }
    }
    if (p.includeRetryOmissions !== undefined && typeof p.includeRetryOmissions !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 的 includeRetryOmissions 必须是 boolean`)
    }
    // usage.sessions 没有桶参数；只有 summary 需要，缺省 auto 只为复用返回形状。
    return { from: p.from, to: p.to, bucket: bucket ?? 'auto', filters, ...(p.includeRetryOmissions !== undefined ? { includeRetryOmissions: p.includeRetryOmissions } : {}) }
  }

  function handleUsageSummary(params: unknown) {
    return sessions.usageSummary(usageParams(params, 'usage.summary'))
  }

  function handleUsageSessions(params: unknown) {
    const p = usageParams(params, 'usage.sessions', false) as UsageSessionsParams
    return sessions.usageSessions({ from: p.from, to: p.to, filters: p.filters, ...(p.includeRetryOmissions !== undefined ? { includeRetryOmissions: p.includeRetryOmissions } : {}) })
  }


  function handleInspectEntries(params: unknown) {
    const p = params as Partial<{ sessionId: unknown }>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'inspect.entries 需要 { sessionId: string }')
    }
    return { entries: sessions.inspectEntries(p.sessionId) }
  }


  /** inspect.entry 入口校验：sessionId 非空 string + seq 整数 */
  function handleInspectEntry(params: unknown) {
    const p = params as Partial<{ sessionId: unknown; seq: unknown }>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.seq !== 'number' || !Number.isInteger(p.seq)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'inspect.entry 需要 { sessionId: string, seq: number }')
    }
    return sessions.inspectDetail(p.sessionId, p.seq)
  }

  function handleSessionSetSelection(params: unknown, fromDesktop = true) {
    if (typeof params !== 'object' || params === null) throw new ProtocolError(RpcErrorCode.InvalidParams, '会话模型选择格式不合法')
    const p = params as Partial<import('../../protocol').SessionSetSelectionParams>
    if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || !isSessionSelection(p.selection)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'session.setSelection 需要合法的 sessionId 和完整模型选择')
    }
    assertSelectionRevision(p.expectedSelectionRevision)
    return { summary: sessions.setSelection(p.sessionId, p.selection, p.expectedSelectionRevision, fromDesktop) }
  }

  return {
    handlers: new Map<string, (params: unknown) => unknown>([['session.list', () => sessions.list()],
    ['session.drafts', () => sessions.draftSessions()],
    ['session.search', handleSessionSearch],
    ['session.search.rebuild', () => sessions.searchService.rebuild()],
    ['session.create', handleSessionCreate],
    ['session.prepareDraft', handleSessionPrepareDraft],
    ['session.delete', handleSessionDelete],
    ['session.messages', handleSessionMessages],
    ['session.rewind', handleSessionRewind],
    ['session.context', handleSessionContext],
    ['session.contextItem', handleSessionContextItem],
    ['session.contextText', handleSessionContextText],
    ['session.contextImage', handleSessionContextImage],
    ['session.contextReply', handleSessionContextReply],
    ['usage.summary', handleUsageSummary],
    ['usage.sessions', handleUsageSessions],
    ['usage.rebuild', () => sessions.usageRebuild()],
    ['session.setPinned', handleSessionSetPinned],
    ['session.rename', handleSessionRename],
    ['session.titleSettings.get', () => sessions.titleSettings.get()],
    ['session.titleSettings.set', (params) => {
      try { validateTitleSettings(params) }
      catch (error) { throw new ProtocolError(RpcErrorCode.InvalidParams, error instanceof Error ? error.message : String(error)) }
      return sessions.titleSettings.set(params)
    }],
    ['session.archive', handleSessionArchive],
    ['session.listArchived', () => sessions.listArchived()],
    ['session.setPermission', handleSessionSetPermission],
    ['session.setSelection', (params) => handleSessionSetSelection(params, false)],
    ['session.setPlanMode', handleSessionSetPlanMode],
    ['session.compact', handleSessionCompact],
    ['session.continue', (params) => handleSessionContinue(params, false)],
    ['agent.submit', handleAgentSubmit],
    ['agent.submitDesktop', handleDesktopSubmit],
    ['agent.desktopSubmission', (raw) => {
      const p = raw as { sessionId?: unknown; inputId?: unknown }
      if (!isWorkspaceId(p.sessionId) || !isWorkspaceId(p.inputId)) throw new Error('发送记录身份不合法')
      return sessions.desktopSubmission(p.sessionId, p.inputId)
    }],
    ['agent.abort', (params) => {
      const p = params as Partial<{ sessionId: unknown }>
      if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'agent.abort 需要 { sessionId: string }')
      }
      return { aborted: sessions.abort(p.sessionId) }
    }],
    ['shell.list', (params) => {
      const p = params as Partial<{ sessionId: unknown }>
      if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'shell.list 需要 { sessionId: string }')
      }
      return { jobs: sessions.listShellJobs(p.sessionId) }
    }],
    ['shell.output', async (params) => {
      const p = params as Partial<{ sessionId: unknown; jobId: unknown; offset?: unknown; maxBytes?: unknown }>
      if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.jobId !== 'string' || p.jobId.length === 0) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'shell.output 需要 { sessionId: string, jobId: string }')
      }
      if (p.offset !== undefined && (typeof p.offset !== 'number' || !Number.isSafeInteger(p.offset) || p.offset < 0)) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'shell.output 的 offset 必须是非负整数')
      }
      if (p.maxBytes !== undefined && (typeof p.maxBytes !== 'number' || !Number.isFinite(p.maxBytes))) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'shell.output 的 maxBytes 必须是有限数值')
      }
      return {
        output: await sessions.readShellOutput(p.sessionId, p.jobId, {
          ...(p.offset !== undefined && { offset: p.offset }),
          ...(p.maxBytes !== undefined && { maxBytes: p.maxBytes })
        })
      }
    }],
    ['shell.stop', async (params) => {
      const p = params as Partial<{ sessionId: unknown; jobId: unknown }>
      if (typeof p.sessionId !== 'string' || p.sessionId.length === 0 || typeof p.jobId !== 'string' || p.jobId.length === 0) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'shell.stop 需要 { sessionId: string, jobId: string }')
      }
      return { job: await sessions.stopShellJob(p.sessionId, p.jobId) }
    }],
    ['approval.respond', handleApprovalRespond],
    ['question.respond', handleQuestionRespond],
    ['plan.respond', handlePlanRespond],
    ['secret.respond', handleSecretRespond],
    ['session.defaults.get', () => ({ ...sessions.businessConfig.defaults })],
    ['session.defaults.set', params => {
      const parsed = defaultsPatchSchema.safeParse(params)
      if (!parsed.success) throw new ProtocolError(RpcErrorCode.InvalidParams, parsed.error.message)
      const result = sessions.businessConfig.setDefaults(parsed.data)
      notify('session.defaultsChanged', result)
      return result
    }],
    ['inspect.entries', handleInspectEntries],
    ['inspect.entry', handleInspectEntry]]),
    search: handleSessionSearch,
    messages: handleSessionMessages,
    submit: (params: unknown, allowIm3Browser = false, allowBackgroundShell = false, webCallerKind: WebCallerKind = 'restricted') =>
      handleAgentSubmit(params, undefined, false, allowIm3Browser, allowBackgroundShell, webCallerKind),
    continueSession: (params: unknown, desktop = false, webCallerKind: WebCallerKind = 'restricted') =>
      handleSessionContinue(params, desktop, webCallerKind),
    setSelection: (params: unknown, fromDesktop = false) => handleSessionSetSelection(params, fromDesktop)
  }
}
