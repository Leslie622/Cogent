/** 菜单和输入共用会话选择投影；读取期间与失效选择都不自动回落。 */
import { useShallow } from 'zustand/react/shallow'
import { useEngineStore } from '@/stores/engine'
import type { HomeSession } from '@/stores/home'
import { useChatStore } from '../store'
import { defaultSelection, selectionKey, useSelectionActions } from './actions'
import { selectionIssue } from './model'

export function useSessionSelection(target: HomeSession) {
  const engine = useEngineStore(useShallow(state => ({ models: state.models, keys: state.keyConfigured, loaded: state.loaded,
    modelId: state.defaultModelId, provider: state.defaultProviderId, thinking: state.defaultThinkingLevel })))
  const summary = useChatStore(state => target.kind === 'chat' ? state.sessions.find(item => item.id === target.chatId) : undefined)
  const applied = useChatStore(state => target.kind === 'chat' ? state.bySession[target.chatId]?.runtime.appliedSelection : undefined)
  const key = selectionKey(target)
  const pending = useSelectionActions(state => state.pending[key])
  const error = useSelectionActions(state => state.errors[key])
  const committed = target.kind === 'new' ? defaultSelection() : summary?.selection
  const selection = pending ?? committed
  const loading = !engine.loaded || (target.kind === 'chat' && (summary?.selectionRevision ?? 0) === 0)
  const issue = loading ? '正在读取模型配置' : selectionIssue(selection, engine.models, engine.keys)
  const model = selection === undefined ? undefined : engine.models.find(item => item.provider === selection.model.provider && item.id === selection.model.id)
  return { selection, model, applied, loading, saving: pending !== undefined, issue, error }
}
