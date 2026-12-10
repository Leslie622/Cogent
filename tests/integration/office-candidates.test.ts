/** 真 Host/pi 工具回合 + 实际办公 worker：最终工具确认、送图凭据与冻结交付字节必须贯通。 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { createCanvas } from '@napi-rs/canvas'
import type { TurnOutputs } from '../../src/shared/outputs'
import { chunk, closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine, type EngineHandle } from './_support/harness'

interface RequestBody { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }
type Reply = { tool: string; args: Record<string, unknown>; id?: string } | string
type Action = Reply | ((request: RequestBody) => Reply)
const home = makeTempDir('cogent-office-candidate-home-'), workspace = makeTempDir('cogent-office-candidate-ws-')
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const loBinary = resolve('resources/runtime/toolchain', target, 'engines/libreoffice/program', process.platform === 'win32' ? 'soffice.exe' : 'soffice')
const nativeReady = existsSync(resolve('resources/runtime/toolchain', target, 'runtime.json')) && existsSync(loBinary)
const requests: RequestBody[] = [], serverErrors: string[] = []
let actions: Action[] = [], engine: EngineHandle
const server = createServer((request, response) => {
  let body = ''
  request.on('data', bytes => { body += String(bytes) })
  request.on('end', () => {
    let reply: Reply
    try {
      const payload = JSON.parse(body) as RequestBody
      requests.push(payload)
      const action = actions.shift() ?? 'done'
      reply = typeof action === 'function' ? action(payload) : action
    } catch (error) {
      serverErrors.push(error instanceof Error ? error.message : String(error))
      reply = 'mock request assertion failed'
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (typeof reply === 'string') {
      response.write(sse(chunk({ content: reply }))); response.write(sse(chunk({}, 'stop')))
    } else {
      response.write(sse(chunk({ tool_calls: [{ index: 0, id: reply.id ?? randomUUID(), type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] })))
      response.write(sse(chunk({}, 'tool_calls')))
    }
    response.end('data: [DONE]\n\n')
  })
})

function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(text).join('\n')
  if (typeof value === 'object' && value !== null && 'text' in value) return text(value.text)
  return ''
}
function field(request: RequestBody, key: string): string {
  const contents = request.messages.map(message => text(message.content)).join('\n')
  const found = [...contents.matchAll(new RegExp(`"${key}"\\s*:\\s*"([^"\\r\\n]+)"`, 'g'))].at(-1)?.[1]
  if (found === undefined) throw new Error(`模型公开工具正文缺少 ${key}；不能从 Host 内部 details 偷取凭据`)
  return found
}
function prepared(request: RequestBody): { candidateId: string; snapshots: string[] } {
  for (const message of request.messages.toReversed()) {
    const first = text(message.content).split('\n')[0]
    if (!first.startsWith('{') || !first.includes('"snapshots"')) continue
    return JSON.parse(first) as { candidateId: string; snapshots: string[] }
  }
  throw new Error(`模型未收到 office_prepare 的冻结路径：${request.messages.filter(message => message.role === 'tool').map(message => text(message.content)).slice(-1).join('\n').slice(-2000)}`)
}
const skill: Action = { tool: 'skill', args: { name: 'bundled:pdf:pdf' } }
const report = (source: string, id = 'report'): Reply => ({ tool: 'report_outputs', args: { deliverables: [{ path: source, note: '办公候选集成交付' }] }, id })
async function createSession(): Promise<string> {
  const created = await engine.send<{ id: string }>('session.create', { cwd: workspace, permissionMode: 'auto' })
  expect(created.error).toBeUndefined()
  return created.result!.id
}
async function submit(sessionId: string, model = 'image'): Promise<void> {
  const result = await engine.send('agent.submit', { sessionId, text: '核对并交付办公文件', model, provider: 'custom/mock', thinkingLevel: 'off' })
  expect(result.error).toBeUndefined()
  await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 60_000)
  expect(serverErrors).toEqual([])
}
async function outputs(sessionId: string): Promise<TurnOutputs[]> {
  const result = await engine.send<TurnOutputs[]>('outputs.get', { sessionId })
  expect(result.error).toBeUndefined()
  return result.result!
}
function completed(sessionId: string, callId: string) {
  return engine.events.find(event => event.method === 'tool.completed' && event.params.sessionId === sessionId && event.params.callId === callId)?.params
}
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function requestImages(request: RequestBody): string[] {
  return request.messages.flatMap(message => !Array.isArray(message.content) ? [] : message.content.flatMap((block: { type?: string; image_url?: { url: string } }) => {
    const match = block.type === 'image_url' ? /^data:[^;]+;base64,(.*)$/.exec(block.image_url?.url ?? '') : null
    return match === null ? [] : [digest(Buffer.from(match[1], 'base64'))]
  }))
}
interface TranscriptEntry {
  type: string; id: string; customType?: string; data?: { kind?: string; receiptId?: string; assistantEntryId?: string }
  message?: { role: string; toolCallId?: string; content?: string | Array<{ type: string; data?: string }> }
}
function transcript(sessionId: string): TranscriptEntry[] {
  const sessions = join(home, 'pi', 'sessions'), files = readdirSync(sessions).flatMap(directory => readdirSync(join(sessions, directory))
    .filter(name => name.endsWith(`_${sessionId}.jsonl`)).map(name => join(sessions, directory, name)))[0]
  return readFileSync(files, 'utf8').trim().split('\n').map(line => JSON.parse(line) as TranscriptEntry)
}

beforeAll(async () => {
  if (!nativeReady) return
  const port = await listenLoopback(server)
  engine = startEngine(home, { COGENT_BUNDLED_PLUGINS_DIR: resolve('resources/plugins'), COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime'), COGENT_OFFICE_WORKER: resolve('out/main/office-worker.js') })
  await initEngine(engine, { client: 'office-candidate-integration', initializeTimeoutMs: 60_000, providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: [], modelDefs: [
    { id: 'image', input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 4096 },
    { id: 'text', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096 }
  ] }] })
  const pdf = await PDFDocument.create()
  const canvas = createCanvas(240, 240), context = canvas.getContext('2d'), pixels = context.createImageData(240, 240)
  for (let index = 0; index < pixels.data.length; index += 4) {
    pixels.data[index] = (index * 13) % 251; pixels.data[index + 1] = (index * 7) % 239; pixels.data[index + 2] = (index * 29) % 241; pixels.data[index + 3] = 255
  }
  context.putImageData(pixels, 0, 0)
  const illustration = await pdf.embedPng(canvas.toBuffer('image/png'))
  for (const number of [1, 2]) {
    const page = pdf.addPage([420, 460]); page.drawText(`Candidate evidence page ${number}`, { x: 16, y: 410, size: 12 })
    page.drawImage(illustration, { x: 20, y: 80, width: 350, height: 300 })
  }
  for (const name of ['frozen.pdf', 'stale.pdf', 'text.pdf']) writeFileSync(join(workspace, name), await pdf.save())
}, 75_000)
afterAll(async () => { if (nativeReady) { await engine.stop(); await closeLoopback(server) }; removeDir(home); removeDir(workspace) })

describe.skipIf(!nativeReady)('办公候选真实产品接线', () => {
  it('公开工具送图与审阅确认后交付同摘要冻结稿，终态不重采原件且证据随清单持久化', async () => {
    serverErrors.length = 0
    const sessionId = await createSession(), source = join(workspace, 'frozen.pdf'), original = readFileSync(source), offset = requests.length
    let candidateId = '', receiptId = '', snapshot = ''
    actions = [skill, { tool: 'office_prepare', args: { inputs: [source] }, id: 'prepare' }, request => {
      const candidate = prepared(request); candidateId = candidate.candidateId; snapshot = candidate.snapshots[0]
      return { tool: 'office_render', args: { input: snapshot, scale: 0.5 }, id: 'render' }
    }, request => {
      receiptId = field(request, 'renderReceiptId')
      expect(JSON.stringify(request.messages)).toContain('data:image/png;base64,')
      return { tool: 'office_review', args: { candidateId, receiptIds: [receiptId], content: 'pass', visual: 'pass', note: '检查两页正文与数值，全部页图无阻塞缺陷' }, id: 'review' }
    }, report(source), () => { writeFileSync(source, 'source changed after confirmed declaration'); return 'done' }]
    await submit(sessionId)
    expect(actions).toEqual([])
    // 首次携带页图的请求直接返回review，下一请求已是report：不允许先误拒再多跑一轮。
    expect(requests.length - offset).toBe(6)
    for (const id of ['prepare', 'render', 'review', 'report']) expect(completed(sessionId, id)?.isError, id).toBe(false)
    expect(requests[offset].tools?.map(tool => tool.function.name)).toContain('office_prepare')
    expect(requests[offset + 1].tools?.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['office_prepare', 'office_review', 'office_render']))
    const [doc] = await outputs(sessionId), item = doc.published[0]
    expect(doc).toMatchObject({ state: 'ready', outcome: 'completed' })
    expect(item.copy).toMatchObject({ status: 'saved', sha256: digest(original) })
    expect(item.office).toMatchObject({ candidateId, members: [item.outputId] })
    expect(item.office!.checks.filter(check => check.required).every(check => check.status === 'pass')).toBe(true)
    expect(item.office!.evidence.map(evidence => evidence.kind)).toEqual(expect.arrayContaining(['inspection', 'page-image', 'model-review']))
    expect(item.office!.evidence.filter(evidence => evidence.kind === 'page-image')).toHaveLength(2)
    for (const evidence of item.office!.evidence) {
      const bytes = readFileSync(join(home, 'outputs/v1', evidence.relativePath))
      expect(bytes.byteLength).toBe(evidence.size); expect(digest(bytes)).toBe(evidence.sha256)
      if (evidence.kind === 'model-review') expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({ candidateId, source: 'model-review', receipts: [{ id: receiptId, pages: [1, 2], fileSha256: digest(original) }] })
    }
    const observed = await engine.send<{ entries: Array<{ seq: number; kind: string }> }>('inspect.entries', { sessionId })
    const projectedRequests = await Promise.all(observed.result!.entries.filter(entry => entry.kind === 'api.request').map(entry => engine.send<{
      blocks: Array<{ name: string; content: string }>; binary?: Array<{ sha256: string; bytes: number; base64: string }>
    }>('inspect.entry', { sessionId, seq: entry.seq })))
    const projection = projectedRequests.map(reply => reply.result!).find(detail => (detail.binary?.length ?? 0) > 0)
    expect(projection?.blocks[0].name).toContain('请求观测投影')
    expect(projection!.blocks[0].content).toContain('$cogentBinary')
    for (const binary of projection!.binary!) {
      const bytes = Buffer.from(binary.base64, 'base64')
      expect(bytes.length).toBe(binary.bytes); expect(digest(bytes)).toBe(binary.sha256)
      // 真正发往模型的请求仍携带图片，只有 inspect 副本被替换为摘要。
      expect(JSON.stringify(requests.slice(offset))).toContain(binary.base64)
    }
    expect(item.copy.status === 'saved' && readFileSync(join(home, 'outputs/v1', item.copy.relativePath))).toEqual(original)
    expect(existsSync(snapshot)).toBe(false)
    const entries = transcript(sessionId), delivered = entries.find(entry => entry.customType === 'cogent.office-preview.v1' && entry.data?.kind === 'model_delivered')
    expect(delivered?.data?.receiptId).toBe(receiptId)
    const assistant = entries.find(entry => entry.id === delivered?.data?.assistantEntryId)
    expect(assistant?.message?.role).toBe('assistant')
    expect(entries.indexOf(assistant!)).toBeLessThan(entries.indexOf(delivered!))
  }, 90_000)

  it('同会话image→text→image保留同一批页图SHA，原始JSONL不产生永久媒体编辑且重启仍恢复', async () => {
    serverErrors.length = 0
    const sessionId = await createSession(), source = join(workspace, 'text.pdf')
    let original: string[] = []
    actions = [skill, { tool: 'office_render', args: { input: source, scale: 0.5 }, id: 'switch-render' }, request => {
      original = requestImages(request)
      expect(original).toHaveLength(2)
      return '保存本轮视觉上下文'
    }]
    await submit(sessionId)
    expect(completed(sessionId, 'switch-render')?.isError).toBe(false)
    actions = [request => { expect(requestImages(request)).toEqual([]); return '本轮文本模型继续' }]
    await submit(sessionId, 'text')
    actions = [request => { expect(requestImages(request)).toEqual(original); return '切回识图模型看到相同原图' }]
    await submit(sessionId)
    const beforeRestart = transcript(sessionId)
    expect(beforeRestart.filter(entry => entry.type === 'context_edit')).toEqual([])
    const stored = beforeRestart.flatMap(entry => {
      const content = entry.message?.content
      return Array.isArray(content) ? content.filter(block => block.type === 'image').map(block => digest(Buffer.from(block.data!, 'base64'))) : []
    })
    expect(stored).toEqual(original)
    const projected = beforeRestart.find(entry => entry.customType === 'cogent.media-projection.v1')
    expect(projected).toBeDefined()

    await engine.stop()
    engine = startEngine(home, { COGENT_BUNDLED_PLUGINS_DIR: resolve('resources/plugins'), COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime'), COGENT_OFFICE_WORKER: resolve('out/main/office-worker.js') })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('mock provider 未监听回环端口')
    await initEngine(engine, { client: 'office-media-restart', initializeTimeoutMs: 60_000, providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${address.port}/v1`, models: [], modelDefs: [
      { id: 'image', input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 4096 },
      { id: 'text', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096 }
    ] }] })
    actions = [request => { expect(requestImages(request)).toEqual(original); return '重启后仍看到同一原图' }]
    await submit(sessionId)
    expect(transcript(sessionId).filter(entry => entry.type === 'context_edit')).toEqual([])
  }, 120_000)

  it('上回合凭据与文本模型省图均不能建立认证或沿用视觉通过', async () => {
    serverErrors.length = 0
    const sessionId = await createSession(), source = join(workspace, 'stale.pdf')
    let candidateId = '', receiptId = ''
    actions = [skill, { tool: 'office_prepare', args: { inputs: [source] } }, request => {
      const candidate = prepared(request); candidateId = candidate.candidateId
      return { tool: 'office_render', args: { input: candidate.snapshots[0], scale: 0.5 } }
    }, request => { receiptId = field(request, 'renderReceiptId'); return 'first turn done' }]
    await submit(sessionId)
    expect(await outputs(sessionId)).toEqual([])
    actions = [{ tool: 'office_review', args: { candidateId, receiptIds: [receiptId], content: 'pass', visual: 'pass', note: '试图沿用上一回合审阅' }, id: 'stale-review' }, report(source, 'ordinary-report'), 'done']
    await submit(sessionId)
    expect(completed(sessionId, 'stale-review')?.isError).toBe(true)
    expect((await outputs(sessionId))[0].published[0].office).toBeUndefined()

    const textSession = await createSession(), textSource = join(workspace, 'text.pdf'), requestOffset = requests.length
    actions = [skill, { tool: 'office_prepare', args: { inputs: [textSource] } }, request => {
      const candidate = prepared(request); candidateId = candidate.candidateId
      return { tool: 'office_render', args: { input: candidate.snapshots[0], scale: 0.5 }, id: 'text-render' }
    }, request => {
      expect(request.messages.map(message => text(message.content)).join('\n')).toContain('已省略图像内容')
      return { tool: 'office_review', args: { candidateId, receiptIds: [], content: 'pass', visual: 'pass', note: '没有实际收到图像，不能凭口述认证' }, id: 'text-review' }
    }, report(textSource, 'text-report'), 'done']
    await submit(textSession, 'text')
    expect(completed(textSession, 'text-render')?.isError).toBe(false)
    expect(completed(textSession, 'text-review')?.isError).toBe(true)
    expect(completed(textSession, 'text-report')?.isError).toBe(true)
    expect(await outputs(textSession)).toEqual([])
    expect(JSON.stringify(requests.slice(requestOffset))).not.toContain('data:image/png;base64,')
  }, 120_000)
})
