/** 会话选择 owner：短事务先落盘再发布；执行快照与下一次选择独立。 */
import { getSupportedThinkingLevels, type Api, type Model, type MutableModels } from '@earendil-works/pi-ai'
import type { AgentSession, ModelRuntime } from '@earendil-works/pi-coding-agent'
import { ProtocolError, RpcErrorCode, type AppliedSessionSelection, type SessionSelection, type SessionSummary, type ThinkingLevelWithOff } from '../../../../protocol'
import { copySelection, nearestThinkingLevel, sameSelection } from '../../../../shared/models/selection'
import type { KernelNotifier } from '../../../kernel/contract'
import { findPiTranscriptFile, readSessionBranch } from '../../../kernel/transcript'
import type { CredentialRegistry } from '../../credentials'
import { piTriggerRatio } from '../../compaction'
import { DEFAULT_MODEL, DEFAULT_PROVIDER, type Session } from '../state'
import { selectionFromBranch, selectionFromMessages } from './history'

interface SelectionContext {
  readonly models: MutableModels
  readonly modelRuntime: ModelRuntime
  readonly credentials: CredentialRegistry
  readonly transcriptCwd: (session: Session) => string
  readonly hostRoot: string
  readonly writeSession: (session: Session) => void
  readonly notify: KernelNotifier
}

export class SessionSelectionService {
  constructor(private readonly context: SelectionContext) {}

  validate(selection: SessionSelection): Model<Api> {
    const { provider, id } = selection.model
    const model = this.context.models.getModel(provider, id)
    if (model === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, `模型不存在或已禁用：${provider}/${id}，请选择模型`)
    if (!this.context.credentials.has(provider) && !this.context.modelRuntime.hasConfiguredAuth(provider)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, `模型 ${provider}/${id} 未配置凭据，请先配置凭据`)
    }
    const levels = getSupportedThinkingLevels(model)
    if (!levels.includes(selection.thinkingLevel)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `模型 ${id} 不支持思考档 ${selection.thinkingLevel}；可用档位：${levels.join(', ')}`)
    }
    return model
  }

  assertRevision(session: Session, expected?: number): void {
    if (expected !== undefined && expected !== (session.summary.selectionRevision ?? 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidRequest, '会话模型选择已更新，请刷新后重试')
    }
  }

  set(session: Session, selection: SessionSelection, expected?: number): SessionSummary {
    this.assertRevision(session, expected)
    this.validate(selection)
    return this.commit(session, selection)
  }

  /** 同步提交点；失败不修改活摘要、不发广播，不使用尽力 persist。 */
  private commit(session: Session, selection: SessionSelection | undefined): SessionSummary {
    if ((session.summary.selectionRevision ?? 0) > 0 && sameSelection(session.summary.selection, selection)) return { ...session.summary }
    const summary: SessionSummary = { ...session.summary,
      ...(selection !== undefined && { selection: copySelection(selection) }),
      selectionRevision: (session.summary.selectionRevision ?? 0) + 1 }
    this.context.writeSession({ ...session, summary })
    session.summary = summary
    this.context.notify('session.summaryChanged', { summary: { ...summary } })
    return { ...summary }
  }

  private history(session: Session) {
    if (session.pi !== undefined) {
      const branch = session.pi.sessionManager.getBranch()
      return { selection: selectionFromBranch(branch), hasMessages: branch.some(entry => entry.type === 'message') }
    }
    if (session.legacyTranscript !== undefined) {
      return { selection: selectionFromMessages(session.legacyTranscript), hasMessages: session.legacyTranscript.length > 0 }
    }
    const cwd = this.context.transcriptCwd(session)
    const file = findPiTranscriptFile(cwd, this.context.hostRoot, session.summary.id)
    if (file === undefined) return { selection: undefined, hasMessages: false }
    const branch = readSessionBranch(file, cwd, session.summary.id)
    return { selection: selectionFromBranch(branch), hasMessages: branch.some(entry => entry.type === 'message') }
  }

  ensure(session: Session): SessionSummary {
    if ((session.summary.selectionRevision ?? 0) > 0) return { ...session.summary }
    return this.commit(session, session.summary.selection ?? this.history(session).selection)
  }

  /** 兼容旧客户端的稀疏参数；返回完整候选，真正接纳输入前再提交。 */
  resolve(session: Session, modelId?: string, thinkingLevel?: string, provider?: string): SessionSelection {
    this.ensure(session)
    const previous = session.summary.selection
    let model = previous?.model
    if (modelId !== undefined && modelId.length > 0) {
      if (provider !== undefined) model = { provider, id: modelId }
      else {
        const inherited = previous === undefined ? undefined : this.context.models.getModel(previous.model.provider, modelId)
        const preferred = inherited ?? this.context.models.getModel(DEFAULT_PROVIDER, modelId)
        const matches = preferred === undefined ? this.context.models.getModels().filter(candidate => candidate.id === modelId) : [preferred]
        if (matches.length !== 1) throw new ProtocolError(RpcErrorCode.InvalidParams, `模型 ${modelId} 不存在或供应商不明确，请指定 provider`)
        model = { provider: matches[0].provider, id: matches[0].id }
      }
    }
    if (model === undefined) {
      if (this.history(session).hasMessages) throw new ProtocolError(RpcErrorCode.InvalidRequest, '无法从历史恢复模型，请先选择模型')
      model = { provider: DEFAULT_PROVIDER, id: DEFAULT_MODEL }
    }
    let level = thinkingLevel as ThinkingLevelWithOff | undefined
    if (level === undefined) {
      level = previous?.thinkingLevel ?? 'off'
      if (modelId !== undefined) {
        const target = this.context.models.getModel(model.provider, model.id)
        if (target !== undefined) level = nearestThinkingLevel(level, getSupportedThinkingLevels(target))
      }
    }
    const selection = { model: { ...model }, thinkingLevel: level }
    this.validate(selection)
    return selection
  }

  accept(session: Session, selection: SessionSelection): void { this.commit(session, selection) }

  applied(session: Session): AppliedSessionSelection | undefined {
    if (session.appliedSelection !== undefined) return session.appliedSelection
    const selection = this.history(session).selection
    if (selection === undefined) return undefined
    return this.describe(selection, this.context.models.getModel(selection.model.provider, selection.model.id))
  }

  private describe(selection: SessionSelection, model?: Model<Api>): AppliedSessionSelection {
    const ratio = model === undefined ? 0.8 : piTriggerRatio(model.contextWindow)
    return { selection: copySelection(selection), contextWindow: model?.contextWindow ?? null,
      compactionThresholdRatio: Number.isFinite(ratio) ? ratio : 0.8 }
  }

  /** 调用方在每个 await 后核 owner；已失效时不再继续改状态或广播。 */
  async apply(session: Session, pi: AgentSession, selection: SessionSelection, owns: () => boolean, runId?: string): Promise<void> {
    const model = this.validate(selection)
    const current = pi.model
    if (current === undefined || current.id !== model.id || current.provider !== model.provider) {
      await pi.setModel(model)
      if (!owns()) return
    } else pi.agent.state.model = model
    pi.agent.thinkingBudgets = model.thinkingBudgets
    if (pi.thinkingLevel !== selection.thinkingLevel) pi.setThinkingLevel(selection.thinkingLevel)
    if (pi.thinkingLevel !== selection.thinkingLevel) throw new Error('模型思考档应用结果与保存的选择不一致')
    const appliedSelection = this.describe(selection, model)
    session.appliedSelection = appliedSelection
    this.context.notify('session.selectionApplied', { sessionId: session.summary.id, ...(runId !== undefined && { runId }), appliedSelection })
  }
}
