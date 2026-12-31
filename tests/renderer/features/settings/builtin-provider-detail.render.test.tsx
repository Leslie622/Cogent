/** 托管搜索授权独立于模型编辑，覆盖旧配置回包迟到的交错场景。 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BuiltinProviderDetail } from '@/features/settings/models/BuiltinProviderDetail'
import { CustomProviderDetail } from '@/features/settings/models/CustomProviderDetail'
import { ModelsSection } from '@/features/settings/models/ModelsSection'
import { useEngineStore } from '@/stores/engine'

const bridge = window.cogent
const original = useEngineStore.getState()
const status = { providerId: 'deepseek', keyConfigured: true, revision: 'a' }
const model = { id: 'deepseek-flash', provider: 'deepseek', name: 'Flash', contextWindow: 128000, maxTokens: 8192, reasoning: false, thinkingLevels: [] }
const toggle = () => screen.getByRole('switch', { name: '允许托管搜索' })

beforeEach(() => {
  window.cogent = {
    ...bridge,
    getApiKey: vi.fn().mockResolvedValue('test-key'),
    getCredentialsStatus: vi.fn().mockResolvedValue({ error: null }),
    setHostedSearch: vi.fn().mockResolvedValue({ ok: true }),
    listApiKeys: vi.fn().mockResolvedValue([{ ...status, revision: 'b' }]),
    engineRequest: vi.fn().mockResolvedValue({ models: [model] })
  }
  useEngineStore.setState({ models: [model], credentialStatus: { deepseek: status }, nativeWebEnabled: true })
})

afterEach(() => {
  cleanup()
  window.cogent = bridge
  useEngineStore.setState(original)
})

it('官方通道默认关闭，授权提交当前凭据版本，不写模型配置或探测', async () => {
  const onPatchOverride = vi.fn()
  window.cogent.listApiKeys = vi.fn().mockResolvedValue([{ ...status, revision: 'b', hostedSearch: 'deepseek-official' }])
  render(<BuiltinProviderDetail providerId="deepseek" name="DeepSeek" override={null} onPatchOverride={onPatchOverride} />)
  expect(toggle()).not.toBeChecked()
  expect(screen.getByText(/不按次收费/)).toBeVisible()
  await userEvent.setup().click(toggle())
  await waitFor(() => expect(toggle()).toBeChecked())
  expect(window.cogent.setHostedSearch).toHaveBeenCalledExactlyOnceWith('deepseek', 'a', true)
  expect(onPatchOverride).not.toHaveBeenCalled()
  expect(window.cogent.engineRequest).not.toHaveBeenCalled()
})

it('撤回授权和切换模型并发，迟到的模型保存不能恢复授权', async () => {
  const user = userEvent.setup()
  let finish!: () => void
  window.cogent.setCustomProviders = vi.fn().mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
  useEngineStore.setState({ credentialStatus: { deepseek: { ...status, hostedSearch: 'deepseek-official' } } })
  render(<ModelsSection />)
  expect(toggle()).toBeChecked()
  await user.click(screen.getByRole('switch', { name: 'deepseek-flash 启用' }))
  await user.click(toggle())
  await waitFor(() => expect(toggle()).not.toBeChecked())
  await act(async () => { finish(); await Promise.resolve() })
  expect(window.cogent.setHostedSearch).toHaveBeenCalledExactlyOnceWith('deepseek', 'a', false)
  expect(window.cogent.setCustomProviders).toHaveBeenCalledWith([], [{ providerId: 'deepseek', baseUrl: '', disabledModels: ['deepseek-flash'] }])
  expect(toggle()).not.toBeChecked()
})

it('模型能力保存未返回就切换另一个模型，队列保留两次修改', async () => {
  const user = userEvent.setup()
  const secondModel = { ...model, id: 'deepseek-v4-pro' }
  const models = [model, secondModel]
  useEngineStore.setState({ models })
  window.cogent.engineRequest = vi.fn().mockResolvedValue({ models })
  let finish!: () => void
  const save = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve })).mockResolvedValue({ ok: true })
  window.cogent.setCustomProviders = save
  render(<ModelsSection />)
  await user.click(screen.getByRole('button', { name: '编辑模型 deepseek-flash' }))
  await user.click(screen.getByRole('switch', { name: '支持原生联网搜索' }))
  await user.click(screen.getByRole('button', { name: '保存' }))
  await user.click(await screen.findByRole('switch', { name: 'deepseek-v4-pro 启用' }))
  await act(async () => { finish(); await Promise.resolve() })
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
  expect(save.mock.calls[1][1]).toMatchObject([{
    providerId: 'deepseek', disabledModels: ['deepseek-v4-pro'], models: [{ id: 'deepseek-flash', supportsWebSearch: false }]
  }])
})

it('中转站不能新授权但可以撤销，自定义供应商直连官方接口时可独立授权', async () => {
  const { rerender } = render(<BuiltinProviderDetail providerId="deepseek" name="DeepSeek"
    override={{ providerId: 'deepseek', baseUrl: 'https://relay.example.com' }} onPatchOverride={vi.fn()} />)
  expect(toggle()).toHaveAttribute('aria-disabled', 'true')
  act(() => useEngineStore.setState({ credentialStatus: {
    deepseek: { ...status, hostedSearch: 'deepseek-official' },
    'custom/ds': { ...status, providerId: 'custom/ds', revision: 'custom' }
  } }))
  expect(toggle()).toBeChecked()
  expect(toggle()).not.toHaveAttribute('aria-disabled', 'true')
  rerender(<BuiltinProviderDetail providerId="anthropic" name="Anthropic" override={null} onPatchOverride={vi.fn()} />)
  expect(screen.queryByRole('switch', { name: '允许托管搜索' })).not.toBeInTheDocument()
  rerender(<CustomProviderDetail def={{ id: 'custom/ds', baseUrl: 'https://api.deepseek.com/v1', name: 'DS', models: [model.id] }}
    onChange={vi.fn()} onDelete={vi.fn()} />)
  expect(toggle()).not.toBeChecked()
  await userEvent.setup().click(toggle())
  expect(window.cogent.setHostedSearch).toHaveBeenCalledWith('custom/ds', 'custom', true)
})
