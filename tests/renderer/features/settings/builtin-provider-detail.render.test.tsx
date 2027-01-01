/** 模型设置共用串行保存队列，避免旧配置回包覆盖后续修改。 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ModelsSection } from '@/features/settings/models/ModelsSection'
import { useEngineStore } from '@/stores/engine'

const bridge = window.cogent
const original = useEngineStore.getState()
const model = { id: 'deepseek-flash', provider: 'deepseek', name: 'Flash', contextWindow: 128000, maxTokens: 8192, reasoning: false, thinkingLevels: [] }

beforeEach(() => {
  window.cogent = {
    ...bridge,
    getApiKey: vi.fn().mockResolvedValue('test-key'),
    getCredentialsStatus: vi.fn().mockResolvedValue({ error: null }),
    listApiKeys: vi.fn().mockResolvedValue([{ providerId: 'deepseek', keyConfigured: true }]),
    engineRequest: vi.fn().mockResolvedValue({ models: [model] })
  }
  useEngineStore.setState({ models: [model], keyConfigured: { deepseek: true } })
})

afterEach(() => {
  cleanup()
  window.cogent = bridge
  useEngineStore.setState(original)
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
