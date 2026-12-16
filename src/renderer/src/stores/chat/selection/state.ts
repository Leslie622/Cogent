/** 会话模型选择的共享排队状态与纯合并逻辑（不反向依赖 chat store，避免循环引用）。 */
import { create } from 'zustand'
import type { SessionSummary } from '@/env.d'
import type { HomeSession } from '@/stores/home'
import { findActiveModel, useEngineStore } from '@/stores/engine'
import type { SessionSelection } from '@shared/models/selection'

export type SelectionAction = { promise: Promise<void>; selection: SessionSelection; revision?: number }

export const selectionQueue = {
  tail: Promise.resolve(),
  epoch: 0,
  actions: new Map<string, SelectionAction>()
}

export const useSelectionActions = create<{ pending: Partial<Record<string, SessionSelection>>; errors: Partial<Record<string, string>> }>(() => ({
  pending: {},
  errors: {}
}))

export const selectionKey = (target: HomeSession): string =>
  target.kind === 'chat' ? `chat:${target.chatId}` : `new:${target.draftId ?? 'default'}`

export function defaultSelection(): SessionSelection | undefined {
  const engine = useEngineStore.getState()
  const provider = engine.defaultProviderId ?? findActiveModel(engine.models, engine.keyConfigured, engine.defaultModelId, null)?.provider
  return provider === undefined || engine.defaultModelId.length === 0
    ? undefined
    : { model: { id: engine.defaultModelId, provider }, thinkingLevel: engine.defaultThinkingLevel }
}

/** RPC 回包只合并选择字段；迟到历史或广播保留更新的选择。 */
export function mergeSelection(current: SessionSummary, incoming: SessionSummary): SessionSummary {
  if ((incoming.selectionRevision ?? 0) < (current.selectionRevision ?? 0)) return current
  return { ...current, selection: incoming.selection, selectionRevision: incoming.selectionRevision }
}

export function resetSelectionActions(): void {
  selectionQueue.epoch++
  selectionQueue.actions.clear()
  selectionQueue.tail = Promise.resolve()
  useSelectionActions.setState({ pending: {}, errors: {} })
}

export function waitForSelection(target: HomeSession): Promise<void> | undefined {
  return selectionQueue.actions.get(selectionKey(target))?.promise
}
