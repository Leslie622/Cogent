/** 使用真实 Base UI 菜单，回归展开时的分组上下文与模型输入声明。 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { ProviderModelRow } from '@/features/settings/models/ProviderModelRow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelSummary, SessionSelection, SessionSummary } from '@/env.d'
import { ModelMenu } from '@/features/home/ModelMenu'
import { useEngineStore } from '@/stores/engine'
import { useChatStore } from '@/stores/chat'
import { emptyBucket } from '@/stores/chat/store'
import { chooseSelection, resetSelectionActions } from '@/stores/chat/selection/actions'
import { useUiStore } from '@/stores/ui'
import { useSettingsStore } from '@/stores/settings'

// 品牌图形与菜单上下文无关；保留真实菜单原语，隔离图标库的全量加载。
vi.mock('@/components/ProviderLogo', () => ({ ProviderLogo: () => null }))

const initialEngine = { ...useEngineStore.getState() }
const initialChat = useChatStore.getState()
const initialUi = useUiStore.getState()
const initialSettings = useSettingsStore.getState()
const previousCogent = window.cogent
const model: ModelSummary = {
  id: 'test-model', name: '测试模型', provider: 'custom/test',
  input: ['text'], reasoning: true, thinkingLevels: ['off', 'high'],
  contextWindow: 128_000, maxTokens: 4096
}

beforeEach(() => {
  resetSelectionActions()
  useEngineStore.setState(initialEngine, true)
  useEngineStore.setState({
    loaded: true, models: [model], keyConfigured: { [model.provider]: true },
    defaultModelId: model.id, defaultProviderId: model.provider, defaultThinkingLevel: 'off'
  })
  window.cogent = { ...previousCogent, saveSettings: vi.fn().mockResolvedValue({ ok: true }) }
})

afterEach(() => {
  resetSelectionActions()
  useEngineStore.setState(initialEngine, true)
  useChatStore.setState(initialChat, true)
  useUiStore.setState(initialUi, true)
  useSettingsStore.setState(initialSettings, true)
  window.cogent = previousCogent
})

describe('输入框模型菜单', () => {
  it.each([
    { kind: 'model', running: false }, { kind: 'thinking', running: false },
    { kind: 'model', running: true }, { kind: 'thinking', running: true }
  ])('修改 $kind 时只显示模型按钮，保存与运行结束后均不追加状态文案（running=$running）', async ({ kind, running }) => {
    const other = { ...model, id: 'other-model' }
    const previous: SessionSelection = { model: { provider: model.provider, id: model.id }, thinkingLevel: 'off' }
    const next: SessionSelection = kind === 'model'
      ? { ...previous, model: { ...previous.model, id: other.id } }
      : { ...previous, thinkingLevel: 'high' }
    const summary: SessionSummary = { id: 'one', title: '会话', createdAt: 0, updatedAt: 0, selection: previous, selectionRevision: 1 }
    let confirmSession!: (value: { summary: SessionSummary }) => void
    let confirmDefault!: (value: { ok: true }) => void
    const sessionSaved = new Promise<{ summary: SessionSummary }>(resolve => { confirmSession = resolve })
    const defaultSaved = new Promise<{ ok: true }>(resolve => { confirmDefault = resolve })
    window.cogent = { ...window.cogent,
      engineRequest: vi.fn().mockReturnValue(sessionSaved), saveSettings: vi.fn().mockReturnValue(defaultSaved) }
    useEngineStore.setState({ models: [model, other] })
    const bucket = emptyBucket()
    useChatStore.setState({ sessions: [summary], bySession: { one: { ...bucket, runtime: { ...bucket.runtime, running,
      appliedSelection: { selection: previous, contextWindow: model.contextWindow, compactionThresholdRatio: 0.8 } } } } })
    const view = render(<ModelMenu session={{ kind: 'chat', chatId: 'one' }} />)
    const button = screen.getByRole('button', { name: `选择模型：${model.id}` })
    let saving!: Promise<void>
    await act(async () => { saving = chooseSelection({ kind: 'chat', chatId: 'one' }, () => next); await Promise.resolve() })
    expect(screen.getByRole('button', { name: `选择模型：${next.model.id}` })).toBe(button)
    expect(view.container.textContent).toBe(next.model.id)
    await act(async () => { confirmSession({ summary: { ...summary, selection: next, selectionRevision: 2 } }); await sessionSaved })
    expect(view.container.textContent).toBe(next.model.id)
    await act(async () => { confirmDefault({ ok: true }); await saving })
    expect(screen.getByRole('button', { name: `选择模型：${next.model.id}` })).toBe(button)
    expect(view.container.textContent).toBe(next.model.id)
    act(() => { useChatStore.setState(state => ({ bySession: { ...state.bySession, one: { ...state.bySession.one!,
      runtime: { ...state.bySession.one!.runtime, running: false } } } })) })
    expect(view.container.textContent).toBe(next.model.id)
    expect(useChatStore.getState().bySession.one?.runtime.appliedSelection?.selection).toEqual(previous)
  })

  it('切换会话恢复各自模型，不把新会话默认写进老会话', () => {
    const other = { ...model, id: 'other-model' }
    useEngineStore.setState({ models: [model, other] })
    useChatStore.setState({ sessions: [
      { id: 'one', title: '一', createdAt: 0, updatedAt: 0, selectionRevision: 1, selection: { model: { provider: model.provider, id: model.id }, thinkingLevel: 'high' } },
      { id: 'two', title: '二', createdAt: 0, updatedAt: 0, selectionRevision: 1, selection: { model: { provider: model.provider, id: other.id }, thinkingLevel: 'off' } }
    ] })
    const view = render(<ModelMenu session={{ kind: 'chat', chatId: 'one' }} />)
    expect(screen.getByRole('button', { name: `选择模型：${model.id}` })).toBeVisible()
    view.rerender(<ModelMenu session={{ kind: 'chat', chatId: 'two' }} />)
    expect(screen.getByRole('button', { name: '选择模型：other-model' })).toBeVisible()
    expect(window.cogent.saveSettings).not.toHaveBeenCalled()
  })
  it.each([
    { input: ['text'] as ModelSummary['input'] },
    { input: ['text', 'image'] as ModelSummary['input'] }
  ])('只用视觉标签表达图片能力，保留模型与思考力度分组（$input）', ({ input }) => {
    useEngineStore.setState({ models: [{ ...model, input }] })
    render(<ModelMenu />)
    fireEvent.click(screen.getByRole('button', { name: `选择模型：${model.id}` }))

    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(screen.queryByText(/输入：|模型声明/)).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: new RegExp(model.id) })).toBeInTheDocument()
    expect(screen.queryByText('视觉') !== null).toBe(input?.includes('image') === true)
    expect(screen.getByRole('group', { name: '思考力度Off' })).toBeInTheDocument()
  })

  it('模型设置行和展开菜单共用有效能力，关闭后标签立即消失', () => {
    useEngineStore.setState({ models: [{ ...model, input: ['text', 'image'] }] })
    render(<><ProviderModelRow providerId={model.provider} def={{ id: model.id }} enabled onEdit={() => {}} onToggle={() => {}} /><ModelMenu /></>)
    fireEvent.click(screen.getByRole('button', { name: `选择模型：${model.id}` }))
    expect(screen.getAllByText('视觉')).toHaveLength(2)
    act(() => { useEngineStore.setState({ models: [{ ...model, input: ['text'] }] }) })
    expect(screen.queryByText('视觉')).not.toBeInTheDocument()
  })

  it('首次使用未配置模型时显示去配置模型并跳转模型设置，不展示默认 claude', () => {
    useEngineStore.setState({ keyConfigured: {} })
    render(<ModelMenu />)
    const setup = screen.getByRole('button', { name: '去配置模型' })
    expect(setup).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/claude/i)).not.toBeInTheDocument()
    fireEvent.click(setup)
    expect(useUiStore.getState().view).toBe('settings')
    expect(useSettingsStore.getState().section).toBe('models')
  })

  it('配置可用模型后新会话默认使用首个可用模型，不保留未配置的旧默认', () => {
    useEngineStore.setState({ keyConfigured: {} })
    render(<ModelMenu />)
    act(() => useEngineStore.setState({ models: [model, { ...model, provider: 'other', id: 'other-model' }], keyConfigured: { other: true } }))
    const trigger = screen.getByRole('button', { name: '选择模型：other-model' })
    expect(trigger).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/claude/i)).not.toBeInTheDocument()
  })

  it('模型目录为空且未配置时同样显示去配置模型', () => {
    useEngineStore.setState({ models: [], keyConfigured: {}, defaultModelId: '', defaultProviderId: null })
    render(<ModelMenu />)
    const setup = screen.getByRole('button', { name: '去配置模型' })
    expect(setup).not.toHaveAttribute('aria-invalid')
    fireEvent.click(setup)
    expect(useUiStore.getState().view).toBe('settings')
    expect(useSettingsStore.getState().section).toBe('models')
  })

  it('已存档位失效时保留原档位并提示重选', () => {
    const mandatory: ModelSummary = {
      id: 'o3-strict',
      name: 'o3',
      provider: 'custom/test',
      input: ['text'],
      reasoning: true,
      thinkingLevels: ['low', 'high'],
      contextWindow: 128_000,
      maxTokens: 4096
    }
    useEngineStore.setState({
      models: [mandatory],
      keyConfigured: { [mandatory.provider]: true },
      defaultModelId: mandatory.id,
      defaultProviderId: mandatory.provider,
      defaultThinkingLevel: 'off'
    })
    render(<ModelMenu />)
    fireEvent.click(screen.getByRole('button', { name: `选择模型：${mandatory.id}` }))

    expect(screen.getByRole('group', { name: '思考力度Off' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: `选择模型：${mandatory.id}` })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: `选择模型：${mandatory.id}` })).toHaveAccessibleDescription('思考档 off 已不可用，请重新选择')
    expect(screen.queryByText(/思考档 off 已不可用/)).not.toBeInTheDocument()
  })
})
