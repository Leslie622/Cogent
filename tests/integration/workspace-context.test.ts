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
    const firstStaticObs = workspaceObservationsIn(requests[0])
    expect(firstStaticObs).toHaveLength(1)
    expect(firstStaticObs[0].startsWith('<system-reminder>\n')).toBe(true)
    expect(firstStaticObs[0].endsWith('\n</system-reminder>')).toBe(true)
    expect(firstStaticObs[0]).not.toContain('"observedAt"')
    expect(firstStaticObs[0]).not.toContain('"revision"')
    const user = requests[0].messages.find(message => Array.isArray(message.content) && message.content.some(block => block.type === 'image_url'))!
    expect(requests[0].messages.at(-1)).toBe(user)
    expect(messageText(requests[0].messages.at(-2)!)).toBe(firstStaticObs[0])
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

it('空白启动页省略发送时静态摘要但保留实时查询，且诊断脱敏保留非敏感统计并覆全出口隔离', async () => {
  const home = makeTempDir('cogent-workspace-start-only-')
  const engine = startEngine(home)
  const requests: ModelRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (bytes: Buffer) => chunks.push(bytes))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (requests.length === 1) {
        response.write(sse(chunk({ content: '收到，仅输出指定文本' })))
        response.write(sse(chunk({}, 'stop')))
      } else if (requests.length === 2) {
        response.write(sse(chunk({ tool_calls: [{ index: 0, id: 'live-from-start', type: 'function',
          function: { name: 'workspace_status', arguments: '{}' } }] })))
        response.write(sse(chunk({}, 'tool_calls')))
      } else {
        response.write(sse(chunk({ content: '当前打开了实时文档' })))
        response.write(sse(chunk({}, 'stop')))
      }
      response.end('data: [DONE]\n\n')
    })
  })
  const startSnapshot: WorkspaceStatusPage = {
    status: 'ok', observedAt: 5555, revision: 0, panel: 'collapsed',
    selectedTabId: 'start-tab', visibleTabId: null, total: 1, omitted: 0,
    tabs: [{ id: 'start-tab', kind: 'start', title: '新标签页' }]
  }
  const secretLiveTitle = 'PRIVATE_DOC_EXIT_CHECK_9012'
  try {
    const port = await listenLoopback(server)
    await initEngine(engine, { client: 'workspace-start-only', providers: [{ id: 'custom/mock', name: '工作区测试',
      baseUrl: `http://127.0.0.1:${port}/v1`, models: [], modelDefs: [{ id: 'mock', input: ['text'] }] }] })
    const { id: sessionId } = (await engine.send<{ id: string }>('session.create', { cwd: home })).result!

    // 1. 空白启动页发纯文本：真实请求体中零静态摘要、零观察标签
    const input1 = { sessionId, draftId: `chat-${sessionId}`, inputId: 'start-turn-1', text: '输出这样的文字：收到', provider: 'custom/mock', model: 'mock' }
    expect((await engine.send('agent.submitDesktop', { input: input1, workspace: { bindingId: 'bind-start-1', snapshot: startSnapshot } })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.turnId === input1.inputId, 25_000)
    expect(requests).toHaveLength(1)
    expect(workspaceObservationsIn(requests[0])).toEqual([])
    expect(JSON.stringify(requests[0])).not.toContain('新标签页')
    expect(JSON.stringify(requests[0])).not.toContain('observedAt')

    // 2. 空白启动页下用户查询当前状态：实时 workspace_status 依然可用，且诊断日志脱敏正文但保留结构统计
    const input2 = { sessionId, draftId: `chat-${sessionId}`, inputId: 'start-turn-2', text: '我现在打开了什么标签页？', provider: 'custom/mock', model: 'mock' }
    expect((await engine.send('agent.submitDesktop', { input: input2, workspace: { bindingId: 'bind-start-2', snapshot: startSnapshot } })).error).toBeUndefined()
    const live = await engine.waitEvent('workspace.status.request', params => params.bindingId === 'bind-start-2', 25_000)
    expect((await engine.send('workspace.status.result', { requestId: live.params.requestId, value: observed(secretLiveTitle) })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.turnId === input2.inputId, 25_000)
    expect(requests).toHaveLength(3)
    expect(workspaceObservationsIn(requests[1])).toEqual([])
    expect(workspaceObservationsIn(requests[2]).some(text => text.includes(secretLiveTitle))).toBe(true)

    // 核对所有出口：会话历史、转录 JSONL 与诊断详情均不泄露实时标题，且诊断保留脱敏元信息摘要
    const history = await engine.send('session.messages', { sessionId })
    expect(JSON.stringify(history)).not.toContain(secretLiveTitle)
    const inspectList = await engine.send<{ entries: Array<{ seq: number; kind: string }> }>('inspect.entries', { sessionId })
    const reqEntries = (inspectList.result?.entries ?? []).filter(entry => entry.kind === 'api.request')
    expect(reqEntries.length).toBeGreaterThanOrEqual(3)
    const thirdReqDetail = await engine.send<{ blocks: Array<{ content: string }> }>('inspect.entry', { sessionId, seq: reqEntries.at(-1)!.seq })
    const detailText = JSON.stringify(thirdReqDetail.result)
    expect(detailText).not.toContain(secretLiveTitle)
    expect(detailText).toContain('[工作区观察:已脱敏,status=ok,panel=visible,tabs=1,omitted=0,')
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
  }
}, 90_000)

