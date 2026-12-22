/** 使用构建版 Host 和真实 pi 模型请求验证引用配图、私有观察与重启。 */
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { expect, it } from 'vitest'
import type { AttachmentRef, ReferenceInput, WorkspaceStatusPage } from '../../src/protocol'
import { chunk, closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine } from './_support/harness'

const observed = (title: string): WorkspaceStatusPage => ({
  status: 'ok', observedAt: 1234, revision: 1, panel: 'visible',
  selectedTabId: 'test-tab', visibleTabId: 'test-tab',
  total: 1, omitted: 0, tabs: [{ id: 'test-tab', title, kind: 'browser' }]
})

interface Block {
  type: string
  text?: string
  image_url?: { url: string }
}
interface ModelRequest { model: string; messages: Array<{ role: string; tool_call_id?: string; content?: string | Block[] }> }

const messageText = (message: ModelRequest['messages'][number]): string =>
  typeof message.content === 'string' ? message.content : (message.content ?? []).map(block => block.text ?? '').join('\n')
const workspaceObservationsIn = (payload: ModelRequest): string[] => payload.messages
  .filter(message => message.role === 'user')
  .map(messageText)
  .filter(text => text.includes('<cogent-workspace-observation>'))
const imagesIn = (payload: ModelRequest): Block[] => payload.messages.flatMap(message =>
  Array.isArray(message.content) ? message.content.filter(block => block.type === 'image_url') : [])

async function rgb(block: Block): Promise<number[]> {
  const image = await loadImage(Buffer.from(block.image_url!.url.split(',')[1], 'base64'))
  const canvas = createCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
}

