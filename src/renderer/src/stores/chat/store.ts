/**
 * 聊天数据状态：会话列表、会话桶（消息/清单/运行位/挂起面板态）、动作面。
 * 数据源头是引擎事件流（onEngineEvent，翻译层在 events.ts），store 是事件
 * 与 UI 之间的缓冲；初载（load）拉会话列表，选中会话时按需拉历史消息建桶。
 *
 * 运行态分域（2026-11-10，架构审查修复）：running/lastError/truncated/stopping
 * 一律按 sessionId 分桶（同 console store 的分域手法）。此前是全局单例：
 * 会话 A 流式中切到 B 发消息，A 完成会把全局 running 置 false → B 的停止钮
 * 错变发送；反向则 B 的输入框被 A 的 running 锁死；错误/截断文案也会串会话。
 * 组件侧经 selectors.ts 取活动会话视图。stopping 只表示本窗停止请求窗口，
 * lastRunOutcome 独立保存引擎终态；操作错误不改回合结果。
 *
 * 桶化（2026-11-17 会话状态重构 P1，docs/模块/会话与对话.md）：此前 12 个
 * XxxBySession 平行 map，deleteSession 手抄逐项清除、编译器不兜底；现并为
 * 单一 bySession 桶 —— 删会话 = 删一键。对照 zcode 的 workspace 分桶
 * （zcodeSessionStoreTypes.ts:237）；zcode 自认"桶无删除路径"（内存诊断
 * 记账），本处以单键删除从结构上杜绝。
 */
import { beginHistory, cancelHistory, finishHistory } from './hydration'
import { create } from 'zustand'
import type { ChatMessage, PermissionMode, ShellJobSummary, SubmittedSkillRef } from '@/env.d'
import { useHomeStore, type HomeSession } from '@/stores/home'
import { disposeWorkspaceScope } from '@/lib/workspace-runtime'
import { useProjectStore } from '@/stores/project'
import { bindChatDraft, chatDraftId, restoreChatDraftBinding, useAttachmentStore } from '@/stores/attachments'
import { unwrapIpcError } from '@/lib/ipc'
import { activeRunStart, bindCallRows, flattenSegments } from './flatten'
import { createDeltaBatcher } from './delta-batcher'
import { useWorkspaceStore } from '@/stores/workspace'
import { defaultSelection, mergeSelection, waitForSelection } from './selection/state'
import { clearSelectionState } from './selection/actions'
import type { ApprovalItem, ChatState, PendingApproval, RunOutcome, SessionBucket } from './types'
import { clearWorkspaceStatusRevision } from '@/stores/workspace-context'

/** 会话列表旁的草稿存在性查询；辅助请求失败不拖垮会话列表。 */
async function requestDraftSessions(): Promise<string[] | null> {
  try { return await window.cogent.engineRequest('session.drafts', {}) }
  catch { return null }
}

/**
 * 项目级默认权限模式（F6「允许，并切换为」落位）：projectId 直配，否则 cwd
 * 前缀落进某项目 cwds（与引擎 projectByIdOrCwd 同口径）。路径归一 = 小写 +
 * 斜杠统一（renderer 无 node:path；比对语义与引擎 resolve+sep 等价 —— 都只
 * 防 `work` 误配 `work-x`）。未设置/无归属返回 undefined（链上回落全局默认）
 */
export function projectDefaultMode(projectId?: string, cwd?: string): PermissionMode | undefined {
  const projects = useProjectStore.getState().projects
  if (projects.length === 0) return undefined
  const hit =
    projectId !== undefined
      ? projects.find((p) => p.id === projectId)
      : cwd === undefined
        ? undefined
        : projects.find((p) => {
            const normalized = cwd.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
            return p.cwds.some((root) => {
              const r = root.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
              return normalized === r || normalized.startsWith(`${r}/`)
            })
          })
  return hit?.defaultPermissionMode
}

/**
 * 会话桶工厂（对照 zcode createDefaultWorkspaceState）：字段恒全，读写免判
 * 缺省；事件到达未建桶的会话（后台会话广播等）经 `?? emptyBucket()` 落键。
 */
export function emptyBucket(): SessionBucket {
  return {
    owner: {},
    outputs: {},
    outputErrors: {},
    changes: {},
    changeErrors: {},
    messages: [],
    turnOutcomes: {},
    todos: [],
    subagents: [],
    subagentActivity: {},
    runtime: {
      running: false,
      stopping: false,
      stopRequestId: null,
      runRequestId: null,
      lastRunOutcome: null,
      compacting: false,
      truncated: false,
      lastError: null,
      rewinding: false,
      pruned: null,
      contextLive: null
    },
    pendingApprovals: [],
    pendingQuestions: [],
    pendingSecrets: [],
    pendingPlans: [],
    pendingElicitations: []
  }
}

/** 桶内局部更新（读侧兜底建桶）的公共形状：返回整张 bySession 新表。
    store 动作与事件层（events.ts）共用的唯一写入姿势 */
export function patchBucket(
  state: ChatState,
  sessionId: string,
  patch: (bucket: SessionBucket) => SessionBucket
): Pick<ChatState, 'bySession'> {
  const bucket = state.bySession[sessionId] ?? emptyBucket()
  return { bySession: { ...state.bySession, [sessionId]: patch(bucket) } }
}

/** 终态属于最后user定义的显示回合；无输出同样记录，同user续写覆盖其最新结果。 */
export function recordTurnOutcome(bucket: SessionBucket, outcome: RunOutcome): SessionBucket['turnOutcomes'] {
  const user = bucket.messages.findLast((item) => item.type === undefined && item.role === 'user')
  if (user === undefined) return bucket.turnOutcomes
  return { ...bucket.turnOutcomes, [user.id]: outcome }
}

