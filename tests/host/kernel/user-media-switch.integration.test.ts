/** 真实用户附件受理链：跨能力保留已入树像素与原件引用，不把按初次路由归一化误称自动升档。 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createCanvas } from '@napi-rs/canvas'
import { imageSize } from 'image-size'
import { InMemoryCredentialStore, type ImageContent } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProtocolEvents } from '../../../src/protocol'
import { InspectStore, JsonStorageDriver } from '../../../src/host/storage'
import { ApprovalRegistry } from '../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../src/host/runtime/mcp/config'
import { ProjectRegistry } from '../../../src/host/runtime/project'
import { SessionManager } from '../../../src/host/runtime/session/manager'
import { SkillStore } from '../../../src/host/runtime/skills/store'
import { findPiTranscriptFile, readSessionBranch } from '../../../src/host/kernel/transcript'

const PROVIDER = 'custom/user-media-switch', MODEL = 'media-switch'
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
let root: string, sourceRoot: string, server: Server, manager: SessionManager, runtime: ModelRuntime
let requests: string[], terminals: Array<{ method: string; params: ProtocolEvents['run.completed'] | ProtocolEvents['run.failed'] }>, endpoint: string

function nativeImages(payload: string): Buffer[] {
  const body = JSON.parse(payload) as { messages: Array<{ content?: unknown }> }
  return body.messages.flatMap(message => Array.isArray(message.content) ? message.content.flatMap((block: { type?: string; image_url?: { url: string } }) => {
    const data = block.type === 'image_url' ? /^data:image\/[^;]+;base64,(.*)$/.exec(block.image_url?.url ?? '')?.[1] : undefined
    return data === undefined ? [] : [Buffer.from(data, 'base64')]
  }) : [])
}
function configure(input: Array<'text' | 'image'>): void {
  manager.syncCustomProviders([{ id: PROVIDER, name: '用户媒体切换本地回环', baseUrl: endpoint, models: [],
    modelDefs: [{ id: MODEL, reasoning: false, input, contextWindow: 128_000, maxTokens: 4096 }] }], [])
}
async function submit(sessionId: string, text: string, attachmentIds: string[] = []): Promise<void> {
  const expected = terminals.length + 1
  manager.submit(sessionId, text, MODEL, 'off', PROVIDER, attachmentIds)
  await vi.waitFor(() => expect(terminals).toHaveLength(expected), { timeout: 15_000, interval: 10 })
  expect(terminals.at(-1)?.method, JSON.stringify(terminals.at(-1))).toBe('run.completed')
}
function branch(sessionId: string) {
  const file = findPiTranscriptFile(root, root, sessionId)
  if (file === undefined) throw new Error('真实附件会话没有持久化转录')
  return readSessionBranch(file, root, sessionId)
}
function storedImages(sessionId: string): ImageContent[] {
  return branch(sessionId).flatMap(entry => entry.type === 'message' && entry.message.role === 'user' && Array.isArray(entry.message.content)
    ? entry.message.content.filter((block): block is ImageContent => block.type === 'image') : [])
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cogent-user-media-home-'))
  sourceRoot = mkdtempSync(join(tmpdir(), 'cogent-user-media-source-'))
  requests = []; terminals = []
  server = createServer((request, response) => {
    let body = ''; request.on('data', bytes => { body += String(bytes) })
    request.on('end', () => {
      requests.push(body)
      const frame = (delta: object, finish: string | null) => ({ id: 'media-switch', object: 'chat.completion.chunk', created: 0, model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }] })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify(frame({ content: '本地能力验证完成' }, null))}\n\n`)
      response.write(`data: ${JSON.stringify({ ...frame({}, 'stop'), usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', done) })
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const auth = new InMemoryCredentialStore()
  await auth.modify(PROVIDER, () => Promise.resolve({ type: 'api_key', key: 'local-test-key' }))
  runtime = await ModelRuntime.create({ credentials: auth, modelsPath: null, modelsStorePath: join(root, 'models-cache.json'), refreshOnCreate: false })
  const credentials = new CredentialRegistry(); credentials.set(PROVIDER, 'local-test-key')
  const storage = new JsonStorageDriver(root)
  manager = new SessionManager(credentials, storage, (method, params) => {
    if (method === 'run.completed' || method === 'run.failed') terminals.push({ method, params: params as ProtocolEvents['run.completed'] | ProtocolEvents['run.failed'] })
  }, new ProjectRegistry(storage), new ApprovalRegistry(root), new McpConfigStore(root), new SkillStore(root, join(root, 'agents')), new InspectStore(root), runtime, root)
  manager.titleSettings.set({ enabled: false }); configure(['text', 'image'])
})

afterEach(async () => {
  manager.disposeAll(); await runtime.settleCredentialWrites()
  server.closeAllConnections(); await new Promise<void>(done => { server.close(() => done()) })
  expect(resolve(root, '..')).toBe(resolve(tmpdir())); expect(resolve(sourceRoot, '..')).toBe(resolve(tmpdir()))
  rmSync(root, { recursive: true, force: true }); rmSync(sourceRoot, { recursive: true, force: true })
})

describe('用户上传入口的同会话媒体事实与能力切换', () => {
  it('A已有图经文本B再回A摘要恢复，B期间新增图原件与会话权限保留且不虚称自动补图', async () => {
    const first = readFileSync(resolve('tests/fixtures/附件兼容/一像素.png'))
    const secondCanvas = createCanvas(32, 24), context = secondCanvas.getContext('2d')
    context.fillStyle = '#1866bb'; context.fillRect(0, 0, 32, 24)
    const second = secondCanvas.toBuffer('image/png')
    writeFileSync(join(sourceRoot, 'first.png'), first); writeFileSync(join(sourceRoot, 'second.png'), second)
    const a = await manager.attachments.importPath(join(sourceRoot, 'first.png')), b = await manager.attachments.importPath(join(sourceRoot, 'second.png'))
    const id = manager.create({ cwd: root }).id
    await submit(id, 'A识图模型上传第一张', [a.id])
    const firstSent = nativeImages(requests[0]); expect(firstSent).toHaveLength(1); expect(digest(firstSent[0])).toBe(digest(first))
    configure(['text']); await submit(id, 'B文本能力期间上传第二张', [b.id])
    expect(nativeImages(requests[1])).toHaveLength(0)
    const users = manager.messages(id).filter(message => message.role === 'user')
    expect(users[1].attachments).toEqual([b])
    expect(manager.attachments.forSession(b.id, id)).toEqual(b)
    expect(() => manager.attachments.forSession(b.id, 'unrelated-session')).toThrow('不属于当前会话')
    const prepared = await manager.attachments.prepareForSend('local', [manager.attachments.forSession(b.id, id)], new AbortController().signal)
    expect(digest(readFileSync(prepared[0].locator))).toBe(b.sha256)
    expect(b.sha256).toBe(digest(second))
    configure(['text', 'image']); await submit(id, '切回A，不重新附加图片')
    const restored = nativeImages(requests[2]); expect(restored.map(digest)).toEqual(firstSent.map(digest))
    expect(restored.map(digest)).not.toContain(b.sha256)
    expect(storedImages(id).map(image => digest(Buffer.from(image.data, 'base64')))).toEqual(firstSent.map(digest))
    expect(manager.messages(id).filter(message => message.role === 'user')[1].attachments).toEqual([b])
    expect(branch(id).some(entry => entry.type === 'context_edit')).toBe(false)
  })

  it('窄resize上传后宽能力继续保留已归一化像素，原件摘要独立保留可授权读取', async () => {
    const canvas = createCanvas(320, 240), context = canvas.getContext('2d')
    context.fillStyle = '#a63917'; context.fillRect(0, 0, 320, 240); context.fillStyle = '#ffffff'; context.fillRect(12, 18, 110, 70)
    const original = canvas.toBuffer('image/png'), source = join(sourceRoot, 'resize-source.png'); writeFileSync(source, original)
    const ref = await manager.attachments.importPath(source)
    const model = runtime.getModel(PROVIDER, MODEL)
    if (model === undefined) throw new Error('本地测试模型不存在')
    model.inputLimits = { images: { resize: { maxWidth: 64, maxHeight: 64 } } }
    const id = manager.create({ cwd: root }).id
    await submit(id, '窄模型上传图片', [ref.id])
    const narrow = nativeImages(requests[0]); expect(narrow).toHaveLength(1)
    expect(imageSize(narrow[0]).width).toBeLessThanOrEqual(64); expect(imageSize(narrow[0]).height).toBeLessThanOrEqual(64)
    expect(digest(narrow[0])).not.toBe(ref.sha256)
    configure(['text', 'image']); await submit(id, '改为宽能力但不重附原图')
    expect(nativeImages(requests[1]).map(digest)).toEqual(narrow.map(digest))
    expect(storedImages(id).map(image => digest(Buffer.from(image.data, 'base64')))).toEqual(narrow.map(digest))
    const prepared = await manager.attachments.prepareForSend('local', [manager.attachments.forSession(ref.id, id)], new AbortController().signal)
    const recoveredOriginal = readFileSync(prepared[0].locator)
    expect(digest(recoveredOriginal)).toBe(ref.sha256); expect(digest(recoveredOriginal)).toBe(digest(original))
    expect(imageSize(recoveredOriginal)).toMatchObject({ width: 320, height: 240 })
    expect(manager.messages(id).find(message => message.role === 'user')?.attachments).toEqual([ref])
    expect(branch(id).some(entry => entry.type === 'context_edit')).toBe(false)
  })
})
