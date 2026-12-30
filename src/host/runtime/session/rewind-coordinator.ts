/**
 * 对话回退的会话域编排（docs/计划/对话回溯与从历史重新开始.md §4.3）：
 * 忙校验与预约、从转录取回填材料、丢弃活 pi、原子重写转录、派生状态收尾。
 * 文件手术在 kernel/transcript-rewind.ts；本模块只消费它的文件事实。
 *
 * 顺序纪律（owner 小图）：
 *   requireSession + 忙校验 + 置 rewinding（同一同步段，原子）
 *     → 预检（读转录/定位目标/固定保留链/子会话运行检查；失败则什么都没改）
 *     → dispose 活 pi + 清缓存 + 释放扩展 API
 *     → 【唯一提交点】备份原文件 + stage/fsync/rename
 *     → todos/plan/子会话/summary 收尾（尽力语义，失败只记诊断）
 *     → 释放预约 → 广播 session.rewound → 返回快照
 *   pi 已 dispose 而写盘失败时保持惰性装配，下次 submit 从原文件重装配。
 */
import { dirname, join } from 'node:path'
import type { SessionSummary } from '../../../protocol'
import { ProtocolError, RpcErrorCode, type RewindComposerInput } from '../../../protocol'
import type { AttachmentRef, DirectoryRef } from '../../../shared/attachments'
import type { KernelNotifier } from '../../kernel/contract'
import { shutdownPiSession } from '../../kernel/pi-lifecycle'
import { findPiTranscriptFile, readPiTranscript, type AttachmentMessage } from '../../kernel/transcript'
import { commitRewind, planRewind, TranscriptRewindError, type RewindPlan } from '../../kernel/transcript-rewind'
import { isHostInternalMessage } from '../prompts'
import type { DirectoryGrants } from '../attachments/directory-grants'
import type { Session, StreamingState } from './state'

export interface RewindOutcome {
  restore: RewindComposerInput
  summary: SessionSummary
}

interface RewindCoordinatorContext {
  readonly sessions: Map<string, Session>
  readonly requireSession: (sessionId: string) => Session
  readonly streaming: Map<string, StreamingState>
  readonly compacting: Map<string, { operationId: string; stopRequested: boolean }>
  /** 回退预约（与 streaming/compacting 同一忙账本；run-coordinator 与删除/换根也查它） */
  readonly rewinding: Set<string>
  readonly projectBusy: (session: Session) => boolean
  readonly shuttingDown: () => boolean
  readonly transcriptCwd: (session: Session) => string
  readonly hostRoot: string
  readonly directoryGrants?: DirectoryGrants
  readonly releaseExtensionApi: (sessionId: string) => void
  readonly writeSession: (session: Session, deleted?: boolean) => void
  readonly notify: KernelNotifier
  readonly subagents?: {
    readonly discardedChildren: (
      sessionId: string,
      removedCallIds: ReadonlySet<string>
    ) => Array<{ id: string; name: string; active: boolean }>
    readonly onParentRewound: (sessionId: string, removedCallIds: ReadonlySet<string>) => string[]
    readonly onRewindEnded?: (sessionId: string) => void
  }
  readonly shells?: {
    readonly hasActive: (sessionId: string) => boolean
    readonly prepareRewind?: (
      sessionId: string,
      target: {
        removedCallIds: ReadonlySet<string>
        retainedCallIds?: ReadonlySet<string>
        removedShellJobIds?: ReadonlySet<string>
        removedTurnIds?: ReadonlySet<string>
      }
    ) => { rollback: () => void } | undefined
    readonly onParentRewound: (
      sessionId: string,
      target: {
        removedCallIds: ReadonlySet<string>
        retainedCallIds?: ReadonlySet<string>
        removedShellJobIds?: ReadonlySet<string>
        removedTurnIds?: ReadonlySet<string>
      }
    ) => void
    readonly onRewindEnded?: (sessionId: string) => void
  }
  /** 测试注入；缺省走真实转录手术 */
  readonly planTranscript?: (file: string, entryId: string) => RewindPlan
  readonly commitTranscript?: (plan: RewindPlan, options: { backupDir: string }) => { backupPath?: string }
  readonly now?: () => number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** pi 的 user 正文两种形态（字符串 / 文本块数组）；其他角色在这里不适用。 */
function userMessageText(message: AttachmentMessage): string {
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((block) => {
    if (typeof block !== 'object' || block === null) return []
    const typed = block as { type?: unknown; text?: unknown }
    return typed.type === 'text' && typeof typed.text === 'string' ? [typed.text] : []
  }).join('')
}

/** 回填材料：与历史投影的显示文本同优先级；技能/MCP 实体本批只回正文。 */
function restoreInputOf(message: AttachmentMessage): RewindComposerInput {
  const input = message.attachmentInput
  const skill = message.skillInput
  const mcp = message.mcpInput
  const agent = message.agentInput
  if (message.referenceError === true) throw new ProtocolError(RpcErrorCode.InvalidParams, '引用记录未能恢复，无法回填此消息')
  const text = message.referenceInput?.text ?? input?.text ?? skill?.text ?? mcp?.text ?? agent?.text ?? userMessageText(message)
  const attachments: AttachmentRef[] | undefined = input?.attachments.map((ref) => ({ ...ref }))
  const directories: DirectoryRef[] | undefined = input?.directories?.map((ref) => ({ ...ref }))
  return {
    text,
    ...(message.referenceInput !== undefined && { references: message.referenceInput.references }),
    ...(attachments !== undefined && attachments.length > 0 && { attachments }),
    ...(directories !== undefined && directories.length > 0 && { directories }),
    ...(skill?.command !== undefined && { command: skill.command })
  }
}

export class RewindCoordinator {
  constructor(private readonly context: RewindCoordinatorContext) { }

