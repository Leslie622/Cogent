/** 选择订阅按消费字段比较：思考档 pending 只通知滑杆/菜单，输入卡与截断条不被带着重绘。 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModelSummary, SessionSummary } from '@/env.d'
import type { SessionSelection } from '@shared/models/selection'
import { useEngineStore } from '@/stores/engine'
import { emptyBucket, useChatStore } from '@/stores/chat/store'
import { resetSelectionActions, useSelectionActions } from '@/stores/chat/selection/actions'
import {
  isSelectionSaving,
  useComposerSelection,
  useSelectionBusy,
  useSessionSelection,
} from '@/stores/chat/selection/use-selection'

const initialChat = useChatStore.getState()
const initialEngine = useEngineStore.getState()
const model: ModelSummary = {
  id: 'reasoner', name: 'Reasoner', provider: 'p', reasoning: true,
  thinkingLevels: ['off', 'low', 'high'], input: ['text', 'image'],
  contextWindow: 128_000, maxTokens: 16_000,
}
const target = { kind: 'chat' as const, chatId: 'one' }
const selection = (thinkingLevel: SessionSelection['thinkingLevel']): SessionSelection =>
  ({ model: { provider: model.provider, id: model.id }, thinkingLevel })
const summary = (level: SessionSelection['thinkingLevel'], revision: number): SessionSummary => ({
  id: 'one', title: 'one', createdAt: 0, updatedAt: 0, selection: selection(level), selectionRevision: revision,
})

beforeEach(() => {
  resetSelectionActions()
  useEngineStore.setState({ ...initialEngine, loaded: true, models: [model], keyConfigured: { p: true },
    defaultProviderId: model.provider, defaultModelId: model.id, defaultThinkingLevel: 'off' }, true)
  useChatStore.setState({ ...initialChat, activeSessionId: 'one', sessions: [summary('off', 1)],
    bySession: { one: { ...emptyBucket(), historyLoaded: true } } }, true)
})
afterEach(() => {
  cleanup()
  resetSelectionActions()
  useChatStore.setState(initialChat, true)
  useEngineStore.setState(initialEngine, true)
})

describe('选择订阅的渲染粒度', () => {
  it('思考档 pending 只通知菜单/发送钮，输入卡订阅不重绘且提交守卫同步可见', () => {
    let composerRenders = 0
    let menuRenders = 0
    let busyRenders = 0
    function ComposerProbe() {
      composerRenders++
      const state = useComposerSelection(target)
      return <span data-slot="composer">{`${state.hasModel}:${state.imageInput}:${state.issue ?? 'ok'}`}</span>
    }
    function MenuProbe() {
      menuRenders++
      const view = useSessionSelection(target)
      return <span data-slot="menu">{`${view.selection?.thinkingLevel}:${view.saving ? 'saving' : 'idle'}`}</span>
    }
    function BusyProbe() {
      busyRenders++
      const busy = useSelectionBusy(target)
      return <span data-slot="busy">{String(busy)}</span>
    }
    render(<><ComposerProbe /><MenuProbe /><BusyProbe /></>)
    expect(screen.getByText('true:true:ok')).toBeInTheDocument()
    expect(screen.getByText('off:idle')).toBeInTheDocument()
    expect(screen.getByText('false')).toBeInTheDocument()
    expect([composerRenders, menuRenders, busyRenders]).toEqual([1, 1, 1])

    act(() => {
      useSelectionActions.setState({ pending: { 'chat:one': selection('high') } })
    })
    expect(screen.getByText('high:saving')).toBeInTheDocument()
    expect(screen.getByText('true')).toBeInTheDocument()
    expect(isSelectionSaving(target)).toBe(true)
    expect(composerRenders).toBe(1)
    expect(menuRenders).toBe(2)
    expect(busyRenders).toBe(2)

    act(() => {
      useSelectionActions.setState({ pending: {} })
    })
    expect(screen.getByText('off:idle')).toBeInTheDocument()
    expect(screen.getByText('false')).toBeInTheDocument()
    expect(isSelectionSaving(target)).toBe(false)
    expect(composerRenders).toBe(1)
    expect(menuRenders).toBe(3)
    expect(busyRenders).toBe(3)

    // 回包落盘改变已选思考档同样不携带输入卡重绘（图片能力/可用性结论未变）。
    act(() => {
      useChatStore.setState({ sessions: [summary('high', 2)] })
    })
    expect(screen.getByText('high:idle')).toBeInTheDocument()
    expect(composerRenders).toBe(1)
  })
})
