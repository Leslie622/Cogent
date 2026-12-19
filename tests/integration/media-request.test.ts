/** 真实 Pi SDK/供应商 HTTP 接缝：503 重放证据与用户图片归一化顺序。仅监听本地，不调用付费 API。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { InMemoryCredentialStore, type ImageContent, type ModelImageResizeOptions } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import { obj } from '@earendil-works/pi-schema'
import { installRequestMediaSeat, type RequestMediaObservation } from '../../src/host/runtime/attachments/request-media-seat'
import { markReferenceInput } from '../../src/host/runtime/workspace-context/references'
import { HOST_REQUEST_MEDIA_BUDGET_BYTES, type RequestMediaReceipt } from '../../src/host/runtime/attachments/request-media-projection'
import { chunk, closeLoopback, listenLoopback, makeTempDir, removeDir, sse } from './_support/harness'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const clean of cleanup.splice(0).reverse()) await clean() })
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

function respond(response: ServerResponse, tool = false): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.write(sse(chunk(tool ? { tool_calls: [{ index: 0, id: 'review', type: 'function', function: { name: 'office_review', arguments: '{}' } }] } : { content: 'done' })))
  response.write(sse(chunk({}, tool ? 'tool_calls' : 'stop')))
  response.end('data: [DONE]\n\n')
}
function imageUrls(payload: unknown): string[] {
  const body = payload as { messages: Array<{ content?: unknown }> }
  return body.messages.flatMap(message => Array.isArray(message.content) ? message.content.flatMap((block: { type?: string; image_url?: { url: string } }) => block.type === 'image_url' && block.image_url !== undefined ? [block.image_url.url] : []) : [])
}
async function localSession(options: {
  reply: (response: ServerResponse, ordinal: number) => void
  manager?: SessionManager
  resize?: ModelImageResizeOptions
  maxImages?: number
  reviewed?: () => void
}): Promise<{ session: AgentSession; manager: SessionManager; runtime: ModelRuntime; requests: string[] }> {
  const root = makeTempDir('cogent-media-sdk-'), requests: string[] = []
  cleanup.push(() => { removeDir(root); return Promise.resolve() })
  const server = createServer((request: IncomingMessage, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (bytes: string) => { body += bytes })
    request.on('end', () => { requests.push(body); options.reply(response, requests.length) })
  })
  const port = await listenLoopback(server)
  cleanup.push(() => closeLoopback(server))
  const settings = SettingsManager.inMemory({ images: { autoResize: true }, compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false, provider: { maxRetries: 1, maxRetryDelayMs: 1000 } } })
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, modelsStorePath: join(root, 'models-cache.json'), refreshOnCreate: false })
  runtime.registerProvider('media-request-test', { api: 'openai-completions', apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${port}/v1`, models: [{
    id: 'media', name: 'local media test', reasoning: false, input: ['text', 'image'],
    contextWindow: 100000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(options.resize !== undefined || options.maxImages !== undefined ? { inputLimits: {
      images: { maxPerRequest: options.maxImages ?? 16, resize: options.resize }
    } } : {})
  }] })
  const target = runtime.getModel('media-request-test', 'media')
  if (target === undefined) throw new Error('本地测试模型未注册')
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'Local media contract test.' })
  await loader.reload()
  const manager = options.manager ?? SessionManager.inMemory(root)
  const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model: target,
    thinkingLevel: 'off', noTools: 'builtin', resourceLoader: loader, sessionManager: manager, settingsManager: settings,
    customTools: options.reviewed === undefined ? [] : [{ name: 'office_review', label: 'review', description: 'local review contract', parameters: obj({}),
      execute: () => { options.reviewed?.(); return Promise.resolve({ content: [{ type: 'text' as const, text: 'review passed' }], details: {} }) } }]
  })
  cleanup.push(async () => { await session.abort(); session.dispose(); await runtime.settleCredentialWrites() })
  return { session, manager, runtime, requests }
}

describe('Pi真实HTTP重试与图片归一化接缝', () => {
  it('图片限额优先保住当前引用，历史引用配图和文字保持可读', async () => {
    const canvas = createCanvas(16, 16), ctx = canvas.getContext('2d')
    function image(color: string): ImageContent {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      return { type: 'image', data: canvas.toBuffer('image/png').toString('base64'), mimeType: 'image/png' }
    }
    const previous = image('#ff0000'), current = image('#0000ff')
    const f = await localSession({ maxImages: 1, reply: response => { respond(response) } })
    installRequestMediaSeat(f.session, f.manager, {}, f.runtime)
    for (const [id, excerpt, picture] of [
      ['previous-reference', '旧摘录：交货后付款。', previous],
      ['current-reference', '新摘录：验收后付款。', current]
    ] as const) {
      await f.session.agent.prompt({ role: 'user', timestamp: Date.now(), content: [
        { type: 'text', text: markReferenceInput(id, excerpt) },
        { type: 'text', text: '〔引用 1〕选区配图' }, picture
      ] })
    }
    expect(f.requests).toHaveLength(2)
    expect(imageUrls(JSON.parse(f.requests[0]))).toEqual([`data:image/png;base64,${previous.data}`])
    expect(imageUrls(JSON.parse(f.requests[1]))).toEqual([`data:image/png;base64,${current.data}`])
    expect(f.requests[1]).toContain('旧摘录：交货后付款。')
    expect(f.requests[1]).not.toContain('cogent-reference-input:')
    const userMessages = f.manager.buildSessionProjection().messages.filter(message => message.role === 'user')
    const originals = userMessages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'image') : [])
    expect(originals.map(block => block.data)).toEqual([previous.data, current.data])
  })

  it('HTTP503后相同payload重放成功，首个成功assistant已确认回执再执行即时终审', async () => {
    const manager = SessionManager.inMemory(), image = { type: 'image' as const, data: PNG, mimeType: 'image/png' }, sha256 = digest(Buffer.from(PNG, 'base64'))
    manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'render', name: 'office_render', arguments: {} }],
      api: 'openai-completions', provider: 'media-request-test', model: 'media', timestamp: 1, stopReason: 'toolUse',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
    manager.appendMessage({ role: 'toolResult', toolName: 'office_render', toolCallId: 'render', content: [image], isError: false, timestamp: 2 })
    let delivered = false, reviews = 0, payloadCalls = 0
    const f = await localSession({ manager, reviewed: () => { expect(delivered).toBe(true); reviews++ }, reply: (response, ordinal) => {
      if (ordinal === 1) {
        response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '0' })
        response.end(JSON.stringify({ error: { message: 'controlled temporary unavailability', type: 'server_error' } }))
      } else respond(response, ordinal === 2)
    } })
    const receipts: RequestMediaReceipt[] = [{ receiptId: 'receipt', candidateId: 'candidate', callId: 'render', fileSha256: sha256, total: 1, pages: [1], images: [{ page: 1, sha256 }] }]
    f.session.agent.onPayload = () => { payloadCalls++ }
    const originalAgentStream = f.session.agent.streamFunction
    installRequestMediaSeat(f.session, manager, { receipts: () => receipts, confirm: ids => {
      expect(ids).toEqual(['receipt']); delivered = true; receipts.length = 0; return []
    } }, f.runtime)
    expect(f.session.agent.streamFunction).toBe(originalAgentStream)
    await f.session.prompt('Review the rendered page now.')
    expect(reviews).toBe(1)
    expect(f.requests).toHaveLength(3)
    expect(f.requests[0]).toBe(f.requests[1])
    expect(imageUrls(JSON.parse(f.requests[1]))).toHaveLength(1)
    expect(payloadCalls).toBe(2) // HTTP重放不重建prepare/onPayload，只有review与最终文字两个逻辑请求。
    expect(manager.getBranch().filter(entry => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason === 'error')).toEqual([])
  })

  it('真实SDK先归一化累计超过40MiB的用户PNG，再投影并完整发送所有缩图', async () => {
    const canvas = createCanvas(1024, 1024), context = canvas.getContext('2d'), pixels = context.createImageData(1024, 1024)
    let state = 0x134f92ad
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      for (let channel = 0; channel < 3; channel++) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; pixels.data[offset + channel] = state >>> 24 }
      pixels.data[offset + 3] = 255
    }
    context.putImageData(pixels, 0, 0)
    const original = canvas.toBuffer('image/png').toString('base64')
    const images: ImageContent[] = Array.from({ length: 12 }, () => ({ type: 'image', data: original, mimeType: 'image/png' }))
    expect(images.reduce((sum, image) => sum + Buffer.byteLength(image.data), 0)).toBeGreaterThan(HOST_REQUEST_MEDIA_BUDGET_BYTES)
    const f = await localSession({ resize: { maxWidth: 64, maxHeight: 64 }, reply: response => { respond(response) } })
    const observations: RequestMediaObservation[] = []
    const originalAgentStream = f.session.agent.streamFunction
    installRequestMediaSeat(f.session, f.manager, { projected: observation => observations.push(observation) }, f.runtime)
    expect(f.session.agent.streamFunction).toBe(originalAgentStream)
    await f.session.prompt('Inspect every image after normalization.', { images })
    expect(f.requests).toHaveLength(1)
    const sent = imageUrls(JSON.parse(f.requests[0]))
    expect(sent).toHaveLength(images.length)
    expect(Buffer.byteLength(f.requests[0])).toBeLessThan(HOST_REQUEST_MEDIA_BUDGET_BYTES)
    expect(observations[0]).toMatchObject({ sessionRetainedImages: 12, requestSentImages: 12, finalPayloadImages: 12, temporarilyOmittedImages: 0 })
    expect(observations[0].finalPayloadMatchesProjection).toBeUndefined() // 没有待确认Office回执时只观测数量，不伪称完成密码学证明。
    const stored = f.manager.buildSessionProjection().messages.flatMap(message => message.role === 'user' && Array.isArray(message.content) ? message.content.filter(block => block.type === 'image') : [])
    expect(stored).toHaveLength(images.length)
    for (const image of stored) {
      expect(image.data).not.toBe(original)
      expect(Buffer.byteLength(image.data)).toBeLessThan(Buffer.byteLength(original))
    }
    expect(images.every(image => image.data === original)).toBe(true)
    expect(f.manager.getBranch().some(entry => entry.type === 'context_edit')).toBe(false)
  })
})