export const messageDeltas = createDeltaBatcher((sessionId, deltas) => {
  useChatStore.setState((state) => patchBucket(state, sessionId, (bucket) => {
    const messages = [...bucket.messages]
    for (const { delta, kind } of deltas) {
      const last = messages.at(-1)
      const thinking = kind === 'thinking'
      // 占位 id 一次分配终身不变（id 换名 = 渲染 key 变 = 正文行重挂）；
      // 「是不是活跃占位」由 placeholder 布尔表达，封段只翻布尔不改 id
      if (last !== undefined && last.type === undefined && last.role === 'assistant' && last.placeholder) {
        messages[messages.length - 1] = thinking
          ? { ...last, thinking: (last.thinking ?? '') + delta }
          : { ...last, content: last.content + delta }
      } else {
        messages.push({ id: crypto.randomUUID(), placeholder: true, role: 'assistant', content: thinking ? '' : delta,
          thinking: thinking ? delta : undefined, timestamp: Date.now() })
      }
    }
    return { ...bucket, messages }
  }))
})

// 历史读取有独立身份；删除/同会话重读后，迟到快照不能重建旧桶。
const historyLoads = new Map<string, symbol>()
const historyTasks = new Map<string, Promise<void>>()
const submissionLocks = new Map<string, symbol>()
function submissionKey(home: HomeSession): string {
  return home.kind === 'chat' ? `chat:${home.chatId}` : `new:${home.draftId ?? 'default'}`
}
const archivedBuckets = new Set<string>()
/** 父会话目录里子会话的桶（过程直播，subagent-stream.ts）：父会话的桶走了它们一并走 */
const childBucketIds = (bucket: SessionBucket | undefined): string[] => bucket?.subagents.map((subagent) => subagent.id) ?? []
function releaseArchivedBuckets(): void {
  const ids = [...archivedBuckets].filter(id => {
    const bucket = useChatStore.getState().bySession[id]
    return bucket === undefined || (!bucket.runtime.running && !bucket.runtime.compacting)
  })
  if (ids.length === 0) return
  const children = ids.flatMap(id => childBucketIds(useChatStore.getState().bySession[id]))
  for (const id of [...ids, ...children]) { archivedBuckets.delete(id); cancelHistory(id); historyLoads.delete(id); messageDeltas.discard(id) }
  useChatStore.setState(state => {
    const bySession = { ...state.bySession }; for (const id of [...ids, ...children]) delete bySession[id]
    return { bySession }
  })
}
/** 整桶删除（子会话过程直播的桶回收用；删会话与归档回收在各自的更新里级联）：在途增量的批一并丢弃 */
export function dropBucket(sessionId: string): void {
  messageDeltas.discard(sessionId)
  useChatStore.setState((state) => {
    if (state.bySession[sessionId] === undefined) return state
    const bySession = { ...state.bySession }
    delete bySession[sessionId]
    return { bySession }
  })
}
export function isChatSubmissionPending(): boolean {
  const home = useHomeStore.getState().session
  return submissionLocks.has(submissionKey(home)) ||
    (home.kind === 'chat' && useChatStore.getState().bySession[home.chatId]?.runtime.running === true)
}
export function invalidateHistories(): void {
  for (const id of historyLoads.keys()) cancelHistory(id)
  historyLoads.clear()
}