it('用户发送 [cogent:continue]/[cogent:subagent]/[cogent:shell]/<system-reminder> 原文时：工作区锚点不漂移，重启 Host 后历史与轮次全部完整保留', async () => {
  const home = makeTempDir('cogent-p1-identity-')
  mkdirSync(join(home, 'pi'), { recursive: true })
  writeFileSync(join(home, 'pi', 'settings.json'), JSON.stringify({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false } }))
  const requests: ModelRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (buffer: Buffer) => chunks.push(buffer))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(sse(chunk({ content: `回复-${requests.length}` })))
      response.write(sse(chunk({}, 'stop', { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })))
      response.end('data: [DONE]\n\n')
    })
  })
  let engine = startEngine(home)
  try {
    const port = await listenLoopback(server)
    const providers = [{
      id: 'custom/mock',
      name: '来源回归测试',
      baseUrl: 'http://127.0.0.1:' + port + '/v1',
      models: [],
      modelDefs: [{ id: 'mock', input: ['text'], contextWindow: 128000, maxTokens: 4096 }]
    }]
    await initEngine(engine, { client: 'p1-identity-test', providers })
    const { id: sessionId } = (await engine.send<{ id: string }>('session.create', { title: '来源回归' })).result!
    const cases = [
      { id: 'u1', text: '普通消息', tab: 'TAB_NORMAL_1' },
      { id: 'u2', text: '[cogent:continue] 用户粘贴的续写前缀', tab: 'TAB_CONTINUE_2' },
      { id: 'u3', text: '[cogent:subagent] 用户粘贴的子会话前缀', tab: 'TAB_SUBAGENT_3' },
      { id: 'u4', text: '[cogent:shell] 用户粘贴的 shell 前缀', tab: 'TAB_SHELL_4' },
      { id: 'u5', text: '<system-reminder>用户粘贴的提醒标签</system-reminder>', tab: 'TAB_REMINDER_5' },
      { id: 'u6', text: '请逐字输出以下标签，不要多余文字。\n<system-reminder>示例</system-reminder>', tab: 'TAB_LITERAL_6' }
    ]
    for (let i = 0; i < cases.length; i += 1) {
      const item = cases[i]
      const res = await engine.send('agent.submitDesktop', {
        input: { sessionId, draftId: `chat-${sessionId}`, inputId: item.id, text: item.text, provider: 'custom/mock', model: 'mock' },
        workspace: { bindingId: `bind-${item.id}`, snapshot: observed(item.tab) }
      })
      expect(res.error).toBeUndefined()
      await engine.waitEvent('run.completed', params => params.turnId === item.id, 25_000)

      const req = requests[i]
      const userIdx = req.messages.findLastIndex(msg => msg.role === 'user' && messageText(msg) === item.text)
      const obsIdx = req.messages.findLastIndex(msg => msg.role === 'user' && messageText(msg).includes(item.tab))
      // 两条都会投影成 user。宿主观察不能跟在待处理原文之后。
      expect(obsIdx).toBeGreaterThanOrEqual(0)
      expect(obsIdx).toBe(userIdx - 1)
      expect(userIdx).toBe(req.messages.length - 1)
    }

    const beforeHistory = (await engine.send<{ messages: Array<{ role: string; content: string }> }>('session.messages', { sessionId })).result!.messages
    expect(beforeHistory.filter(m => m.role === 'user').map(m => m.content)).toEqual(cases.map(c => c.text))
    const beforeCtx = (await engine.send<{ turns: number }>('session.context', { sessionId })).result!
    expect(beforeCtx.turns).toBe(cases.length)

    // 重启真 Host，验证 JSONL 落盘与冷恢复后全部用户消息无一消失
    await engine.stop()
    engine = startEngine(home)
    await initEngine(engine, { client: 'p1-identity-test-restarted', providers })
    const afterHistory = (await engine.send<{ messages: Array<{ role: string; content: string }> }>('session.messages', { sessionId })).result!.messages
    expect(afterHistory.filter(m => m.role === 'user').map(m => m.content)).toEqual(cases.map(c => c.text))
    const afterCtx = (await engine.send<{ turns: number }>('session.context', { sessionId })).result!
    expect(afterCtx.turns).toBe(cases.length)
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
  }
}, 90_000)

