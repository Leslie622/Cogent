/** 默认选择读取不改写；完整元组保存成功后才发布。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEngineStore } from '@/stores/engine'
import type { ModelSummary } from '@/env.d'

const initialEngine = { ...useEngineStore.getState() }
const previousCogent = window.cogent
const reasoner: ModelSummary = { id: 'o3-custom', name: 'o3', provider: 'custom/oai', reasoning: true,
  thinkingLevels: ['low', 'medium', 'high'], contextWindow: 200_000, maxTokens: 100_000 }
beforeEach(() => {
  useEngineStore.setState(initialEngine, true)
  window.cogent = { ...previousCogent, saveSettings: vi.fn().mockResolvedValue({ ok: true }) }
})
afterEach(() => { useEngineStore.setState(initialEngine, true); window.cogent = previousCogent })

describe('新会话默认选择', () => {
  it('启动保留保存的失效档位，不冒充用户选择或写回', async () => {
    window.cogent = { ...window.cogent,
      engineRequest: vi.fn((method: string) => Promise.resolve(method === 'models.list' ? { models: [reasoner] } : { defaultPermissionMode: 'ask' })) as typeof window.cogent.engineRequest,
      listApiKeys: vi.fn().mockResolvedValue([{ providerId: reasoner.provider, keyConfigured: true }]),
      getCustomProviders: vi.fn().mockResolvedValue({ providers: [], overrides: [] }),
      getSettings: vi.fn().mockResolvedValue({ activeModelId: reasoner.id, activeProviderId: reasoner.provider, thinkingLevel: 'off' })
    }
    await useEngineStore.getState().load()
    expect(useEngineStore.getState().defaultThinkingLevel).toBe('off')
    expect(window.cogent.saveSettings).not.toHaveBeenCalled()
  })

  it('刷新模型和凭据不钳制或改写默认', async () => {
    useEngineStore.setState({ models: [reasoner], defaultModelId: reasoner.id, defaultProviderId: reasoner.provider, defaultThinkingLevel: 'max' })
    window.cogent = { ...window.cogent,
      engineRequest: vi.fn().mockResolvedValue({ models: [reasoner] }) as typeof window.cogent.engineRequest,
      listApiKeys: vi.fn().mockResolvedValue([{ providerId: reasoner.provider, keyConfigured: true }]) }
    await useEngineStore.getState().refreshModels()
    await useEngineStore.getState().refreshKeys()
    expect(useEngineStore.getState().defaultThinkingLevel).toBe('max')
    expect(window.cogent.saveSettings).not.toHaveBeenCalled()
  })

  it('完整选择等待落盘确认，失败不发布，后续可以重试', async () => {
    const selection = { model: { provider: reasoner.provider, id: reasoner.id }, thinkingLevel: 'high' as const }
    const save = vi.fn().mockRejectedValueOnce(new Error('磁盘故障')).mockResolvedValue({ ok: true })
    window.cogent = { ...window.cogent, saveSettings: save }
    await expect(useEngineStore.getState().saveDefaultSelection(selection)).rejects.toThrow('磁盘故障')
    expect(useEngineStore.getState().defaultModelId).toBe('')
    await useEngineStore.getState().saveDefaultSelection(selection)
    expect(save).toHaveBeenLastCalledWith({ activeModelId: reasoner.id, activeProviderId: reasoner.provider, thinkingLevel: 'high' })
    expect(useEngineStore.getState().defaultThinkingLevel).toBe('high')
  })
})
