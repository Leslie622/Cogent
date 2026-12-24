/** 端点模型列表发现（model-discovery）：OpenAI/Anthropic 解析、分页、鉴权与异常边界。 */
import { describe, expect, it, vi } from 'vitest'
import { discoverEndpointModels } from '../../../../src/host/runtime/models/discovery'

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function requestHref(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

describe('discoverEndpointModels', () => {
  it.each([
    { change: '主机', baseUrl: 'https://other.example/v1', apiFormat: 'openai-completions' },
    { change: 'scheme', baseUrl: 'http://gw.example/v1', apiFormat: 'openai-completions' },
    { change: '端口', baseUrl: 'https://gw.example:8443/v1', apiFormat: 'openai-completions' },
    { change: 'Anthropic 主机', baseUrl: 'https://other.example/v1', apiFormat: 'anthropic-messages' }
  ] as const)('库存密钥不得因调用方变更$change而发往跨源端点', async ({ baseUrl, apiFormat }) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ data: [] }))
    await expect(discoverEndpointModels(
      { providerId: 'custom/one', baseUrl, apiFormat },
      () => ({ apiKey: 'sk-stored', baseUrl: 'https://gw.example/v1' }),
      fetchMock
    )).rejects.toThrow('已保存密钥只能用于供应商已配置的同源端点')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('同源比较规范化主机大小写与默认端口，保留已配置供应商的其他路径', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ data: [] }))
    await discoverEndpointModels(
      { providerId: 'custom/one', baseUrl: 'https://GW.example:443/other/v1' },
      () => ({ apiKey: 'sk-stored', baseUrl: 'https://gw.example/v1' }),
      fetchMock
    )
    expect(requestHref(fetchMock.mock.calls[0][0])).toBe('https://gw.example/other/v1/models')
    expect((fetchMock.mock.calls[0][1]?.headers as Headers).get('Authorization')).toBe('Bearer sk-stored')
  })

  it('无库存密钥的本机端点仍可匿名发现，不增加鉴权头', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ data: [{ id: 'local' }] }))
    const result = await discoverEndpointModels(
      { providerId: 'custom/local', baseUrl: 'http://127.0.0.1:11434/v1' },
      () => undefined,
      fetchMock
    )
    const headers = fetchMock.mock.calls[0][1]?.headers as Headers
    expect(headers.has('Authorization')).toBe(false)
    expect(headers.has('x-api-key')).toBe(false)
    expect(result.models).toEqual([{ id: 'local' }])
  })

  it('OpenAI 兼容接口提取元数据与 OpenRouter 推理/视觉能力', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        data: [
          {
            id: 'deepseek/deepseek-v4',
            name: 'DeepSeek V4',
            context_length: 1000000,
            max_output_tokens: 128000,
            supported_parameters: ['reasoning', 'temperature'],
            architecture: { input_modalities: ['text', 'image'] }
          },
          {
            id: 'custom-reasoner',
            capabilities: { thinking: { supported: true }, image_input: { supported: false } },
            thinkingLevelMap: { off: null, low: 'low', high: 'high' }
          }
        ]
      })
    )

    const result = await discoverEndpointModels(
      { providerId: 'custom/one', baseUrl: 'https://gw.example/v1', apiFormat: 'openai-completions' },
      () => ({ apiKey: 'sk-stored', baseUrl: 'https://gw.example/v1' }),
      fetchMock
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0]
    expect(requestHref(calledUrl)).toBe('https://gw.example/v1/models')
    expect((init?.headers as Headers).get('Authorization')).toBe('Bearer sk-stored')
    expect(init?.redirect).toBe('error')

    expect(result.models).toEqual([
      {
        id: 'deepseek/deepseek-v4',
        name: 'DeepSeek V4',
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        reasoning: true,
        input: ['text', 'image']
      },
      {
        id: 'custom-reasoner',
        reasoning: true,
        input: ['text'],
        thinkingLevelMap: { off: null, low: 'low', high: 'high' }
      }
    ])
  })

  it('Anthropic 兼容接口拼接 /v1/models 并支持分页拉取及临时明文 Key 优先', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ data: [{ id: 'claude-4-6', display_name: 'Claude 4.6' }], has_more: true, last_id: 'p1' })
      )
      .mockResolvedValueOnce(
        jsonResponse({ data: [{ id: 'claude-4-7' }], has_more: false })
      )
    const resolveStoredCredential = vi.fn(() => ({ apiKey: 'sk-stored', baseUrl: 'https://saved.example/v1' }))

    const result = await discoverEndpointModels(
      {
        providerId: 'custom/ant',
        baseUrl: 'https://proxy.example/v1',
        apiFormat: 'anthropic-messages',
        apiKey: 'sk-inline'
      },
      resolveStoredCredential,
      fetchMock
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(resolveStoredCredential).not.toHaveBeenCalled()
    expect(requestHref(fetchMock.mock.calls[0][0])).toBe('https://proxy.example/v1/models')
    expect((fetchMock.mock.calls[0][1]?.headers as Headers).get('x-api-key')).toBe('sk-inline')
    expect(requestHref(fetchMock.mock.calls[1][0])).toBe('https://proxy.example/v1/models?after_id=p1')
    expect(result.models.map((m) => m.id)).toEqual(['claude-4-6', 'claude-4-7'])
  })

  it('拒绝非法 URL、循环游标、401 和缺数组响应', async () => {
    await expect(
      discoverEndpointModels({ baseUrl: 'ftp://example.com' }, () => undefined, vi.fn())
    ).rejects.toThrow('HTTP(S)')

    await expect(
      discoverEndpointModels({ baseUrl: 'https://user:pass@example.com/v1' }, () => undefined, vi.fn())
    ).rejects.toThrow('不能包含凭据')

    const authFail = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({}, 401))
    await expect(
      discoverEndpointModels({ baseUrl: 'https://example.com/v1' }, () => undefined, authFail)
    ).rejects.toThrow('401/403')

    const loopCursor = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(jsonResponse({ data: [{ id: 'a' }], has_more: true, last_id: 'same' }))
    )
    await expect(
      discoverEndpointModels({ baseUrl: 'https://example.com', apiFormat: 'anthropic-messages' }, () => undefined, loopCursor)
    ).rejects.toThrow('游标重复')
  })
})
