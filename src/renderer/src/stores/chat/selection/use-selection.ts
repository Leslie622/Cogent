/** 菜单和输入共用会话选择投影；读取期间与失效选择都不自动回落。
 * 订阅三处 store 后按字段比较快照：思考档保存的 pending/默认值变化只让真正消费该字段的
 * 组件重渲染（滑杆菜单），消息流与输入区等只用模型/可用性结论的消费者不被带着重绘。 */
import { useRef, useSyncExternalStore } from 'react'
import { useEngineStore } from '@/stores/engine'
import type { HomeSession } from '@/stores/home'
import { useChatStore } from '../store'
import { defaultSelection, selectionKey, useSelectionActions } from './state'
import { selectionIssue } from './model'

function computeSelectionView(target: HomeSession) {
  const engine = useEngineStore.getState()
  const chat = useChatStore.getState()
  const actions = useSelectionActions.getState()
  const key = selectionKey(target)
  const summary = target.kind === 'chat' ? chat.sessions.find(item => item.id === target.chatId) : undefined
  const pending = actions.pending[key]
  const committed = target.kind === 'new' ? defaultSelection() : summary?.selection
  const selection = pending ?? committed
  const loading = !engine.loaded || (target.kind === 'chat' && (summary?.selectionRevision ?? 0) === 0)
  const issue = loading ? '正在读取模型配置' : selectionIssue(selection, engine.models, engine.keyConfigured)
  const model = selection === undefined ? undefined : engine.models.find(item => item.provider === selection.model.provider && item.id === selection.model.id)
  return {
    selection,
    model,
    applied: target.kind === 'chat' ? chat.bySession[target.chatId]?.runtime.appliedSelection : undefined,
    loading,
    saving: pending !== undefined,
    issue,
    error: actions.errors[key],
  }
}

export type SessionSelectionView = ReturnType<typeof computeSelectionView>

function subscribeSelectionStores(onChange: () => void): () => void {
  const unsubscribeEngine = useEngineStore.subscribe(onChange)
  const unsubscribeChat = useChatStore.subscribe(onChange)
  const unsubscribeActions = useSelectionActions.subscribe(onChange)
  return () => {
    unsubscribeEngine()
    unsubscribeChat()
    unsubscribeActions()
  }
}

function sameSelection(a: SessionSelectionView['selection'], b: SessionSelectionView['selection']): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.model.provider === b.model.provider && a.model.id === b.model.id && a.thinkingLevel === b.thinkingLevel
}

function sameView(a: SessionSelectionView, b: SessionSelectionView): boolean {
  return sameSelection(a.selection, b.selection) && a.model === b.model && a.applied === b.applied &&
    a.loading === b.loading && a.saving === b.saving && a.issue === b.issue && a.error === b.error
}

/** 订阅会话选择，但只有 pick 的结果按 equal 比较后确实变化才重渲染。
 *  store 引用未变时直接返回上次快照（useSyncExternalStore 要求 snapshot 引用稳定）。 */
function useSelectionSnapshot<T>(
  target: HomeSession,
  pick: (view: SessionSelectionView) => T,
  equal: (a: T, b: T) => boolean,
): T {
  const cacheRef = useRef<{
    engine: ReturnType<typeof useEngineStore.getState>
    chat: ReturnType<typeof useChatStore.getState>
    actions: ReturnType<typeof useSelectionActions.getState>
    key: string
    picked: T
  } | null>(null)
  const getSnapshot = (): T => {
    const engine = useEngineStore.getState()
    const chat = useChatStore.getState()
    const actions = useSelectionActions.getState()
    const key = selectionKey(target)
    const cache = cacheRef.current
    if (cache !== null && cache.engine === engine && cache.chat === chat && cache.actions === actions && cache.key === key) {
      return cache.picked
    }
    const picked = pick(computeSelectionView(target))
    const next = cache !== null && cache.key === key && equal(cache.picked, picked) ? cache.picked : picked
    cacheRef.current = { engine, chat, actions, key, picked: next }
    return next
  }
  return useSyncExternalStore(subscribeSelectionStores, getSnapshot, getSnapshot)
}

const pickSelection = (view: SessionSelectionView): SessionSelectionView => view

export function useSessionSelection(target: HomeSession): SessionSelectionView {
  return useSelectionSnapshot(target, pickSelection, sameView)
}

const pickComposer = (view: SessionSelectionView) => ({
  imageInput: view.model?.input?.includes('image') === true,
  hasModel: view.model !== undefined,
  issue: view.issue,
})

export interface ComposerSelectionState {
  imageInput: boolean
  hasModel: boolean
  issue: string | undefined
}

const sameComposerSelection = (a: ComposerSelectionState, b: ComposerSelectionState): boolean =>
  a.imageInput === b.imageInput && a.hasModel === b.hasModel && a.issue === b.issue

/** 输入卡只消费模型图片能力与选择可用性；思考档保存的 saving 与 pending 摆动不触发整卡重绘。 */
export function useComposerSelection(target: HomeSession): ComposerSelectionState {
  return useSelectionSnapshot(target, pickComposer, sameComposerSelection)
}

const pickSelectionBusy = (view: SessionSelectionView): boolean => view.issue !== undefined || view.saving
const sameBoolean = (a: boolean, b: boolean): boolean => a === b

/** 截断动作条与发送钮等小控件单独订阅 busy，不再让整条消息流/整张输入卡通知道 saving。 */
export function useSelectionBusy(target: HomeSession): boolean {
  return useSelectionSnapshot(target, pickSelectionBusy, sameBoolean)
}

/** 同步判读当前是否仍有选择保存未落地：提交前守卫直接读 store，不依赖整卡重绘。 */
export function isSelectionSaving(target: HomeSession): boolean {
  return useSelectionActions.getState().pending[selectionKey(target)] !== undefined
}