it('重试和本轮续写保留发送时标签、实时结果、原图关系，换模型和重启不恢复旧观察', async () => {
  const home = makeTempDir('cogent-workspace-context-'), source = makeTempDir('cogent-workspace-materials-')
  mkdirSync(join(home, 'pi'), { recursive: true })
  writeFileSync(join(home, 'pi', 'settings.json'), JSON.stringify({ cacheWarming: 'off',
    compaction: { enabled: false, keepRecentTokens: 400 }, retry: { enabled: false,
    provider: { maxRetries: 1, maxRetryDelayMs: 1000 } } }))
  let engine = startEngine(home)
  const requests: ModelRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (buffer: Buffer) => chunks.push(buffer))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      if (requests.length === 1) {
        response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '0' })
        response.end(JSON.stringify({ error: { message: '本地模拟暂时不可用', type: 'server_error' } }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (requests.length === 2) {
        response.write(sse(chunk({ tool_calls: [{ index: 0, id: 'sample-live', type: 'function',
          function: { name: 'workspace_status', arguments: '{}' } }] })))
        response.write(sse(chunk({}, 'tool_calls')))
      } else {
        response.write(sse(chunk({ content: '测试回复' })))
        // 达到输出上限的截断由 Cogent 续写，低于上限的截断由 pi 尝试压缩恢复。
        const truncated = requests.length === 3
        const output = truncated ? 4096 : 1
        response.write(sse(chunk({}, truncated ? 'length' : 'stop',
          { usage: { prompt_tokens: 1, completion_tokens: output, total_tokens: output + 1 } })))
      }
      response.end('data: [DONE]\n\n')
    })
  })
  const synthetic = { before: 'SNAPSHOT_1_8944', after: 'LIVE_2_2216', other: 'OTHER_DRAFT_8891' }
  try {
    const port = await listenLoopback(server)
    const providers = [{ id: 'custom/mock', name: '工作区测试', baseUrl: 'http://127.0.0.1:' + port + '/v1',
      models: [], modelDefs: [{ id: 'mock', input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096 },
        { id: 'mock-text', input: ['text'], contextWindow: 128000, maxTokens: 4096 }] }]
    await initEngine(engine, { client: 'workspace-reference-test', providers })
    const { id: sessionId } = (await engine.send('session.create', { cwd: source, title: '采购条款' })).result!
    expect(sessionId).toBeTypeOf('string')
    const draftId = 'chat-' + sessionId
    const refs: AttachmentRef[] = []
    for (const [index, color] of ['#ff0000', '#0000ff', '#00ff00', '#ffffff'].entries()) {
      const canvas = createCanvas(48, 48), ctx = canvas.getContext('2d')
      ctx.fillStyle = color
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      const path = join(source, index + '.png')
      writeFileSync(path, canvas.toBuffer('image/png'))
      const result = await engine.send<AttachmentRef>('attachments.importPath', { path, draftId: index === 3 ? synthetic.other : draftId })
      expect(result.error).toBeUndefined()
      refs.push(result.result!)
    }
    const makeRef = (refId: string, at: number, excerpt: string, ref: AttachmentRef) => ({
      refId, at, label: refId, excerpt, capturedAt: 100, source: {
        kind: 'office' as const, tabId: 'office-' + refId, viewId: 'view-' + refId, version: 'v1', anchor: 'page:1'
      },
      image: { attachmentId: ref.id, kind: 'selection' as const }
    })
    const references: ReferenceInput = { version: 1, items: [
      { ...makeRef('验收条款'.length.toString(), 2, '验收后 30 天付款', refs[1]), source: {
        kind: 'file', tabId: 'file-contract', origin: 'a'.repeat(64), content: 'b'.repeat(64), anchor: '第 1 页 · 区域',
        target: { kind: 'region', surface: 'pdf', page: 1, x: 0.1, y: 0.2, width: 0.4, height: 0.3 }
      } },
      makeRef('arrival', 3, '到货后 30 天付款', refs[0])
    ] }
    const input = { sessionId, draftId, inputId: 'test-workspace-turn', text: '比较和。', model: 'mock', provider: 'custom/mock',
      attachmentIds: [refs[0].id, refs[2].id, refs[1].id], references }
    const wrongDraft = await engine.send('attachments.saveDraft', { id: draftId, text: '', attachmentIds: [refs[3].id] })
    expect(wrongDraft.error?.message).toContain('不属于')
    expect((await engine.send('agent.submit', input)).error).toBeDefined()
    const accepted = await engine.send('agent.submitDesktop', { input, workspace: { bindingId: 'binding-1', snapshot: observed(synthetic.before) } })
    expect(accepted.error).toBeUndefined()
    const live = await engine.waitEvent('workspace.status.request', params => params.sessionId === sessionId, 25_000)
    expect(live.params.bindingId).toBe('binding-1')
    expect(live.params.offset).toBe(0)
    expect((await engine.send('workspace.status.result', { requestId: live.params.requestId, value: observed(synthetic.after) })).error).toBeUndefined()
    const terminal = await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)
    expect(requests, JSON.stringify({ stopReason: terminal.params.stopReason, reply: terminal.params.messages?.at(-1)?.content })).toHaveLength(4)
    expect(requests[1]).toEqual(requests[0])
    const first = JSON.stringify(requests[0])
    expect(first).toContain(synthetic.before)
    expect(first).not.toContain(synthetic.after)
    expect(first).not.toContain('cogent-reference-input:')
    expect(first).not.toContain('a'.repeat(64))
    expect(first).not.toContain('b'.repeat(64))
    expect(first).toContain('比较〔引用 1〕和〔引用 2〕。')
    const user = requests[0].messages.find(message => Array.isArray(message.content) && message.content.some(block => block.type === 'image_url'))!
    const blocks = user.content as Block[]
    const pictures = blocks.flatMap((block, index) => block.type === 'image_url' ? [{ block, prior: blocks[index - 1]?.text }] : [])
    expect(await Promise.all(pictures.map(({ block }) => rgb(block)))).toEqual([[0, 255, 0], [0, 0, 255], [255, 0, 0]])
    expect(pictures[1].prior).toBe('〔引用 1〕选区配图')
    expect(pictures[2].prior).toBe('〔引用 2〕选区配图')
    for (const request of requests.slice(2)) {
      const body = JSON.stringify(request)
      expect(body.split(synthetic.before)).toHaveLength(2)
      expect(body.split(synthetic.after)).toHaveLength(2)
      const toolResults = request.messages.filter(message => message.role === 'tool' && message.tool_call_id === 'sample-live')
      expect(toolResults).toHaveLength(1)
      expect(messageText(toolResults[0])).toBe('标签详情仅在发起查询的回合内提供。')
      const observations = workspaceObservationsIn(request)
      expect(observations.some(text => text.includes(synthetic.before))).toBe(true)
      expect(observations.some(text => text.includes(synthetic.after))).toBe(true)
      expect(imagesIn(request)).toEqual(imagesIn(requests[0]))
    }
    expect(JSON.stringify(engine.events)).not.toContain(synthetic.before)
    expect(JSON.stringify(engine.events)).not.toContain(synthetic.after)

    const repeated = await engine.send('agent.submitDesktop', { input })
    expect(repeated.result).toEqual(accepted.result)
    expect((await engine.send('agent.submitDesktop', { input: { ...input, text: '不同内容' } })).error).toBeDefined()
    const durable = await engine.send('session.messages', { sessionId })
    const message = durable.result?.messages?.find(message => message.role === 'user')
    expect(message).toMatchObject({ content: input.text, references })
    expect(JSON.stringify(durable)).not.toContain(synthetic.before)
    expect(JSON.stringify(durable)).not.toContain(synthetic.after)
    const files = readdirSync(join(home, 'pi', 'sessions'), { recursive: true }).map(String).filter(name => name.endsWith('.jsonl'))
    for (const file of files) {
      const transcript = readFileSync(join(home, 'pi', 'sessions', file), 'utf8')
      expect(transcript).not.toContain(synthetic.before)
      expect(transcript).not.toContain(synthetic.after)
    }
    await engine.stop()
    engine = startEngine(home)
    await initEngine(engine, { client: 'workspace-reference-restart', providers })
    expect((await engine.send('session.messages', { sessionId })).result?.messages?.find(user => user.role === 'user'))
      .toMatchObject({ content: input.text, references })
    expect((await engine.send('agent.desktopSubmission', { sessionId, inputId: input.inputId })).result).toMatchObject({ status: 'accepted' })
    const textInput = { ...input, inputId: 'text-only-turn', model: 'mock-text', attachmentIds: [refs[1].id, refs[0].id] }
    expect((await engine.send('agent.submitDesktop', { input: textInput })).error?.message).toContain('仅发文字')
    expect((await engine.send('agent.desktopSubmission', { sessionId, inputId: textInput.inputId })).result).toEqual({ status: 'missing' })
    expect(requests).toHaveLength(4)
    const textReferences: ReferenceInput = { version: 1, items: references.items.map(item => ({ ...item,
      image: { ...item.image!, textOnly: true } })) }
    expect((await engine.send('agent.submitDesktop', { input: { ...textInput, references: textReferences } })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)
    const textRequest = requests[4]
    expect(textRequest.model).toBe('mock-text')
    expect(imagesIn(textRequest)).toEqual([])
    expect(JSON.stringify(textRequest)).toContain('仅发送文字，图像保留在历史')
    expect((await engine.send('session.messages', { sessionId })).result?.messages?.find(user => user.turnId === textInput.inputId))
      .toMatchObject({ content: textInput.text, references: textReferences })

    expect((await engine.send('agent.submit', { sessionId, text: '下一轮', model: 'mock', provider: 'custom/mock' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)
    expect(requests).toHaveLength(6)
    expect(requests[5].model).toBe('mock')
    expect(imagesIn(requests[5])).toEqual(imagesIn(requests[0]))
    for (const request of requests.slice(4)) {
      expect(JSON.stringify(request)).not.toContain(synthetic.before)
      expect(JSON.stringify(request)).not.toContain(synthetic.after)
    }

    // 保留较新的长消息，将更早的配图和查询回合移出模型上下文。
    const filler = '这个测试回合用于保留最近的上下文。'.repeat(180)
    expect((await engine.send('agent.submit', { sessionId, text: filler, model: 'mock' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)
    const summaryRequestIndex = requests.length
    const compact = await engine.send('session.compact', { sessionId }, 25_000)
    expect(compact.error).toBeUndefined()
    const summaryRequest = requests[summaryRequestIndex]
    expect(JSON.stringify(summaryRequest)).toContain('<conversation>')
    expect(JSON.stringify(summaryRequest)).not.toContain(synthetic.after)
    expect(imagesIn(summaryRequest)).toHaveLength(0)
    expect((await engine.send('agent.submit', { sessionId, text: '检查压缩后的历史', model: 'mock' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)
    const followup = requests.at(-1)!
    expect(JSON.stringify(followup)).toContain('compacted into the following summary')
    expect(JSON.stringify(followup)).not.toContain(synthetic.before)
    expect(JSON.stringify(followup)).not.toContain(synthetic.after)
    expect(followup.messages.filter(item => item.role === 'tool')).toHaveLength(0)
    expect(imagesIn(followup)).toHaveLength(0)
    const history = (await engine.send('session.messages', { sessionId })).result?.messages
    expect(history?.find(user => user.turnId === input.inputId)).toMatchObject({ references })
    const original = await engine.send<{ path: string }>('attachments.resolve', { id: refs[1].id })
    expect(original.error).toBeUndefined()
    expect(readFileSync(original.result!.path)).toEqual(readFileSync(join(source, '1.png')))
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
    removeDir(source)
  }
}, 90_000)

it('文件、差异、网页和两种面板引用混发可在 Host 强退后按原输入身份对账', async () => {
  const home = makeTempDir('cogent-mixed-reference-recovery-')
  let engine = startEngine(home)
  const requests: ModelRequest[] = []
  const server = createServer((request, response) => {
    const pieces: Buffer[] = []
    request.on('data', (piece: Buffer) => pieces.push(piece))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(pieces).toString('utf8')) as ModelRequest)
      // 收到完整模型请求后保留流，切中 Host 已受理、回复尚未入转录的窗口。
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.flushHeaders()
    })
  })
  try {
    const port = await listenLoopback(server)
    const providers = [{ id: 'custom/mock', name: '混合引用', baseUrl: 'http://127.0.0.1:' + port + '/v1',
      models: [], modelDefs: [{ id: 'mock', input: ['text', 'image'] }] }]
    const init = () => initEngine(engine, { client: 'mixed-reference-recovery', providers })
    await init()
    const { id: sessionId } = (await engine.send('session.create', { cwd: home })).result!
    const draftId = 'chat-' + sessionId, inputId = 'mixed-reference-turn'
    const picPath = fileURLToPath(new URL('../fixtures/附件兼容/一像素.png', import.meta.url))
    const picture = (await engine.send<AttachmentRef>('attachments.importPath', { path: picPath, draftId })).result!
    const references: ReferenceInput = { version: 1, items: [{
      at: 0, capturedAt: 1, refId: 'file-ref', label: '合同.pdf', excerpt: '用户核对的条款',
      source: { kind: 'file', tabId: 'file-tab', origin: 'a'.repeat(64), content: 'b'.repeat(64), anchor: '第 1 页 · 区域',
        target: { kind: 'region', surface: 'pdf', page: 1, x: 0.1, y: 0.1, width: 0.4, height: 0.4 } },
      image: { attachmentId: picture.id, kind: 'selection' }
    }, {
      at: 0, capturedAt: 2, refId: 'web-ref', label: '报销', excerpt: '保存草稿',
      source: { kind: 'web', tabId: 'web-tab', viewId: 'web-view', page: '1'.repeat(32), document: '2'.repeat(32),
        frames: ['3'.repeat(32)], anchor: '保存草稿', target: { kind: 'element', tag: 'button',
          identity: '4'.repeat(32), context: '5'.repeat(32), key: '6'.repeat(32) } }
    }, {
      at: 2, capturedAt: 3, refId: 'diff-ref', label: '规则.ts', excerpt: 'const limit = 500',
      source: { kind: 'diff', tabId: 'diff-tab', turnId: 'original-change', revision: 1, changeId: 'rule-change',
        side: 'before', content: '6'.repeat(64), anchor: '修改前 · 第 1 行',
        target: { kind: 'code', start: 0, end: 17, line: 1, endLine: 1, context: '7'.repeat(64) } }
    }, {
      at: 3, capturedAt: 4, refId: 'office-ref', label: '预览面板', excerpt: '独立办公面板选段',
      source: { kind: 'office', tabId: 'office-tab', viewId: 'office-view', version: 'v1', anchor: '第 2 页' }
    }, {
      at: 4, capturedAt: 5, refId: 'app-ref', label: '快照', excerpt: '应用只读快照',
      source: { kind: 'mcp-app', server: 'synthetic-panel', resourceLabel: '工具结果', anchor: '单据' }
    }] }
    const input = { sessionId, draftId, inputId, text: '核对两处引用', references,
      attachmentIds: [picture.id], provider: 'custom/mock', model: 'mock' }
    const receipt = () => engine.send('agent.desktopSubmission', { sessionId, inputId })

    await engine.crash()
    engine = startEngine(home)
    await init()
    expect((await receipt()).result).toEqual({ status: 'missing' })
    expect((await engine.send('agent.submitDesktop', { input })).error).toBeUndefined()
    await expect.poll(() => requests.length, { timeout: 25_000 }).toBe(1)
    const providerInput = JSON.stringify(requests[0].messages)
    for (const excerpt of references.items.map(item => item.excerpt)) expect(providerInput).toContain(excerpt)
    expect(providerInput).toContain('修改前 · 第 1 行')
    expect(providerInput).not.toContain('synthetic-panel')
    expect((await receipt()).result).toMatchObject({ status: 'accepted' })
    await engine.crash()
    engine = startEngine(home)
    await init()

    expect((await receipt()).result).toMatchObject({ status: 'accepted' })
    const history = (await engine.send('session.messages', { sessionId })).result?.messages
    expect(history?.filter(message => message.role === 'user' && message.turnId === inputId)).toEqual([
      expect.objectContaining({ content: input.text, references })
    ])
    expect((await engine.send('agent.submitDesktop', { input })).error).toBeUndefined()
    expect(requests).toHaveLength(1)
    const image = (await engine.send<{ path: string }>('attachments.resolve', { id: picture.id })).result
    expect(readFileSync(image!.path)).toEqual(readFileSync(picPath))
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
  }
}, 80_000)

it('模型在新一轮复用工具调用 ID 时只回填当前查询的结果', async () => {
  const home = makeTempDir('cogent-workspace-repeated-call-')
  const engine = startEngine(home)
  const requests: ModelRequest[] = []
  const callId = 'reused-workspace-call'
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (bytes: Buffer) => chunks.push(bytes))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      const tool = requests.length % 2 === 1
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(sse(chunk(tool ? { tool_calls: [{ index: 0, id: callId, type: 'function',
        function: { name: 'workspace_status', arguments: '{}' } }] } : { content: '已核对工作区' })))
      response.write(sse(chunk({}, tool ? 'tool_calls' : 'stop')))
      response.end('data: [DONE]\n\n')
    })
  })
  try {
    const port = await listenLoopback(server)
    await initEngine(engine, { client: 'workspace-repeated-call', providers: [{ id: 'custom/mock', name: '工作区测试',
      baseUrl: `http://127.0.0.1:${port}/v1`, models: [], modelDefs: [{ id: 'mock', input: ['text'] }] }] })
    const { id: sessionId } = (await engine.send<{ id: string }>('session.create', { cwd: home })).result!
    const titles = ['LIVE_OLD_2120', 'LIVE_CURRENT_8474']
    for (const [index, title] of titles.entries()) {
      const bindingId = `binding-${index}`
      const input = { sessionId, draftId: `chat-${sessionId}`, inputId: `turn-${index}`,
        text: `看看现在的工作区 ${index}`, provider: 'custom/mock', model: 'mock' }
      expect((await engine.send('agent.submitDesktop', { input, workspace: { bindingId, snapshot: observed('发送时') } })).error).toBeUndefined()
      const live = await engine.waitEvent('workspace.status.request', params => params.bindingId === bindingId, 25_000)
      expect((await engine.send('workspace.status.result', { requestId: live.params.requestId, value: observed(title) })).error).toBeUndefined()
      await engine.waitEvent('run.completed', params => params.turnId === input.inputId, 25_000)
    }
    expect(requests).toHaveLength(4)
    const results = (index: number) => requests[index].messages.filter(message => message.role === 'tool')
    expect(results(1)).toHaveLength(1)
    expect(messageText(results(1)[0])).toBe('标签详情仅在发起查询的回合内提供。')
    expect(workspaceObservationsIn(requests[1]).some(text => text.includes(titles[0]))).toBe(true)
    expect(results(3)).toHaveLength(2)
    expect(results(3).every(message => messageText(message) === '标签详情仅在发起查询的回合内提供。')).toBe(true)
    const current = workspaceObservationsIn(requests[3])
    expect(current.some(text => text.includes(titles[1]))).toBe(true)
    expect(JSON.stringify(requests[3])).not.toContain(titles[0])
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
  }
}, 90_000)

