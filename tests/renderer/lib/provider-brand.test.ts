import { describe, expect, it } from 'vitest'
import { enabledProviderModelIds, inferProviderBrand } from '@/lib/provider-brand'

describe('自定义 provider 品牌推断', () => {
  it('内网中转只跑 GLM 时识别为 Z.AI', () => {
    expect(
      inferProviderBrand({
        name: '公司GLM',
        baseUrl: 'http://192.168.1.53:3000/v1',
        modelIds: ['glm-5.3-flash-chat', 'glm-5.3-flash']
      })
    ).toBe('zai')
  })

  it('Base URL 官方域名优先于模型列表与名称', () => {
    expect(
      inferProviderBrand({
        name: '公司GLM',
        baseUrl: 'https://api.deepseek.com/v1',
        modelIds: ['glm-5.3-flash']
      })
    ).toBe('deepseek')
    expect(inferProviderBrand({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4/' })).toBe('zai')
  })

  it('按模型家族识别，并剥掉聚合网关的命名空间前缀', () => {
    expect(inferProviderBrand({ modelIds: ['zai/glm-5'] })).toBe('zai')
    expect(inferProviderBrand({ modelIds: ['claude-sonnet-4-6'] })).toBe('anthropic')
    expect(inferProviderBrand({ modelIds: ['deepseek-v4-pro'] })).toBe('deepseek')
    expect(inferProviderBrand({ modelIds: ['qwen3-max'] })).toBe('qwen-token-plan')
    expect(inferProviderBrand({ modelIds: ['gemini-3-pro'] })).toBe('google')
  })

  it('多家模型混合时不猜，回落首字方标', () => {
    expect(
      inferProviderBrand({
        name: '公司中转',
        baseUrl: 'http://192.168.1.53:3000/v1',
        modelIds: ['glm-5.3-flash', 'deepseek-v4-pro']
      })
    ).toBeUndefined()
    expect(inferProviderBrand({ name: '新 Provider', modelIds: ['my-model'] })).toBeUndefined()
  })

  it('模型列表缺失或未识别时按名称关键词兜底', () => {
    expect(inferProviderBrand({ name: '智谱中转' })).toBe('zai')
    expect(inferProviderBrand({ name: '公司GLM', modelIds: [] })).toBe('zai')
    expect(inferProviderBrand({ name: 'DeepSeek 备用' })).toBe('deepseek')
  })

  it('已启用模型合并 models 与 modelDefs 并剔除禁用项', () => {
    expect(
      enabledProviderModelIds({
        models: ['glm-5.3-flash', 'old-model'],
        modelDefs: [{ id: 'glm-5.3-flash' }, { id: 'glm-5.3-flash-chat' }],
        disabledModels: ['old-model']
      })
    ).toEqual(['glm-5.3-flash', 'glm-5.3-flash-chat'])
  })
})