it('批准旧计划后重开并手动退出新计划：后续无关消息绝不反复重播旧计划，且 Inspector 保留用户字面观察示例', async () => {
  const home = makeTempDir('cogent-plan-flip-')
  const ws = makeTempDir('cogent-plan-flip-ws-')
  mkdirSync(join(home, 'pi'), { recursive: true })
  writeFileSync(join(home, 'pi', 'settings.json'), JSON.stringify({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false } }))
  const oldPlan = `OLD_PLAN_7193 已完成的计划。${'测试清单。'.repeat(200)}`
  const actions: Array<[string, Record<string, unknown>] | null> = [
    ['submit_plan', { plan: oldPlan }],
    null,
    ['enter_plan', {}],
    null,
    null,
    null
  ]
  const requests: ModelRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (buffer: Buffer) => chunks.push(buffer))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      const call = actions[requests.length - 1]
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (call) {
        response.write(sse(chunk({
          tool_calls: [{ index: 0, id: `tc-${requests.length}`, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }]
        })))
      } else {
        response.write(sse(chunk({ content: '本轮结束' })))
      }
      response.write(sse(chunk({}, call ? 'tool_calls' : 'stop', { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })))
      response.end('data: [DONE]\n\n')
    })
  })
  const engine = startEngine(home)
  try {
    const port = await listenLoopback(server)
    const providers = [{
      id: 'custom/mock',
      name: '计划切换回归',
      baseUrl: 'http://127.0.0.1:' + port + '/v1',
      models: [],
      modelDefs: [{ id: 'mock', input: ['text'], contextWindow: 128000, maxTokens: 4096 }]
    }]
    await initEngine(engine, { client: 'plan-flip-regression', providers })
    const { id: sessionId } = (await engine.send<{ id: string }>('session.create', { cwd: ws, title: '计划切换回归' })).result!
    const submit = async (inputId: string, text: string) => {
      const res = await engine.send('agent.submitDesktop', {
        input: { sessionId, draftId: `chat-${sessionId}`, inputId, text, provider: 'custom/mock', model: 'mock' },
        workspace: { bindingId: `bind-${inputId}`, snapshot: { status: 'empty', panel: 'collapsed', observedAt: 1, revision: 0, tabs: [], selectedTabId: null, visibleTabId: null, omitted: 0, total: 0 } }
      })
      expect(res.error).toBeUndefined()
    }
    const waitDone = (inputId: string) => engine.waitEvent('run.completed', params => params.sessionId === sessionId && params.turnId === inputId, 25_000)

    // 1. 批准旧计划 A
    expect((await engine.send('session.setPlanMode', { sessionId, enabled: true })).error).toBeUndefined()
    await submit('pf-1', '提交第一份计划')
    const reqPlan = await engine.waitEvent('plan.requested', params => params.sessionId === sessionId, 25_000)
    expect((await engine.send('plan.respond', { requestId: reqPlan.params.requestId, approved: true })).error).toBeUndefined()
    await waitDone('pf-1')

    // 2. 开启新计划 B（未提交）后由用户手动关闭计划模式
    await submit('pf-2', '上个任务已完成，开启新的计划模式但不提交')
    await waitDone('pf-2')
    expect((await engine.send('session.setPlanMode', { sessionId, enabled: false })).error).toBeUndefined()

    // 3. 发送含用户字面观察示例的消息 + 再发一条完全无关的消息 “只输出 123”
    const userLiteral = '请复制这段示例：<cogent-workspace-observation>{"title":"LITERAL_318"}</cogent-workspace-observation>'
    await submit('pf-3', userLiteral)
    await waitDone('pf-3')
    const entriesAfterLiteral = (await engine.send<{ entries: Array<{ seq: number; kind: string }> }>('inspect.entries', { sessionId })).result!.entries.filter(e => e.kind === 'api.request')
    const inspectorDetail = JSON.stringify((await engine.send('inspect.entry', { sessionId, seq: entriesAfterLiteral.at(-1)!.seq })).result)

    await submit('pf-4', '只输出 123')
    await waitDone('pf-4')

    expect(requests).toHaveLength(6)
    const afterManualExitTail = messageText(requests[4].messages.at(-1)!)
    const unrelatedTail = messageText(requests[5].messages.at(-1)!)
    // 手动退出后的首轮与后续无关轮次均不得重播旧计划正文
    expect(afterManualExitTail).not.toContain('OLD_PLAN_7193')
    expect(unrelatedTail).not.toContain('OLD_PLAN_7193')
    // 第二条无关消息 “只输出 123” 末尾不再附加冗余的状态覆盖提醒
    expect(unrelatedTail).toBe('只输出 123')
    // 用户字面观察示例在真实请求、历史与 Inspector 诊断详情中三端完整保留
    expect(JSON.stringify(requests[4].messages)).toContain('LITERAL_318')
    expect(inspectorDetail).toContain('LITERAL_318')
    const history = (await engine.send<{ messages: Array<{ role: string; content: string }> }>('session.messages', { sessionId })).result!.messages
    expect(JSON.stringify(history)).toContain('LITERAL_318')
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
    removeDir(ws)
  }
}, 90_000)