it('请求设置阻止已受理的配图时写入缺图提示，停止在途查询后无需重发原输入', async () => {
  const home = makeTempDir('cogent-workspace-block-images-')
  const source = makeTempDir('cogent-workspace-block-images-source-')
  mkdirSync(join(home, 'pi'), { recursive: true })
  writeFileSync(join(home, 'pi', 'settings.json'), JSON.stringify({ images: { blockImages: true }, cacheWarming: 'off' }))
  const engine = startEngine(home)
  const requests: ModelRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (bytes: Buffer) => chunks.push(bytes))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      const tool = requests.length === 2
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(sse(chunk(tool ? { tool_calls: [{ index: 0, id: 'wait-for-workspace', type: 'function',
        function: { name: 'workspace_status', arguments: '{}' } }] } : { content: '收到文字' })))
      response.write(sse(chunk({}, tool ? 'tool_calls' : 'stop')))
      response.end('data: [DONE]\n\n')
    })
  })
  try {
    const port = await listenLoopback(server)
    await initEngine(engine, { client: 'workspace-media-blocked', providers: [{ id: 'custom/mock', name: '工作区测试',
      baseUrl: `http://127.0.0.1:${port}/v1`, models: [], modelDefs: [{ id: 'mock', input: ['text', 'image'] }] }] })
    const { id: sessionId } = (await engine.send<{ id: string }>('session.create', { cwd: source })).result!
    const draftId = `chat-${sessionId}`
    const path = join(source, 'selection.png')
    writeFileSync(path, readFileSync(fileURLToPath(new URL('../fixtures/附件兼容/一像素.png', import.meta.url))))
    const { result: picture, error } = await engine.send<AttachmentRef>('attachments.importPath', { path, draftId })
    expect(error).toBeUndefined()
    const references: ReferenceInput = { version: 1, items: [{ at: 0, refId: 'contract', label: '合同', excerpt: '已核对付款条件',
      capturedAt: 1, source: { kind: 'office', viewId: 'doc', tabId: 'tab', version: 'v1', anchor: 'page:1' },
      image: { attachmentId: picture!.id, kind: 'selection' } }] }
    const input = { sessionId, draftId, provider: 'custom/mock', model: 'mock', inputId: 'missing-image', text: '核对引用',
      attachmentIds: [picture!.id], references }
    expect((await engine.send('agent.submitDesktop', { input })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.turnId === input.inputId, 25_000)
    expect(requests).toHaveLength(1)
    expect(imagesIn(requests[0])).toEqual([])
    expect(JSON.stringify(requests[0])).toContain('已核对付款条件')
    expect(engine.events.filter(event => event.method === 'message.referencePicturesOmitted').map(event => event.params))
      .toEqual([{ sessionId, turnId: input.inputId }])
    const user = (await engine.send('session.messages', { sessionId })).result?.messages?.find(message => message.turnId === input.inputId)
    expect(user).toMatchObject({ references, referencePicturesOmitted: true })

    const next = { ...input, inputId: 'stopped-query', text: '查询当前标签' }
    const workspace = { bindingId: 'stop-binding', snapshot: observed('SELECTED_481') }
    expect((await engine.send('agent.submitDesktop', { input: next, workspace })).error).toBeUndefined()
    const live = await engine.waitEvent('workspace.status.request', params => params.bindingId === workspace.bindingId, 25_000)
    expect((await engine.send('agent.abort', { sessionId })).result).toEqual({ aborted: true })
    await engine.waitEvent('workspace.status.cancel', params => params.requestId === live.params.requestId, 25_000)
    const stopped = await engine.waitEvent('run.failed', params => params.turnId === next.inputId, 25_000)
    expect(stopped.params.reason).toBe('aborted')
    expect((await engine.send('workspace.status.result', { requestId: live.params.requestId, value: observed('LATE_827') })).error).toBeUndefined()
    expect((await engine.send('agent.submitDesktop', { input: next })).error).toBeUndefined()
    expect(requests).toHaveLength(2)
    const conversation = (await engine.send('session.messages', { sessionId })).result?.messages
    expect(conversation?.filter(message => message.role === 'user').map(message => message.turnId)).toEqual([input.inputId, next.inputId])
    expect(JSON.stringify(conversation)).not.toContain('SELECTED_481')
    expect(JSON.stringify(conversation)).not.toContain('LATE_827')
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
    removeDir(source)
  }
}, 90_000)