  async rewind(sessionId: string, entryId: string, draftId?: string): Promise<RewindOutcome> {
    const session = this.context.requireSession(sessionId)
    // 同步段内完成忙校验与预约：两个回退/回退与 submit 不可能同时通过。
    if (session.piBuilding !== undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在准备，请稍后再回退')
    }
    if (this.context.streaming.has(sessionId) || this.context.compacting.has(sessionId) || this.context.rewinding.has(sessionId)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话正在回复、压缩或回退中，请等它完成')
    }
    if (this.context.projectBusy(session)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '项目目录正在切换，请稍后再回退')
    }
    if (this.context.shells?.hasActive(sessionId) === true) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话仍有运行中或待清理的后台 Shell 作业，请先停止后再回退')
    }
    this.context.rewinding.add(sessionId)
    try {
      return await this.execute(session, sessionId, entryId, draftId)
    } finally {
      this.context.rewinding.delete(sessionId)
      try { this.context.subagents?.onRewindEnded?.(sessionId) }
      catch (error) { process.stderr.write(`[host] 对话回退结束后的子会话通知路由失败（${sessionId}）: ${messageOf(error)}\n`) }
      try { this.context.shells?.onRewindEnded?.(sessionId) }
      catch (error) { process.stderr.write(`[host] 对话回退结束后的后台作业通知路由失败（${sessionId}）: ${messageOf(error)}\n`) }
    }
  }

  private async execute(session: Session, sessionId: string, entryId: string, draftId?: string): Promise<RewindOutcome> {
    // v1 旧转录还没有 pi 文件，它的 sources 是对不上真实条目的合成锚点；先让它经一次新回合完成迁移。
    if (session.legacyTranscript !== undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '旧会话尚未迁移，请先发送一条消息完成迁移后再回退')
    }
    const cwd = this.context.transcriptCwd(session)
    const file = findPiTranscriptFile(cwd, this.context.hostRoot, sessionId)
    if (file === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '会话还没有可回退的转录')
    let projected: ReturnType<typeof readPiTranscript>
    try {
      projected = readPiTranscript(cwd, this.context.hostRoot, sessionId)
    } catch (error) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `会话转录损坏，无法回退：${messageOf(error)}`)
    }
    if (projected === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '会话转录尚未落盘，无法回退')
    const index = projected.findIndex((message) => message.sourceId === entryId)
    const target = index < 0 ? undefined : projected[index]
    if (target === undefined || target.role !== 'user') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '目标消息已不在当前对话，请重新加载后再试')
    }
    const restore = restoreInputOf(target)
    if (isHostInternalMessage(restore.text) || target.shellOrigin !== undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '宿主内部消息不能作为回退点')
    }
    let plan: RewindPlan
    try {
      plan = (this.context.planTranscript ?? planRewind)(file, entryId)
    } catch (error) {
      if (error instanceof TranscriptRewindError) throw new ProtocolError(RpcErrorCode.InvalidParams, error.message)
      throw error
    }
    const discarded = this.context.subagents?.discardedChildren(sessionId, plan.removedCallIds) ?? []
    const active = discarded.find((child) => child.active)
    if (active !== undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, `子会话「${active.name}」仍在运行或排队，请等它结束再回退`)
    }

    // —— 预检结束，开始改动 ——
    if (session.pi !== undefined) {
      // 先停 pi：内存里的 leaf/messages 不能与新文件共存；失败原文件不动。
      await shutdownPiSession(session.pi)
      session.pi = undefined
    }
    session.systemPrompt = undefined
    session.workspace = undefined
    this.context.releaseExtensionApi(sessionId)
    if (this.context.sessions.get(sessionId) !== session) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话已结束，回退未完成')
    }
    if (this.context.shuttingDown()) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '引擎正在退出，回退未完成')
    }
    const rewindShellTarget = {
      removedCallIds: plan.removedCallIds,
      retainedCallIds: plan.retainedCallIds,
      ...(plan.removedShellJobIds !== undefined && { removedShellJobIds: plan.removedShellJobIds }),
      ...(plan.removedTurnIds !== undefined && { removedTurnIds: plan.removedTurnIds })
    }
    let preparedShellRewind: { rollback: () => void } | undefined
    if (this.context.shells?.prepareRewind !== undefined) {
      try {
        preparedShellRewind = this.context.shells.prepareRewind(sessionId, rewindShellTarget)
      } catch (error) {
        throw new ProtocolError(RpcErrorCode.InvalidRequest, `后台 Shell 待清理状态无法落盘，已取消回退：${messageOf(error)}`)
      }
    }
    try {
      const commit = () => (this.context.commitTranscript ?? commitRewind)(plan, { backupDir: join(dirname(file), '.rewinds', sessionId) })
      if (draftId !== undefined && restore.directories !== undefined && this.context.directoryGrants !== undefined && target.attachmentInput !== undefined) {
        restore.directories = this.context.directoryGrants.restoreToDraft(restore.directories,
          { kind: 'session', sessionId, turnId: target.attachmentInput.inputId }, draftId, directories => { commit(); return directories })
      } else commit()
    } catch (error) {
      preparedShellRewind?.rollback()
      throw new ProtocolError(RpcErrorCode.InvalidRequest, `对话回退失败：${messageOf(error)}`)
    }

    // —— 转录已提交；以下为派生状态，失败只记诊断，不回滚对话 ——
    session.todos = plan.todos
    if (session.plan !== undefined && session.plan.approvedAt >= plan.targetTimestamp) delete session.plan
    session.summary = { ...session.summary, updatedAt: (this.context.now ?? Date.now)() }
    try {
      this.context.writeSession(session)
    } catch (error) {
      process.stderr.write(`[host] 对话回退后的会话摘要落盘失败（${sessionId}）: ${messageOf(error)}\n`)
    }
    if (this.context.subagents !== undefined) {
      try {
        const removed = this.context.subagents.onParentRewound(sessionId, plan.removedCallIds)
        if (removed.length > 0) process.stderr.write(`[host] 对话回退移除了子会话目录记录（${sessionId}）: ${removed.join('、')}\n`)
      } catch (error) {
        const detail = messageOf(error)
        const tag = detail.includes('仍在运行或排队') ? '严重冲突（转录已提交但子会话仍活动）' : '子会话目录清理失败'
        process.stderr.write(`[host] 对话回退后的${tag}（${sessionId}）: ${detail}\n`)
      }
    }
    if (this.context.shells !== undefined) {
      try {
        this.context.shells.onParentRewound(sessionId, rewindShellTarget)
      }
      catch (error) { process.stderr.write(`[host] 对话回退后的后台作业过滤失败（${sessionId}）: ${messageOf(error)}\n`) }
    }
    try {
      this.context.notify('session.rewound', { sessionId })
    } catch (error) {
      process.stderr.write(`[host] 对话回退广播失败（${sessionId}）: ${messageOf(error)}\n`)
    }
    return { restore, summary: { ...session.summary } }
  }
}