/** 回退前取消该会话在途的历史水合：旧快照晚到也不能覆盖回退后的桶。 */
function cancelHistoryLoad(sessionId: string): void {
  const owner = historyLoads.get(sessionId)
  if (owner === undefined) return
  cancelHistory(sessionId, owner)
  historyLoads.delete(sessionId)
}

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  bySession: {},
  loadError: null,
  creationError: null,

  // 初载只拉会话列表，不自动打开历史会话（2026-12 用户定调：进入应用落
  // "新聊天"，历史会话由侧栏/搜索显式进入）。视图态 owner 是 home store，
  // 其初值就是 kind:'new'，这里再 selectSession(sessions[0]) 会抢走首屏。
  // 也不自动建会话：归档是回收站语义，"活跃列表空"有两种含义 —— 首装，或
  // 用户归档了全部会话（合法终态）。原"列表空就建一个"在后者每次重启都复活
  // 一个幽灵"新会话"（用户归档两个会话后重启"还在"的元凶；且 StrictMode 双
  // 挂载下 load 并发跑两遍会各建一个，盘上留下 13ms 双胞胎）。会话只在首条
  // submit 时物化，导航和项目选择不创建空会话。
  // 失败落 loadError（引擎不可用时 App 横幅呈现 + 重试），不再裸抛成
  // unhandled rejection
  load: async () => {
    try {
      const [sessions, draftSessions] = await Promise.all([
        window.cogent.engineRequest('session.list', {}),
        requestDraftSessions()
      ])
      if (draftSessions !== null) useAttachmentStore.getState().setHostDraftSessions(draftSessions)
      set(state => ({ sessions: sessions.map(summary => {
        const current = state.sessions.find(item => item.id === summary.id)
        return current === undefined ? summary : mergeSelection(summary, current)
      }), loadError: null }))
    } catch (error) {
      set({ loadError: error instanceof Error ? error.message : String(error) })
    }
  },

  selectSession: async (sessionId) => {
    messageDeltas.flushAll()
    useHomeStore.getState().openChat(sessionId)
    set({ activeSessionId: sessionId })
    const current = historyTasks.get(sessionId)
    if (current !== undefined) return current
    const task = get().hydrateSession(sessionId)
    historyTasks.set(sessionId, task)
    try { await task } finally { if (historyTasks.get(sessionId) === task) historyTasks.delete(sessionId) }
  },
  hydrateSession: async (sessionId, attempt = 0, refresh = false) => {
    // 按需拉历史建桶（盘上转录已持久化，切换时重拉一次拿最新；本地缓存优化属后续件）。
    // 展平：段化消息里的 toolCalls → 独立工具卡行（与流式期事件路径同一形状）；
    // todos / subagents 字段 = 会话状态浮窗的种子（运行中增量走 todos.updated / subagents.updated）
    if (refresh || !get().bySession[sessionId]?.historyLoaded) {
      const owner = Symbol(sessionId)
      historyLoads.set(sessionId, owner)
      beginHistory(sessionId, owner)
      const { messages, todos, subagents, runtime, interactions, eventWatermark, summary, appliedSelection, desktopDraftId } = await window.cogent.engineRequest('session.messages', { sessionId }).catch((error: unknown) => {
        cancelHistory(sessionId, owner)
        if (historyLoads.get(sessionId) === owner) historyLoads.delete(sessionId)
        throw error
      })
      if (historyLoads.get(sessionId) !== owner) return
      historyLoads.delete(sessionId)
      if (desktopDraftId !== undefined) restoreChatDraftBinding(sessionId, desktopDraftId)
      messageDeltas.discard(sessionId)
      const activeDialogueRetry = runtime?.retries?.find((item) => item.scope !== 'compaction' && (item.status === 'waiting' || item.status === 'retrying'))
      const activeCompactionRetry = runtime?.retries?.find((item) => item.scope === 'compaction' && (item.status === 'waiting' || item.status === 'retrying'))
      const { retries: _ignoredRetries, ...runtimeFields } = runtime ?? {}
      const hydratedCompacting = runtime?.compacting === true || activeCompactionRetry !== undefined
      set((state) => {
        const nextBySession = {
          ...state.bySession,
          [sessionId]: { ...(state.bySession[sessionId] ?? emptyBucket()), historyLoaded: true,
            // 发起调用行按目录种子先绑到子会话（与 subagents.updated 同一手术；运行中的调用在快照里还没有绑定记录）
            messages: bindCallRows(flattenSegments(messages), subagents ?? []).map(item => item.type === undefined && item.role === 'assistant' && item.id === runtime?.activeMessageId ? { ...item, placeholder: true } : item), ...(todos !== undefined && { todos }), ...(subagents !== undefined && { subagents }),
            runtime: {
              ...(state.bySession[sessionId]?.runtime ?? emptyBucket().runtime),
              ...runtimeFields,
              compacting: hydratedCompacting,
              retry: activeDialogueRetry,
              compactionRetry: activeCompactionRetry,
              retryWatermark: {
                dialogue: activeDialogueRetry === undefined
                  ? state.bySession[sessionId]?.runtime.retryWatermark?.dialogue
                  : { itemId: activeDialogueRetry.itemId, operationId: activeDialogueRetry.operationId, revision: activeDialogueRetry.revision },
                compaction: activeCompactionRetry === undefined
                  ? state.bySession[sessionId]?.runtime.retryWatermark?.compaction
                  : { itemId: activeCompactionRetry.itemId, operationId: activeCompactionRetry.operationId, revision: activeCompactionRetry.revision }
              },
              ...(appliedSelection !== undefined && { appliedSelection })
            },
            ...(interactions && { pendingApprovals: interactions.approvals.map(p => ({ ...p, toolKind: p.kind })), pendingQuestions: interactions.questions, pendingSecrets: interactions.secrets ?? [], pendingPlans: interactions.plans, pendingElicitations: interactions.elicitations ?? [] }) }
        }
        return {
          ...(summary !== undefined && { sessions: state.sessions.map(item => item.id === sessionId ? mergeSelection(item, summary) : item) }),
          bySession: nextBySession
        }
      })
      // 重放期间若 session.rewound 把 historyLoaded 翻回 false，finishHistory 之后立即重拉（避免 selectSession 命中在途 task 形成死锁）。
      if (!finishHistory(sessionId, owner, eventWatermark) || get().bySession[sessionId]?.historyLoaded !== true) {
        set(state => patchBucket(state, sessionId, bucket => ({ ...bucket, historyLoaded: false })))
        if (attempt >= 2) throw new Error('会话持续更新，历史暂未加载完整，请重试')
        return get().hydrateSession(sessionId, attempt + 1, true)
      }
      messageDeltas.flush(sessionId)
      const bucket = get().bySession[sessionId]!
      // 产物历史独立水合，不能拖住调用方的openChat/草稿身份切换，造成标题先恢复、发送仍走新聊天。
      void (async () => { try {
        const outputs = await window.cogent.engineRequest('outputs.get', { sessionId })
        set((state) => {
          // 删除/重建会话后，旧历史查询不得复活旧桶；运行时事件比历史快照新时保留事件。
          const current = state.bySession[sessionId]
          if (current === undefined || current.owner !== bucket.owner) return state
          const merged = { ...current.outputs }
          for (const doc of outputs) if ((merged[doc.turnId]?.revision ?? 0) < doc.revision) merged[doc.turnId] = doc
          return patchBucket(state, sessionId, (b) => ({ ...b, outputs: merged }))
        })
      } catch (error) {
        set((state) => state.bySession[sessionId]?.owner !== bucket.owner ? state : patchBucket(state, sessionId, (b) => ({ ...b, outputErrors: { ...b.outputErrors, history: error instanceof Error ? error.message : String(error) } })))
      } })()
      // 本轮改动历史与正文加载解耦，按 revision 单调合并不覆盖运行期实时事件。
      void (async () => { try {
        const changes = await window.cogent.engineRequest('changes.get', { sessionId })
        set((state) => {
          const current = state.bySession[sessionId]
          if (current === undefined || current.owner !== bucket.owner) return state
          const merged = { ...current.changes }
          for (const doc of changes) if ((merged[doc.turnId]?.revision ?? 0) < doc.revision) merged[doc.turnId] = doc
          return patchBucket(state, sessionId, (b) => ({ ...b, changes: merged }))
        })
      } catch (error) {
        set((state) => state.bySession[sessionId]?.owner !== bucket.owner ? state : patchBucket(state, sessionId, (b) => ({ ...b, changeErrors: { ...b.changeErrors, history: error instanceof Error ? error.message : String(error) } })))
      } })()
    }
  },

  createSession: async (params) => {
    // 客户端只提交显式选择（params > 新聊天暂存位）；项目和全局默认由 Host
    // 在创建时求值，避免界面未打开或配置更新时使用旧的本地副本。
    const home = useHomeStore.getState().session
    const permissionMode =
      params?.permissionMode ??
      (home.kind === 'new' ? home.permissionMode : undefined)
    const summary = await window.cogent.engineRequest('session.create', {
      ...params,
      permissionMode,
      // new 态计划开关暂存位（PlanToggle/菜单开关项写入 home store）随物化带上
      planEnabled: params?.planEnabled ?? (home.kind === 'new' ? home.planEnabled : undefined)
    })
    set((state) => ({
      sessions: [mergeSelection(summary, state.sessions.find(session => session.id === summary.id) ?? summary),
        ...state.sessions.filter(session => session.id !== summary.id)],
      ...(useHomeStore.getState().session === home && { activeSessionId: summary.id }),
      // 幂等 create 也可能返回已经收到运行事件/历史的会话，不能清掉原桶。
      bySession: { ...state.bySession, [summary.id]: state.bySession[summary.id] ?? emptyBucket() }
    }))
    return summary.id
  },

  /** 会话级权限切换（「完全访问」按钮）：引擎 beforeToolCall 每次判定读活值，
      运行中切换即生效；摘要同步回列表（按钮态与信息呈现的数据源） */
  setPermission: async (sessionId, mode) => {
    const { summary } = await window.cogent.engineRequest('session.setPermission', { sessionId, mode })
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? mergeSelection(summary, s) : s))
    }))
  },

  /** 等 Host 落盘成功再更新标题；只合并命名字段，避免迟到响应撤回其他摘要变更。 */
  rename: async (sessionId, title) => {
    const { summary } = await window.cogent.engineRequest('session.rename', { sessionId, title })
    set((state) => ({
      sessions: state.sessions.map((s) => s.id === sessionId
        ? { ...s, title: summary.title, titleManual: summary.titleManual } : s)
    }))
  },

  /** 置顶/取消（引擎侧落 pinnedAt 并持久化）；同步更新列表内该会话的摘要 */
  setPinned: async (sessionId, pinned) => {
    const { summary } = await window.cogent.engineRequest('session.setPinned', { sessionId, pinned })
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? mergeSelection(summary, s) : s))
    }))
  },

  /** 归档/恢复（回收站语义）：引擎 session.list 已滤掉归档会话，归档把摘要
      移出本地列表；恢复重拉 session.list 让会话回主栏（2026-11-20 归档撤销
      toast 落地时收进来 —— 此前"由调用方刷新"，撤销处没有自然的刷新时机；
      不走 load()：恢复只刷列表，选中/视图还原由撤销发起方按来源决定）。归档**活动**会话时视图才落 kind:'new'
      （须比对 chatId：侧栏可归档任意后台会话，无条件踢视图会把
      正打开的对话误拉到新聊天着陆页） */
  archive: async (sessionId, archived) => {
    if (archived && !(await disposeWorkspaceScope(sessionId))) throw new Error('聊天仍有未关闭的工作区，请先完成关闭')
    await window.cogent.engineRequest('session.archive', { sessionId, archived })
    if (!archived) {
      archivedBuckets.delete(sessionId)
      const sessions = await window.cogent.engineRequest('session.list', {})
      set(state => ({ sessions: sessions.map(summary => mergeSelection(summary,
        state.sessions.find(item => item.id === summary.id) ?? summary)) }))
      return
    }
    clearSelectionState(sessionId)
    set((state) => ({
      sessions: state.sessions.filter((s) => s.id !== sessionId),
      activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId
    }))
    const home = useHomeStore.getState().session
    if (home.kind === 'chat' && home.chatId === sessionId) {
      useHomeStore.getState().startNewChat()
    }
    archivedBuckets.add(sessionId)
    releaseArchivedBuckets()
  },

  deleteSession: async (sessionId) => {
    if (!(await disposeWorkspaceScope(sessionId))) return
    await window.cogent.engineRequest('session.delete', { sessionId })
    clearWorkspaceStatusRevision(sessionId)
    clearSelectionState(sessionId)
    historyLoads.delete(sessionId)
    cancelHistory(sessionId)
    messageDeltas.discard(sessionId)
    const wasActive = get().activeSessionId === sessionId
    // 它目录里子会话的桶（过程直播）随父会话一并删，在途增量同样作废
    const children = childBucketIds(get().bySession[sessionId])
    for (const child of children) messageDeltas.discard(child)
    set((state) => {
      const bySession = { ...state.bySession }
      // 单键删除：消息/清单/运行位/三类挂起面板态全随桶走 —— 桶化的目的
      // （此前 12 个平行 map 逐项手抄清除，编译器不兜底，漏一项即泄漏）
      delete bySession[sessionId]
      for (const child of children) delete bySession[child]
      return {
        sessions: state.sessions.filter((s) => s.id !== sessionId),
        bySession,
        // 删除活动会话与归档同款落点：视图落"新聊天"（不再自动跳 sessions[0] ——
        // 旧行为不触发 selectSession，目标会话消息未拉取会白屏）
        activeSessionId: wasActive ? null : state.activeSessionId
      }
    })
    const home = useHomeStore.getState().session
    if (wasActive && home.kind === 'chat' && home.chatId === sessionId) {
      useHomeStore.getState().startNewChat()
    }
    await useAttachmentStore.getState().discardChat(sessionId).catch((error: unknown) => {
      set({ loadError: `聊天已删除，但草稿清理失败：${unwrapIpcError(error)}` })
    })
  },

  submit: async (text, model, thinkingLevel, provider, attachments = [], directories = [], skills: SubmittedSkillRef[] = [], command, mcpResources = [], mcpPrompts = [], draftId, target) => {
    return get().submitInput({ text, model, thinkingLevel, provider, attachments, directories, skills, command, mcpResources, mcpPrompts, draftId, target })
  },

  submitInput: async ({ text, model, thinkingLevel, provider, attachments = [], directories = [], skills = [], command, mcpResources = [], mcpPrompts = [], draftId, target, desktop, references }) => {
    // 会话物化条件：**新聊天视图态优先于 activeSessionId**。
    // startNewChat 只翻视图态不清 activeSessionId —— 只看 id 会把"新聊天"里的
    // 首条消息落进残留的旧会话（权限暂存位随之被绕过：新聊天切自主，发消息后
    // 菜单跳回旧会话的 ask）。kind:'new' 强制物化（createSession 消费视图态的
    // projectId 与 permissionMode）；chat 态下 activeSessionId 为 null（空列表
    // 着陆页直发，此前是静默 return 丢消息）才兜底建。
    const home = target ?? useHomeStore.getState().session
    const key = submissionKey(home)
    if (submissionLocks.has(key) || (home.kind === 'chat' && (get().bySession[home.chatId]?.runtime.running === true || get().bySession[home.chatId]?.runtime.rewinding === true))) return false
    const lock = Symbol('submit')
    submissionLocks.set(key, lock)
    const release = (): void => { if (submissionLocks.get(key) === lock) submissionLocks.delete(key) }
    try {
    const savingSelection = waitForSelection(home)
    if (savingSelection !== undefined) await savingSelection
    const initialSelection = home.kind === 'new' ? defaultSelection() : undefined
    let sessionId = home.kind === 'new' ? null : home.chatId
    if (sessionId === null) {
      try {
        sessionId = await get().createSession(home.kind === 'new' ? {
          selection: initialSelection,
          draftId: home.draftId ?? 'default',
          permissionMode: home.permissionMode,
          planEnabled: home.planEnabled,
          ...(home.projectId !== undefined && { projectId: home.projectId })
        } : undefined)
        // create 的持久回执可能来自重连前：先只读水合，不能把已有会话当空会话重发首条。
        await get().hydrateSession(sessionId)
        const created = get().sessions.find(session => session.id === sessionId)
        const bucket = get().bySession[sessionId]
        if (created === undefined || bucket === undefined) return false // 水合期间已删除，不复活旧草稿。
        if (desktop !== undefined && home.kind === 'new' && created.projectId === home.projectId) {
          bindChatDraft(sessionId, draftId ?? `new-${home.draftId ?? 'default'}`)
          clearWorkspaceStatusRevision(home.draftId !== undefined ? `draft:${home.draftId}` : 'draft:default')
          useHomeStore.getState().finishNewChat(home.draftId ?? 'default', sessionId)
        }
        if (bucket.messages.some(message => message.type === undefined && message.role === 'user') ||
          (home.kind === 'new' && created.projectId !== home.projectId)) {
          bindChatDraft(sessionId, draftId ?? `new-${home.kind === 'new' ? home.draftId ?? 'default' : 'default'}`)
          if (home.kind === 'new') useHomeStore.getState().finishNewChat(home.draftId ?? 'default', sessionId)
          const visible = useHomeStore.getState().session
          if (visible.kind === 'chat' && visible.chatId === sessionId) set({ activeSessionId: sessionId })
          // 已接纳的旧输入与当前编辑内容未必相同，保留草稿供用户在原聊天中核对。
          return false
        }
      } catch (error) {
        // 创建或首发对账失败，错误由输入所在的视图交给全局 toast。
        if (useHomeStore.getState().session === home) set({ creationError: { message: unwrapIpcError(error) } })
        throw error
      }
    }
    if (home.kind === 'chat' && !get().bySession[sessionId]?.historyLoaded) await get().hydrateSession(sessionId)
    const workspaceContext = window.cogent.workspaceContext
    if (workspaceContext !== undefined && desktop?.beforeDispatch !== undefined) {
      const parent = get().bySession[sessionId]?.owner
      if (parent === undefined) return false
      await desktop.beforeDispatch(sessionId)
      const current = get().bySession[sessionId]
      if (current?.owner !== parent || current.runtime.running) {
        desktop.onRejected?.()
        return false
      }
    }
    const expectedSelectionRevision = get().sessions.find(item => item.id === sessionId)?.selectionRevision
    messageDeltas.flush(sessionId)
    const runRequestId = lock
    // 乐观上屏用户消息；assistant 回复由引擎事件流驱动
    const userMessage: ChatMessage = {
      id: desktop?.inputId ?? `u-${crypto.randomUUID()}`,
      role: 'user',
      content: text,
      ...(references !== undefined && { references }),
      ...(attachments.length > 0 && { attachments }),
      ...(directories.length > 0 && { directories }),
      ...(skills.length > 0 && { skills }),
      ...(command !== undefined && { command }),
      timestamp: Date.now()
    }
    set((state) =>
      patchBucket(state, sessionId, (bucket) => ({
        ...bucket,
        messages: [...bucket.messages, userMessage],
        runtime: {
          ...bucket.runtime,
          running: true,
          // 新 run 消费上次结果与停止请求身份，旧 IPC 回调不能再回写这一轮。
          stopping: false,
          stopRequestId: null,
          runRequestId,
          lastRunOutcome: null,
          lastError: null,
          truncated: false
        }
      }))
    )
    // 同一 inputId 的 run.started 是接纳事实；即使随后断链/终态清理，也不能回滚成未提交。
    const owner = get().bySession[sessionId]!.owner
    const receipt = { accepted: false }
    // 已由桶的运行预约接管；旧 IPC 尚未返回也不能挡住已终态后的新一轮。
    if (home.kind === 'chat') release()
    const stopObserving = useChatStore.subscribe(state => {
      const bucket = state.bySession[sessionId]
      if (bucket?.owner === owner && bucket.runtime.turnId === userMessage.id) receipt.accepted = true
    })
    // provider 随 model 下发：同名模型被多家目录收录（azure 也收录 deepseek-v4-pro），
    // 只传 id 引擎全局查找有歧义（详见 protocol AgentSubmitParams.provider 注释）
    let dispatchedDesktop = false
    try {
      const input = {
        ...(model === undefined && { expectedSelectionRevision }),
        sessionId,
        text,
        model,
        thinkingLevel,
        provider,
        ...(attachments.length > 0 && { attachmentIds: attachments.map((a) => a.id) }),
        inputId: userMessage.id,
        ...(references !== undefined && { references }),
        ...(draftId !== undefined && { draftId }),
        ...(directories.length > 0 && { directories }),
        ...(skills.length > 0 && { skills }),
        ...(command !== undefined && { command }),
        ...(mcpResources.length > 0 && { mcpResources }),
        ...(mcpPrompts.length > 0 && { mcpPrompts })
      }
      if (desktop === undefined || workspaceContext === undefined) {
        await window.cogent.engineRequest('agent.submit', input)
      } else {
        dispatchedDesktop = true
        await workspaceContext.submit({
          input,
          ...(desktop.snapshot !== undefined && { snapshot: desktop.snapshot })
        })
      }
    } catch (error) {
      if (dispatchedDesktop && desktop !== undefined && !receipt.accepted && workspaceContext !== undefined) {
        const result = await workspaceContext.submission({ sessionId, inputId: userMessage.id })
          .catch(() => ({ status: 'unknown' as const }))
        receipt.accepted ||= result.status === 'accepted'
        if (!receipt.accepted && result.status === 'missing') desktop.onRejected?.()
      }
      if (!receipt.accepted || get().bySession[sessionId]?.owner !== owner) {
        // IPC回包晚于终态/新run/删桶时，旧请求没有队列、消息或输入区的回写权。
        if (get().bySession[sessionId]?.runtime.runRequestId !== runRequestId) return false
        messageDeltas.discard(sessionId)
        // 未观察到接纳且请求被拒时，自行收尾预约并撤回乐观消息，保留输入供重试。
        useChatStore.setState((state) =>
          patchBucket(state, sessionId, (bucket) => ({
            ...bucket,
            messages: bucket.messages.filter((message) => message.id !== userMessage.id),
            runtime: {
              ...bucket.runtime,
              running: false,
              stopping: false,
              stopRequestId: null,
              runRequestId: null,
              lastRunOutcome: 'failed',
              lastError: unwrapIpcError(error)
            }
          }))
        )
        throw error
      }
    } finally {
      stopObserving()
    }
    if (get().bySession[sessionId]?.owner !== owner) return false
    if (directories.length > 0) set(state => {
      const bucket = state.bySession[sessionId]
      if (bucket === undefined || !bucket.messages.some(message => message.id === userMessage.id)) return state
      return patchBucket(state, sessionId, current => ({ ...current,
        messages: current.messages.map(message => message.id === userMessage.id ? { ...message,
          directories: directories.map(ref => ({ ...ref, owner: { kind: 'session' as const, sessionId, turnId: userMessage.id } })) } : message)
      }))
    })
    return sessionId
    } finally { release() }
  },

  abort: async () => {
    const sessionId = get().activeSessionId
    if (sessionId === null) return
    messageDeltas.flush(sessionId)
    // 终态已经到达时不再产生停止请求；手动压缩同样走 agent.abort，最终结果由事件给出。
    const runtime = get().bySession[sessionId]?.runtime
    if (runtime?.running !== true && runtime?.compacting !== true) return
    const stopRequestId = Symbol('abort')
    set((state) =>
      patchBucket(state, sessionId, (bucket) => ({
        ...bucket,
        runtime: { ...bucket.runtime, stopping: true, stopRequestId }
      }))
    )
    // IPC 是外部边界：拒绝只收本次操作，run 继续等待权威终态。身份随终态、
    // 新 run 或删桶失效，晚到响应不能覆盖新运行，也不能把删掉的桶补回来。
    const settleRequest = (error: string | null): void => {
      set((state) => {
        const bucket = state.bySession[sessionId]
        if (bucket === undefined || bucket.runtime.stopRequestId !== stopRequestId) return state
        return patchBucket(state, sessionId, () => ({
          ...bucket,
          runtime: {
            ...bucket.runtime,
            stopping: false,
            stopRequestId: null,
            lastError: error === null ? bucket.runtime.lastError : error
          }
        }))
      })
    }
    try {
      const { aborted } = await window.cogent.engineRequest('agent.abort', { sessionId })
      if (!aborted) settleRequest(null)
    } catch (error) {
      settleRequest(unwrapIpcError(error))
    }
  },

  rewind: async (sessionId, entryId) => {
    const bucket = get().bySession[sessionId]
    if (bucket === undefined || bucket.runtime.rewinding) throw new Error('会话正在回退对话，请稍后重试')
    cancelHistoryLoad(sessionId)
    messageDeltas.flush(sessionId)
    set((state) => patchBucket(state, sessionId, (b) => ({ ...b, runtime: { ...b.runtime, rewinding: true } })))
    try {
      const result = await window.cogent.engineRequest('session.rewind', { sessionId, entryId,
        ...(window.cogent.workspaceContext !== undefined && { draftId: chatDraftId(sessionId) }) })
      const shellGenBefore = get().bySession[sessionId]?.shellConnectionGen ?? 0
      let nextShellJobs: ShellJobSummary[] = []
      let fetchedShellJobs = false
      try {
        const shellList = await window.cogent.engineRequest('shell.list', { sessionId }) as { jobs?: ShellJobSummary[] } | undefined
        if (Array.isArray(shellList?.jobs)) {
          nextShellJobs = shellList.jobs
          fetchedShellJobs = true
        }
      } catch {
        nextShellJobs = []
      }
      const shellGenChanged = (get().bySession[sessionId]?.shellConnectionGen ?? 0) !== shellGenBefore
      const survivingShellJobs = shellGenChanged ? new Set<string>() : new Set(nextShellJobs.map((job) => job.jobId))
      messageDeltas.discard(sessionId)
      const survivingTurnIds = new Set<string>()
      const messages = bindCallRows(flattenSegments(result.messages), result.subagents ?? [])
      for (const item of messages) {
        if (item.type === undefined && item.turnId !== undefined) survivingTurnIds.add(item.turnId)
        if (item.type === undefined && item.role === 'user') survivingTurnIds.add(item.id)
      }
      const nextSubagents = result.subagents ?? []
      const survivingSubagents = new Set(nextSubagents.map((subagent) => subagent.id))
      const removedChildren: string[] = []
      set((state) => {
        const current = state.bySession[sessionId]
        if (current === undefined) return state
        for (const childId of childBucketIds(current)) {
          if (!survivingSubagents.has(childId)) {
            messageDeltas.discard(childId)
            removedChildren.push(childId)
          }
        }
        const pickSurviving = <T,>(record: Record<string, T>): Record<string, T> =>
          Object.fromEntries(Object.entries(record).filter(([key]) => survivingTurnIds.has(key)))
        // 轮换 owner 使回退前在途的 outputs.get / changes.get 与提交确认失效，并清掉已回退回合的产物/改动与孤立子会话桶。
        const runtime = { ...emptyBucket().runtime, ...result.runtime, rewinding: false,
          ...(result.appliedSelection !== undefined && { appliedSelection: result.appliedSelection }) }
        const bySession = { ...state.bySession }
        for (const childId of removedChildren) delete bySession[childId]
        bySession[sessionId] = {
          ...current,
          owner: {},
          outputs: pickSurviving(current.outputs),
          outputErrors: pickSurviving(current.outputErrors),
          changes: pickSurviving(current.changes),
          changeErrors: pickSurviving(current.changeErrors),
          historyLoaded: true,
          messages,
          todos: result.todos ?? [],
          subagents: nextSubagents,
          subagentActivity: {},
          shellJobs: shellGenChanged ? current.shellJobs : (fetchedShellJobs ? nextShellJobs : []),
          shellJobSeq: {},
          shellEventSeq: (current.shellEventSeq ?? 0) + 1,
          shellConnectionGen: (current.shellConnectionGen ?? 0) + 1,
          turnOutcomes: {},
          runtime,
          pendingApprovals: result.interactions?.approvals.map((p) => ({ ...p, toolKind: p.kind })) ?? [],
          pendingQuestions: result.interactions?.questions ?? [],
          pendingSecrets: result.interactions?.secrets ?? [],
          pendingPlans: result.interactions?.plans ?? [],
          pendingElicitations: result.interactions?.elicitations ?? []
        }
        return {
          bySession,
          ...(result.summary !== undefined && {
            sessions: state.sessions.map((item) => item.id === sessionId ? mergeSelection(result.summary!, item) : item)
          })
        }
      })
      const orphanedTabIds: string[] = []
      for (const scope of Object.values(useWorkspaceStore.getState().scopes)) {
        for (const tab of scope.tabs) {
          if (tab.kind === 'diff' && tab.sessionId === sessionId && !survivingTurnIds.has(tab.turnId)) {
            orphanedTabIds.push(tab.id)
          } else if (tab.kind === 'subagent' && tab.sessionId === sessionId && !survivingSubagents.has(tab.subagentId)) {
            orphanedTabIds.push(tab.id)
          } else if (tab.kind === 'shell' && tab.sessionId === sessionId && !survivingShellJobs.has(tab.jobId)) {
            orphanedTabIds.push(tab.id)
          }
        }
      }
      if (orphanedTabIds.length > 0) useWorkspaceStore.getState().removeMany(orphanedTabIds, false)
      useWorkspaceStore.setState((ws) => {
        const filtered = ws.recent.filter((tab) => !(tab.kind === 'shell' && tab.sessionId === sessionId && !survivingShellJobs.has(tab.jobId)))
        return filtered.length === ws.recent.length ? ws : { recent: filtered }
      })
      return result.restore
    } catch (error) {
      set((state) => state.bySession[sessionId] === undefined ? state
        : patchBucket(state, sessionId, (b) => ({ ...b, runtime: { ...b.runtime, rewinding: false } })))
      throw error
    }
  },

  continueGeneration: async () => {
    const sessionId = get().activeSessionId
    if (sessionId === null) return
    try {
      const savingSelection = waitForSelection({ kind: 'chat', chatId: sessionId })
      if (savingSelection !== undefined) await savingSelection
    }
    catch { return }
    messageDeltas.flush(sessionId)
    const runRequestId = Symbol('continue')
    // 运行位由本地动作持有（chat 不处理 run.started）；无用户泡 —— 续写
    // 指令由引擎注入并在投影层并入相邻段，这里不往列表里塞任何东西
    set((state) =>
      patchBucket(state, sessionId, (bucket) => ({
        ...bucket,
        runtime: {
          ...bucket.runtime,
          running: true,
          stopping: false,
          stopRequestId: null,
          runRequestId,
          lastRunOutcome: null,
          lastError: null,
          truncated: false
        }
      }))
    )
    try {
      await window.cogent.engineRequest('session.continue', { sessionId })
    } catch (error) {
      if (get().bySession[sessionId]?.runtime.runRequestId !== runRequestId) return
      messageDeltas.discard(sessionId)
      // 引擎侧拒绝（忙/末条非截断）或边界失败：回落运行态，错误落会话错误条
      useChatStore.setState((state) =>
        patchBucket(state, sessionId, (bucket) => ({
          ...bucket,
          turnOutcomes: recordTurnOutcome(bucket, 'failed'),
          runtime: {
            ...bucket.runtime,
            running: false,
            stopping: false,
            stopRequestId: null,
            runRequestId: null,
            lastRunOutcome: 'failed',
            lastError: unwrapIpcError(error)
          }
        }))
      )
    }
  },

  compactNow: async (instructions) => {
    const sessionId = get().activeSessionId
    if (sessionId === null) return
    const trimmed = instructions?.trim()
    try {
      await waitForSelection({ kind: 'chat', chatId: sessionId })
      await window.cogent.engineRequest('session.compact', {
        sessionId,
        ...(trimmed !== undefined && trimmed.length > 0 && { instructions: trimmed })
      })
      // 成功的折叠条/回落走既有 compaction 事件路径（completed 做列表手术）
    } catch (error) {
      // 无可压缩/引擎拒绝：手动动作要明确结果 —— 落会话错误条
      useChatStore.setState((state) => {
        // 准备链可能在会话删除后才拒绝；操作错误不能把已删桶重新建出来。
        const bucket = state.bySession[sessionId]
        if (bucket === undefined) return state
        return patchBucket(state, sessionId, () => ({
          ...bucket,
          runtime: { ...bucket.runtime, lastError: unwrapIpcError(error) }
        }))
      })
    }
  },

  respondApproval: async (requestId, approved, options) => {
    messageDeltas.flushAll()
    // 乐观收面板 + 落痕迹行：requestId 全局唯一但不知落在哪个会话（多窗口广播
    // 下非活动窗口也可能裁决），全表线性扫 —— 审批是人手点击级低频路径。
    // 痕迹行插到对应工具卡**之前**（时序：先裁决、后执行 —— 卡虽因
    // tool_execution_start 先行而早就在列表里，但叙述上「已允许 → 完成」才不
    // 颠倒因果；与 run.completed 终态重锚同方向）；配不上（理论缺卡）退末尾
    useChatStore.setState((state) => {
      const bySession = { ...state.bySession }
      let settled: PendingApproval | undefined
      let sessionId: string | undefined
      // 目标桶随扫描捕获（Partial 索引读回是 T | undefined，循环里刚写入的事
      // 实 TS 关联不上 —— 持引用比回查再判省一次设防）
      let target: SessionBucket | undefined
      // Object.entries 对 Partial 的值类型掺 undefined（键在场值必在，TS 的已知盲区），
      // 断言收窄（同 flatten.replaceRunTerminal 的 keptCompaction 手法）；
      // respondQuestion/respondPlan 同款扫描共用此形状
      for (const [sid, bucket] of Object.entries(bySession) as Array<[string, SessionBucket]>) {
        const hit = bucket.pendingApprovals.find((p) => p.requestId === requestId)
        if (hit !== undefined) {
          sessionId = sid
          settled = hit
          target = { ...bucket, pendingApprovals: bucket.pendingApprovals.filter((p) => p.requestId !== requestId) }
          bySession[sid] = target
          break
        }
      }
      if (sessionId !== undefined && settled !== undefined && target !== undefined) {
        // status 用带注解中间变量锚定字面量联合（同 tool.completed 手法）：
        // spread 字面量不参与上下文类型，直接内联会被展宽成 string
        const status: ApprovalItem['status'] = approved ? 'approved' : 'denied'
        const trace: ApprovalItem = { ...settled, id: requestId, type: 'approval', status }
        // 仅在当前运行内（最后一条 user 之后）从尾部匹配审批对应工具卡，避免跨轮次复用 callId 插到上一轮。
        const list = [...target.messages]
        const start = activeRunStart(list)
        let at = -1
        for (let i = list.length - 1; i >= start; i--) {
          const m = list[i]
          if (m.type === 'tool' && (settled.callId !== undefined
            ? m.id === settled.callId && m.status === 'running'
            : m.status === 'running' && m.name === settled.toolName && m.summary === settled.summary)) {
            at = i
            break
          }
        }
        if (at < 0 && settled.callId !== undefined) {
          for (let i = list.length - 1; i >= start; i--) {
            const m = list[i]
            if (m.type === 'tool' && m.id === settled.callId) {
              at = i
              break
            }
          }
        }
        list.splice(at >= 0 ? at : list.length, 0, trace)
        bySession[sessionId] = { ...target, messages: list }
      }
      return { bySession }
    })
    // renderer→引擎边界（合法设防位）：引擎拒识 requestId（中止竞态收口在前 /
    // 重复点击）时抛 InvalidParams —— 痕迹行不回滚，终局以 run 终态事件为准。
    // switchMode 场景引擎带回切换后的会话摘要 → 同步列表里的模式标记
    const result = await window.cogent.respondApproval(requestId, approved, options).catch(() => undefined)
    if (result?.summary !== undefined) {
      const summary = result.summary
      useChatStore.setState((state) => ({
        sessions: state.sessions.map((s) => (s.id === summary.id ? mergeSelection(summary, s) : s))
      }))
    }
  },

  /** 回答挂起中的 ask_user（交互座 4c-2）：先本地清挂起（乐观，engine 拒识
      requestId = 中止竞态在前，终局以 run 终态事件为准），再走专属通道 */
  respondQuestion: async (requestId, answers) => {
    useChatStore.setState((state) => {
      const bySession = { ...state.bySession }
      for (const [sid, bucket] of Object.entries(bySession) as Array<[string, SessionBucket]>) {
        if (bucket.pendingQuestions.some((p) => p.requestId === requestId)) {
          bySession[sid] = { ...bucket, pendingQuestions: bucket.pendingQuestions.filter((p) => p.requestId !== requestId) }
          break
        }
      }
      return { bySession }
    })
    await window.cogent.respondQuestion(requestId, answers).catch(() => undefined)
  },

  /** 保存/拒绝挂起中的私密凭据卡：IPC 成功后移除本地挂起；失败抛出由卡片保留输入并显示错误 */
  respondSecret: async (requestId, answer) => {
    await window.cogent.respondSecret(requestId, answer)
    useChatStore.setState((state) => {
      const bySession = { ...state.bySession }
      for (const [sid, bucket] of Object.entries(bySession) as Array<[string, SessionBucket]>) {
        if (!bucket.pendingSecrets.some((p) => p.requestId === requestId)) continue
        bySession[sid] = { ...bucket, pendingSecrets: bucket.pendingSecrets.filter((p) => p.requestId !== requestId) }
        break
      }
      return { bySession }
    })
  },

  /** 计划模式开关（正交开关）：与 setPermission 同款 —— 引擎判定读活值，
      运行中切换即生效；摘要经 session.summaryChanged 广播回列表（RPC 返回值
      同步一份，双路幂等） */
  setPlanMode: async (sessionId, enabled) => {
    const { summary } = await window.cogent.engineRequest('session.setPlanMode', { sessionId, enabled })
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? mergeSelection(summary, s) : s))
    }))
  },

  /** 裁决挂起中的 submit_plan（交互座 4c-3）：先本地清挂起（同 respondQuestion
      乐观语义）；批准后引擎关计划开关并带回摘要 → 同步列表 */
  respondPlan: async (requestId, approved, options) => {
    useChatStore.setState((state) => {
      const bySession = { ...state.bySession }
      for (const [sid, bucket] of Object.entries(bySession) as Array<[string, SessionBucket]>) {
        if (bucket.pendingPlans.some((p) => p.requestId === requestId)) {
          bySession[sid] = { ...bucket, pendingPlans: bucket.pendingPlans.filter((p) => p.requestId !== requestId) }
          break
        }
      }
      return { bySession }
    })
    const result = await window.cogent
      .respondPlan(requestId, approved, options)
      .catch(() => undefined)
    if (result?.summary !== undefined) {
      const summary = result.summary
      useChatStore.setState((state) => ({
        sessions: state.sessions.map((s) => (s.id === summary.id ? mergeSelection(summary, s) : s))
      }))
    }
  }
}))

// 整桶替换、清空和外部快照写入是失效边界；常规事件先 flush，故这里不会吞在途增量。
// 订阅只随模块/store 存活，无 timer；App 的 bind 清理负责队列排空。
useChatStore.subscribe((state, previous) => {
  messageDeltas.discardChanged((sessionId) =>
    state.bySession[sessionId]?.messages !== previous.bySession[sessionId]?.messages
  )
  releaseArchivedBuckets()
})

// HomeSession拥有用户选择；chat中的活动ID是给高频选择器使用的投影，不再由异步水合重新导航。
useHomeStore.subscribe(state => {
  const id = state.session.kind === 'chat' ? state.session.chatId : null
  if (useChatStore.getState().activeSessionId !== id) { messageDeltas.flushAll(); useChatStore.setState({ activeSessionId: id }) }
})