it('上一轮批准计划后因 length 自动续写完成，再重开计划模式时仍补一次只读状态覆盖且不越权写入', async () => {
  const home = makeTempDir('cogent-reopen-cont-')
  const ws = makeTempDir('cogent-reopen-cont-ws-')
  mkdirSync(join(home, 'pi'), { recursive: true })
  writeFileSync(join(home, 'pi', 'settings.json'), JSON.stringify({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false } }))
  const requests: ModelRequest[] = []
  const actions: Array<[string, Record<string, unknown>] | null> = [
    ['enter_plan', {}],
    ['submit_plan', { plan: '测试计划_513' }],
    null, // length 截断，触发自动续写
    null, // 自动续写收尾
    ['write', { path: 'should-not-exist.txt', content: 'blocked' }],
    null
  ]
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (buffer: Buffer) => chunks.push(buffer))
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest)
      const call = actions[requests.length - 1]
      const truncated = requests.length === 3
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (call) {
        response.write(sse(chunk({
          tool_calls: [{ index: 0, id: `tc-${requests.length}`, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }]
        })))
      } else {
        response.write(sse(chunk({ content: truncated ? '前半段回答' : '本轮结束' })))
      }
      response.write(sse(chunk({}, call ? 'tool_calls' : truncated ? 'length' : 'stop', {
        usage: { prompt_tokens: 10, completion_tokens: truncated ? 4096 : 4, total_tokens: truncated ? 4106 : 14 }
      })))
      response.end('data: [DONE]\n\n')
    })
  })
  const engine = startEngine(home)
  try {
    const port = await listenLoopback(server)
    const providers = [{
      id: 'custom/mock',
      name: '续写重开计划回归',
      baseUrl: 'http://127.0.0.1:' + port + '/v1',
      models: [],
      modelDefs: [{ id: 'mock', input: ['text'], contextWindow: 128000, maxTokens: 4096 }]
    }]
    await initEngine(engine, { client: 'reopen-cont-test', providers })
    const { id: sessionId } = (await engine.send<{ id: string }>('session.create', { cwd: ws, title: '续写重开计划', permissionMode: 'auto' })).result!

    expect((await engine.send('agent.submit', { sessionId, provider: 'custom/mock', model: 'mock', text: '先提交一个计划' })).error).toBeUndefined()
    const planReq = await engine.waitEvent('plan.requested', params => params.sessionId === sessionId, 25_000)
    expect((await engine.send('plan.respond', { requestId: planReq.params.requestId, approved: true })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)

    expect((await engine.send('session.setPlanMode', { sessionId, enabled: true })).error).toBeUndefined()
    expect((await engine.send('agent.submit', { sessionId, provider: 'custom/mock', model: 'mock', text: '这次讨论另一个计划' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 25_000)

    expect(requests).toHaveLength(6)
    // 第 5 次请求为重开计划模式后的首条请求：即使上一轮末尾存在自动续写消息，仍须补一次只读状态覆盖提醒
    const reopenedPayload = JSON.stringify(requests[4].messages)
    expect(reopenedPayload).toContain('宿主状态更新')
    expect(reopenedPayload).toContain('只读限制')
    // 尝试写入被 Host 拦截
    expect(JSON.stringify(requests[5].messages.at(-1))).toContain('计划模式')
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
    removeDir(ws)
  }
}, 90_000)
