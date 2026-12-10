/** 显式点选的全局顺序：会话提交 → 默认保存；失败不阻断后面的动作。 */
import { create } from 'zustand'
import { toast } from 'sonner'
import type { SessionSummary } from '@/env.d'
import type { HomeSession } from '@/stores/home'
import { findActiveModel, useEngineStore } from '@/stores/engine'
import { unwrapIpcError } from '@/lib/ipc'
import { copySelection, type SessionSelection } from '@shared/models/selection'
import { useChatStore } from '../store'

type SelectionAction = { promise: Promise<void>; selection: SessionSelection; revision?: number }
let tail: Promise<void> = Promise.resolve()
let epoch = 0
const actions = new Map<string, SelectionAction>()
export const useSelectionActions = create<{ pending: Partial<Record<string, SessionSelection>>; errors: Partial<Record<string, string>> }>(() => ({ pending: {}, errors: {} }))
export const selectionKey = (target: HomeSession): string => target.kind === 'chat' ? `chat:${target.chatId}` : `new:${target.draftId ?? 'default'}`

export function defaultSelection(): SessionSelection | undefined {
  const engine = useEngineStore.getState()
  const provider = engine.defaultProviderId ?? findActiveModel(engine.models, engine.keyConfigured, engine.defaultModelId, null)?.provider
  return provider === undefined || engine.defaultModelId.length === 0 ? undefined
    : { model: { id: engine.defaultModelId, provider }, thinkingLevel: engine.defaultThinkingLevel }
}

export function targetSelection(target: HomeSession): SessionSelection | undefined {
  return target.kind === 'new' ? defaultSelection() : useChatStore.getState().sessions.find(item => item.id === target.chatId)?.selection
}

/** RPC 回包只合并选择字段；迟到历史或广播保留更新的选择。 */
export function mergeSelection(current: SessionSummary, incoming: SessionSummary): SessionSummary {
  if ((incoming.selectionRevision ?? 0) < (current.selectionRevision ?? 0)) return current
  return { ...current, selection: incoming.selection, selectionRevision: incoming.selectionRevision }
}

export function resetSelectionActions(): void {
  epoch++
  actions.clear()
  tail = Promise.resolve()
  useSelectionActions.setState({ pending: {}, errors: {} })
}

export function waitForSelection(target: HomeSession): Promise<void> | undefined {
  return actions.get(selectionKey(target))?.promise
}

export function chooseSelection(target: HomeSession, update: (previous: SessionSelection | undefined) => SessionSelection): Promise<void> {
  const key = selectionKey(target)
  const previous = actions.get(key)
  const selection = copySelection(update(previous?.selection ?? targetSelection(target)))
  const generation = epoch
  const bucketOwner = target.kind === 'chat' ? useChatStore.getState().bySession[target.chatId]?.owner : undefined
  const baseRevision = target.kind === 'chat' ? useChatStore.getState().sessions.find(item => item.id === target.chatId)?.selectionRevision ?? 0 : 0
  const owns = () => epoch === generation && (target.kind === 'new' ||
    (useChatStore.getState().sessions.some(item => item.id === target.chatId) &&
      (bucketOwner === undefined || useChatStore.getState().bySession[target.chatId]?.owner === bucketOwner)))
  const action: SelectionAction = { selection, promise: Promise.resolve() }
  useSelectionActions.setState(state => {
    const errors = { ...state.errors }; delete errors[key]
    return { pending: { ...state.pending, [key]: selection }, errors }
  })
  const task = tail.then(async () => {
    if (!owns()) throw new Error('会话已结束或引擎已重连，请重试')
    let savedSession = false
    try {
      if (target.kind === 'chat') {
        const { summary } = await window.cogent.engineRequest('session.setSelection', {
          sessionId: target.chatId, selection, expectedSelectionRevision: previous?.revision ?? baseRevision
        })
        if (!owns()) return
        action.revision = summary.selectionRevision
        useChatStore.setState(state => ({ sessions: state.sessions.map(item => item.id === target.chatId ? mergeSelection(item, summary) : item) }))
        savedSession = true
      }
      if (owns()) await useEngineStore.getState().saveDefaultSelection(selection, owns)
    } catch (error) {
      const message = savedSession ? `本会话已保存，新会话默认保存失败：${unwrapIpcError(error)}` : unwrapIpcError(error)
      if (owns()) {
        useSelectionActions.setState(state => ({ errors: { ...state.errors, [key]: message } }))
        toast.error(message)
        if (!savedSession && target.kind === 'chat') {
          useChatStore.setState(state => {
            const bucket = state.bySession[target.chatId]
            return bucket === undefined ? state : { bySession: { ...state.bySession, [target.chatId]: { ...bucket, historyLoaded: false } } }
          })
          void useChatStore.getState().hydrateSession(target.chatId).catch(() => {})
        }
      }
      throw error
    }
  })
  action.promise = task.finally(() => {
    if (actions.get(key) !== action) return
    actions.delete(key)
    useSelectionActions.setState(state => { const pending = { ...state.pending }; delete pending[key]; return { pending } })
  })
  actions.set(key, action)
  tail = action.promise.catch(() => {})
  return action.promise
}
