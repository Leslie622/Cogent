/** 显式点选的全局顺序：会话提交 → 默认保存；失败不阻断后面的动作。 */
import { toast } from 'sonner'
import type { HomeSession } from '@/stores/home'
import { useEngineStore } from '@/stores/engine'
import { unwrapIpcError } from '@/lib/ipc'
import { copySelection, type SessionSelection } from '@shared/models/selection'
import { useChatStore } from '../store'
import {
  defaultSelection,
  mergeSelection,
  resetSelectionActions,
  selectionKey,
  selectionQueue,
  useSelectionActions,
  waitForSelection,
  type SelectionAction
} from './state'

export { defaultSelection, mergeSelection, resetSelectionActions, selectionKey, useSelectionActions, waitForSelection }

export function targetSelection(target: HomeSession): SessionSelection | undefined {
  return target.kind === 'new' ? defaultSelection() : useChatStore.getState().sessions.find(item => item.id === target.chatId)?.selection
}

export function clearSelectionState(sessionId: string): void {
  const key = `chat:${sessionId}`
  useSelectionActions.setState((state) => {
    if (state.errors[key] === undefined && state.pending[key] === undefined) return state
    const errors = { ...state.errors }
    const pending = { ...state.pending }
    delete errors[key]
    delete pending[key]
    return { errors, pending }
  })
}

export function chooseSelection(target: HomeSession, update: (previous: SessionSelection | undefined) => SessionSelection): Promise<void> {
  const key = selectionKey(target)
  const previous = selectionQueue.actions.get(key)
  const selection = copySelection(update(previous?.selection ?? targetSelection(target)))
  const generation = selectionQueue.epoch
  const bucketOwner = target.kind === 'chat' ? useChatStore.getState().bySession[target.chatId]?.owner : undefined
  const baseRevision = target.kind === 'chat' ? useChatStore.getState().sessions.find(item => item.id === target.chatId)?.selectionRevision ?? 0 : 0
  const owns = () => selectionQueue.epoch === generation && (target.kind === 'new' ||
    (useChatStore.getState().sessions.some(item => item.id === target.chatId) &&
      (bucketOwner === undefined || useChatStore.getState().bySession[target.chatId]?.owner === bucketOwner)))
  const action: SelectionAction = { selection, promise: Promise.resolve() }
  useSelectionActions.setState(state => {
    const errors = { ...state.errors }; delete errors[key]
    return { pending: { ...state.pending, [key]: selection }, errors }
  })
  const task = selectionQueue.tail.then(async () => {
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
    if (selectionQueue.actions.get(key) !== action) return
    selectionQueue.actions.delete(key)
    useSelectionActions.setState(state => { const pending = { ...state.pending }; delete pending[key]; return { pending } })
  })
  selectionQueue.actions.set(key, action)
  selectionQueue.tail = action.promise.catch(() => {})
  return action.promise
}
