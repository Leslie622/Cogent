/** 供应商请求的图片额度覆盖整个历史，工具schema和普通文本不进入图片计数。 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { normalizeContext, type Api, type Model } from '@earendil-works/pi-ai'
import { convertResponsesMessages } from '@earendil-works/pi-ai/api/openai-responses-shared'
import { assertAttachmentRequest, assertNewImageMessage, countPayloadImages, extractVerifiedPayloadImageSha256s, payloadImagesMatchExpected } from '../../../../src/host/runtime/attachments/request-limits'
const model = (inputLimits: Model<Api>['inputLimits']) => ({ inputLimits } as Model<Api>)
const openai = () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } })
describe('模型请求附件额度', () => {
  it('无回执计数不解码像素，也不把未知请求结构伪装成零图或保真证明', () => {
    const payload = { input: [{ type: 'function_call_output', output: [{ type: 'input_image', image_url: 'data:image/png;base64,invalid***' }] }],
      tools: [{ input_schema: { example: openai() } }] }
    expect(countPayloadImages(payload)).toBe(1)
    expect(extractVerifiedPayloadImageSha256s(payload).unverifiableImages).toBe(1)
    expect(countPayloadImages({ unknownProviderEnvelope: [openai()] })).toBeUndefined()
  })
  it.each([
    { messages: [{ content: [openai(), openai()] }] },
    { input: [{ content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }, { type: 'input_image', file_id: 'file' }] }] },
    { messages: [{ content: [{ type: 'image', source: { data: 'AA==' } }, { type: 'tool_result', content: [{ type: 'image', source: { data: 'AA==' } }] }] }] },
    { contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }, { fileData: { mimeType: 'image/jpeg', fileUri: 'remote' } }] }] },
    { messages: [{ content: [{ image: { source: { bytes: new Uint8Array(1) } } }, { toolResult: { content: [{ image: { source: { bytes: new Uint8Array(1) } } }] } }] }] }
  ])('每条消息限额按实际图片结构检查', (payload) => {
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerMessage: 1 } }))).toThrow('单条消息')
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerMessage: 2, maxPerRequest: 2 } }))).not.toThrow()
  })
  it('全请求合计包括历史，未声明额度不假设供应商数字', () => {
    const payload = { messages: [{ content: [openai()] }, { content: '回答' }, { content: [openai()] }], tools: [{ type: 'image', example: { content: [openai()] } }] }
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerMessage: 1, maxPerRequest: 1 } }))).toThrow('含历史共 2')
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerMessage: 1, maxPerRequest: 2 } }))).not.toThrow()
    expect(() => assertAttachmentRequest(payload, model(undefined))).not.toThrow()
    expect(() => assertAttachmentRequest({ request: { contents: [{ parts: [{ text: 'image' }] }] } }, model({ images: { maxPerRequest: 1 } }))).not.toThrow()
  })
  it('新消息先检查已声明的消息/请求图片上限，未知请求结构不能伪称完成校验', () => {
    expect(() => assertNewImageMessage(2, model({ images: { maxPerMessage: 1 } }))).toThrow('最多接收 1')
    expect(() => assertNewImageMessage(2, model({ images: { maxPerRequest: 1 } }))).toThrow('最多接收 1')
    expect(() => assertNewImageMessage(2, model(undefined))).not.toThrow()
    expect(() => assertAttachmentRequest({ unrecognized: [] }, model({ images: { maxPerRequest: 1 } }))).toThrow('无法校验')
  })
  it('请求容量按UTF8字节和SDK实际Base64二进制表示检查', () => {
    const payload = { messages: [{ content: [{ image: { source: { bytes: Buffer.from([1,2,3,4]) } } }, { text: '中文' }] }] }
    const expected = Buffer.byteLength(JSON.stringify({ messages: [{ content: [{ image: { source: { bytes: 'AQIDBA==' } } }, { text: '中文' }] }] }), 'utf8')
    expect(() => assertAttachmentRequest(payload, model({ maxRequestBytes: expected }))).not.toThrow()
    expect(() => assertAttachmentRequest(payload, model({ maxRequestBytes: expected - 1 }))).toThrow('请求体')
  })
})

describe('最终供应商载荷图片身份', () => {
  const bytes = Buffer.from('identical original pixels')
  const base64 = bytes.toString('base64')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const imageUrl = { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } }

  it.each([false, true])('Pi Responses真实工具输出数组同时计入额度与送达证明（grammar=%s）', grammar => {
    const target: Model<'openai-responses'> = { id: 'glm', name: 'glm', api: 'openai-responses', provider: 'custom/glm', baseUrl: 'http://127.0.0.1',
      reasoning: false, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }
    const callId = 'call_7bc73fc32b7543648c8dca62|fc_call_7bc73fc32b7543648c8dca62'
    const input = convertResponsesMessages(target, normalizeContext({ messages: [
      { role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'office_render', arguments: { input: 'source.pdf' } }], api: target.api, provider: target.provider, model: target.id,
        timestamp: 1, stopReason: 'toolUse', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      { role: 'toolResult', toolCallId: callId, toolName: 'office_render', content: [{ type: 'text', text: '候选页图凭据' }, { type: 'image', data: base64, mimeType: 'image/png' }, { type: 'image', data: base64, mimeType: 'image/png' }], isError: false, timestamp: 2 }
    ] }), new Set([target.provider]), grammar ? { grammarToolInputProperties: new Map([['office_render', 'input']]) } : undefined)
    const output = input.find(item => item.type === 'custom_tool_call_output' || item.type === 'function_call_output')
    expect(output?.type).toBe(grammar ? 'custom_tool_call_output' : 'function_call_output')
    expect(output !== undefined && 'call_id' in output && output.call_id).toBe(callId.split('|')[0])
    expect(output !== undefined && 'output' in output && Array.isArray(output.output)).toBe(true)
    const payload = { input }, actual = extractVerifiedPayloadImageSha256s(payload)
    expect(actual.imageCount).toBe(2)
    expect(actual.sha256s).toEqual(new Map([[sha256, 2]]))
    expect(payloadImagesMatchExpected([sha256, sha256], actual)).toBe(true)
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerMessage: 1 } }))).toThrow('单条消息')
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerRequest: 1 } }))).toThrow('含历史共 2')
  })

  it.each([
    { messages: [{ role: 'user', content: [imageUrl] }] },
    { input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${base64}` }] }] },
    { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } }] }] }] },
    { messages: [{ role: 'user', content: [{ toolResult: { toolUseId: 'call', content: [{ image: { format: 'png', source: { bytes } } }] } }] }] },
    { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: base64 } }] }] },
    { request: { contents: [{ role: 'user', parts: [{ functionResponse: { name: 'office_render', response: { output: 'see image' }, parts: [{ inlineData: { mimeType: 'image/png', data: base64 } }] } }] }] } }
  ])('OpenAI/Anthropic/Bedrock/Google 真实内联槽位均按原始字节核验', payload => {
    const actual = extractVerifiedPayloadImageSha256s(payload)
    expect(actual.sha256s).toEqual(new Map([[sha256, 1]]))
    expect(actual.unverifiableImages).toBe(0)
    expect(payloadImagesMatchExpected([sha256], actual)).toBe(true)
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerRequest: 1 } }))).not.toThrow()
  })

  it('Google Gemini3 functionResponse.parts 图片计入最终消息/请求上限', () => {
    const image = { inlineData: { mimeType: 'image/png', data: base64 } }
    const payload = { contents: [{ role: 'user', parts: [{ functionResponse: { name: 'render', response: { output: 'images' }, parts: [image, image] } }] }] }
    expect(() => assertAttachmentRequest(payload, model({ images: { maxPerMessage: 1 } }))).toThrow('单条消息')
    expect(extractVerifiedPayloadImageSha256s(payload).sha256s.get(sha256)).toBe(2)
  })

  it('工具入参/schema/functionResponse.response 内普通 JSON 不参与媒体遍历', () => {
    const payload = {
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: 'write', input: { content: [imageUrl] } }] }],
      tools: [{ name: 'tool', input_schema: { example: imageUrl } }]
    }
    expect(extractVerifiedPayloadImageSha256s(payload).imageCount).toBe(0)
    expect(payloadImagesMatchExpected([], extractVerifiedPayloadImageSha256s(payload))).toBe(true)
    const google = { contents: [{ parts: [{ functionResponse: { response: { content: [imageUrl], type: 'image' } } }] }] }
    expect(extractVerifiedPayloadImageSha256s(google).imageCount).toBe(0)
  })

  it.each([
    { input: [{ content: [{ type: 'input_image', file_id: 'file-1' }] }] },
    { input: [{ content: [{ type: 'input_image', image_url: 'https://example.com/image.png' }] }] },
    { messages: [{ content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/image.png' } }] }] },
    { contents: [{ parts: [{ fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/file' } }] }] },
    { messages: [{ content: [{ type: 'image', source: { data: 'broken%%%base64' } }] }] },
    { messages: [{ content: [{ image: { source: { s3Location: { uri: 's3://bucket/file' } } } }] }] },
    { unknownShape: true }
  ])('外链/fileData/畸形 base64/未知结构不能冒充完整送达', payload => {
    const actual = extractVerifiedPayloadImageSha256s(payload)
    expect(actual.unverifiableImages).toBeGreaterThan(0)
    expect(payloadImagesMatchExpected([sha256], actual)).toBe(false)
  })

  it('同回执重复页、跨回执重复图、普通历史同哈希图均按全请求出现次数核验', () => {
    const both = { messages: [{ content: [imageUrl, imageUrl] }] }
    const oneDeleted = { messages: [{ content: [imageUrl] }] }
    const expected = [sha256, sha256]
    expect(payloadImagesMatchExpected(expected, extractVerifiedPayloadImageSha256s(both))).toBe(true)
    // 三种来源组合均不得独立 contains 查询后用同一剩余出现借证两次。
    for (const source of ['同回执两页', '独立候选两回执', '普通历史图与候选页']) {
      expect(payloadImagesMatchExpected(expected, extractVerifiedPayloadImageSha256s(oneDeleted)), source).toBe(false)
    }
  })

  it('页图被替换/多插一张图时完整预期集合不匹配', () => {
    const replacement = { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('different').toString('base64')}` } }
    expect(payloadImagesMatchExpected([sha256], extractVerifiedPayloadImageSha256s({ messages: [{ content: [replacement] }] }))).toBe(false)
    expect(payloadImagesMatchExpected([sha256], extractVerifiedPayloadImageSha256s({ messages: [{ content: [imageUrl, replacement] }] }))).toBe(false)
  })
})
