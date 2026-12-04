/** 构建后 Host + 真实 stdio 办公 MCP + 原生 worker；模型用 SSE 桩验证同回合延迟注册，不宣称真模型验收。 */
import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { PDFDocument } from 'pdf-lib'
import { Document, Packer, Paragraph } from 'docx'
import PptxGenJS from 'pptxgenjs'
import ExcelJS from 'exceljs'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import type { PluginListResult, McpAppsPrepareResult } from '../../src/protocol'
import type { FileViewContext, FileViewLease } from '../../src/shared/file-views'
import { OfficeRuntimeOwner } from '../../src/host/runtime/office/runtime-owner'
import { initEngine, startEngine, makeTempDir, removeDir, listenLoopback, closeLoopback, sse, chunk, testEngineNode, type EngineHandle } from './_support/harness'

const home = makeTempDir('cogent-office-home-'), ws = makeTempDir('cogent-office-ws-')
const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages?: Array<{ role: string; content: unknown }> }> = []
let actions: Array<{ name: string; args: Record<string, unknown> } | string> = []
const llm = createServer((request, response) => {
  let text = ''; request.on('data', bytes => { text += String(bytes) }); request.on('end', () => {
    requests.push(JSON.parse(text) as typeof requests[number]); const action = actions.shift() ?? 'done'
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (typeof action === 'string') { response.write(sse(chunk({ content: action }))); response.write(sse(chunk({}, 'stop'))) }
    else {
      const name = action.name.startsWith('page:') ? requests.at(-1)?.tools?.find(tool => tool.function.name.includes(`__${action.name.slice(5)}_`))?.function.name ?? action.name : action.name
      response.write(sse(chunk({ tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(action.args) } }] }))); response.write(sse(chunk({}, 'tool_calls')))
    }
    response.end('data: [DONE]\n\n')
  })
})
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const nativeReady = existsSync(resolve('resources/runtime/toolchain', target, 'runtime.json')) && existsSync(resolve('node_modules', `@deepseek-ai/libreoffice-kit-${process.platform}-${process.arch}${process.platform === 'linux' ? '-glibc' : ''}`, 'prebuilds.json'))
let engine: EngineHandle
let plugins: PluginListResult['plugins'] = []
beforeAll(async () => {
  if (!nativeReady) return
  engine = startEngine(home, { COGENT_BUNDLED_PLUGINS_DIR: resolve('resources/plugins'), COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime'), COGENT_OFFICE_WORKER: resolve('out/main/office-worker.js') })
  const port = await listenLoopback(llm)
  // 此套启用随包工具链，握手前必须完成逐文件摘要校验，沿用产品的 60 秒启动预算。
  await initEngine(engine, { client: 'office-integration', initializeTimeoutMs: 60_000, providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }] })
  const list = await engine.send<PluginListResult>('plugins.list', {})
  expect(list.error).toBeUndefined(); plugins = list.result!.plugins
  const pdf = await PDFDocument.create(); pdf.addPage().drawText('Office integration PDF'); writeFileSync(join(ws, 'sample.pdf'), await pdf.save())
  writeFileSync(join(ws, 'sample.docx'), await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('文档集成验证 Integration')] }] })))
  const deck = new PptxGenJS(); deck.addSlide().addText('幻灯片 Integration', { x: 1, y: 1, w: 8, h: 1 }); await deck.writeFile({ fileName: join(ws, 'sample.pptx') })
  const workbook = new ExcelJS.Workbook(); const sheet = workbook.addWorksheet('数据'); sheet.getCell('A1').value = 40; sheet.getCell('A2').value = 2; sheet.getCell('A3').value = { formula: 'A1+A2', result: 0 }; await workbook.xlsx.writeFile(join(ws, 'sample.xlsx'))
}, 75_000)
afterAll(async () => { if (nativeReady) { await engine.stop(); await closeLoopback(llm) }; removeDir(home); removeDir(ws) })

describe.skipIf(!nativeReady)('内置办公全链（需 prepare:toolchain 与目标平台原生包）', () => {
  it('多节 DOCX 渲染与最终 PDF 分页及像素一致，产物可在同会话回流', async () => {
    const source = join(ws, 'three-sections.docx')
    writeFileSync(source, await Packer.toBuffer(new Document({ sections: Array.from({ length: 3 }, (_v, index) => ({
      children: [new Paragraph(`Section ${index + 1}: first page`), new Paragraph({ text: `Section ${index + 1}: second page`, pageBreakBefore: true })]
    })) })))
    const original = readFileSync(source)
    const hostRoot = makeTempDir('cogent-office-pagination-')
    const owner = new OfficeRuntimeOwner({ hostRoot, workerPath: resolve('out/main/office-worker.js'), nodeBin: testEngineNode() })
    try {
      const converted = await owner.convert({ path: source }, 'pdf', undefined, undefined, 'pagination')
      const pdf = converted.files.find(file => file.path.endsWith('.pdf'))!
      const generated = owner.resolveSessionOutput('pagination', pdf.path)!
      expect(owner.resolveSessionOutput('other-session', pdf.path)).toBeUndefined()
      const rendered = await owner.render({ path: source }, { scale: 0.5 }, undefined, 'pagination')
      const fromPdf = await owner.render(generated, { scale: 0.5 }, undefined, 'pagination')
      expect(converted.details?.pageCount).toBe(6)
      expect(rendered.details).toMatchObject({ totalPages: 6, pageLayout: 'pdf', rasterEngine: 'pdfium' })
      const hashes = (result: typeof rendered) => result.files.filter(file => file.mime === 'image/png').map(file => createHash('sha256').update(readFileSync(file.path)).digest('hex'))
      expect(hashes(rendered)).toHaveLength(6)
      expect(hashes(rendered)).toEqual(hashes(fromPdf))
      expect(readFileSync(source)).toEqual(original)
    } finally {
      await owner.dispose()
      removeDir(hostRoot)
    }
  }, 60_000)

  it('XLSX 默认打印布局包含单元格数据区域外的图表', async () => {
    const hostRoot = makeTempDir('cogent-office-chart-')
    const owner = new OfficeRuntimeOwner({ hostRoot, workerPath: resolve('out/main/office-worker.js'), nodeBin: testEngineNode() })
    try {
      // 本项目用 openpyxl 合成：A1:B4 四行数据，红色柱状图锚定 D10，无显式 print_area。
      const result = await owner.render({ path: resolve('tests/fixtures/附件兼容/数据区外图表.xlsx') }, { scale: 1 })
      let redPixels = 0
      for (const file of result.files.filter(file => file.mime === 'image/png')) {
        const image = await loadImage(file.path), canvas = createCanvas(image.width, image.height), context = canvas.getContext('2d')
        context.drawImage(image, 0, 0)
        const pixels = context.getImageData(0, 0, image.width, image.height).data
        for (let n = 0; n < pixels.length; n += 4) if (pixels[n] > 180 && pixels[n + 1] < 100 && pixels[n + 2] < 100) redPixels++
      }
      expect(result.details).toMatchObject({ pageLayout: 'pdf', rasterEngine: 'pdfium' })
      expect(redPixels).toBeGreaterThan(200)
    } finally { await owner.dispose(); removeDir(hostRoot) }
  }, 60_000)

  it('四包发现，四格式文件租约→stdio MCP→OfficeRuntimeOwner→只读页面资源', async () => {
    expect(plugins.filter(plugin => plugin.sourceKind === 'bundled').map(plugin => plugin.name).sort()).toEqual(['documents', 'pdf', 'presentations', 'spreadsheets'])
    const context = await engine.send<FileViewContext>('fileViews.registerContext', { windowId: 1, scopeId: 'draft:office', roots: [{ id: 'office-root', path: ws, name: 'office', kind: 'directory' }] })
    expect(context.error).toBeUndefined()
    for (const [name, extension] of [['pdf', 'pdf'], ['documents', 'docx'], ['presentations', 'pptx'], ['spreadsheets', 'xlsx']]) {
      const plugin = plugins.find(plugin => plugin.name === name)!, surface = plugin.surfaces[0]
      expect(plugin.diagnostics.filter(item => item.level === 'error')).toEqual([])
      const lease = await engine.send<FileViewLease>('fileViews.acquire', { windowId: 1, source: { kind: 'context', contextId: context.result!.contextId, path: join(ws, `sample.${extension}`) }, operationId: randomUUID() })
      expect(lease.error).toBeUndefined()
      // pluginId 为可选提示；Host 必须采用服务解析出的权威身份。
      const panel = await engine.send<McpAppsPrepareResult>('mcpApps.prepare', { windowId: 1, docGen: 1, sessionId: 'draft:office', serverName: surface.serverName, resourceUri: surface.resourceUri, launchMode: 'file-route', fileLeaseId: lease.result!.leaseId })
      if (panel.error !== undefined) console.error('MCP runtime diagnostics', JSON.stringify(await engine.send('mcp.list', { cwd: home })))
      expect(panel.error, JSON.stringify(panel.error)).toBeUndefined()
      const instance = panel.result!, result = instance.initialToolResult!.structuredContent as { viewId: string; readOnly: boolean; pages: Array<{ uri: string }>; textUri: string }
      expect(result.readOnly).toBe(true); expect(result.pages.length).toBeGreaterThan(0)
      const image = await engine.send<{ contents: Array<{ mimeType: string; blob: string }> }>('mcpApps.readResource', { instanceId: instance.instanceId, token: instance.token, generation: instance.generation, uri: result.pages[0].uri })
      expect(image.error).toBeUndefined(); expect(image.result!.contents[0].mimeType).toBe('image/png')
      expect(Buffer.from(image.result!.contents[0].blob, 'base64').subarray(1, 4).toString()).toBe('PNG')
      const call = (toolName: string, args: Record<string, unknown>) => engine.send<{ isError?: boolean; structuredContent: Record<string, unknown> }>('mcpApps.callTool', { ...instance, toolName, args })
      const read = await call('read_document', { viewId: instance.instanceId, limit: 1 })
      expect(read.error).toBeUndefined(); expect(read.result!.isError).not.toBe(true)
      const blocks = read.result!.structuredContent.blocks as Array<{ anchor: string; text: string }>
      expect(blocks.length).toBeGreaterThan(0)
      const query = extension === 'xlsx' ? '40' : 'integration'
      const search = await call('search_document', { viewId: instance.instanceId, query })
      expect((search.result!.structuredContent.hits as Array<{ anchor: string }>).at(0)?.anchor).toBeTypeOf('string')
      const show = await call('show_in_viewer', { viewId: instance.instanceId, anchor: blocks[0].anchor, quote: blocks[0].text.trim() })
      expect(show.result!.isError).not.toBe(true)
      expect(show.result!.structuredContent).toMatchObject({ viewId: instance.instanceId, reveal: true, revealSeq: 1 })
      await call('report_view', { seq: 10, anchor: blocks[0].anchor, text: 'new selection' })
      await call('report_view', { seq: 9, text: 'late old selection' })
      const view = await call('get_view', { viewId: instance.instanceId })
      expect((view.result!.structuredContent.views as unknown[])[0]).toMatchObject({ viewId: instance.instanceId, report: { seq: 10, text: 'new selection' } })
      expect(plugin.skills.map(skill => skill.name).sort()).toEqual([extension, `${extension}-viewer`].sort())
      const closed = await engine.send('mcpApps.close', { instanceId: instance.instanceId, generation: instance.generation })
      expect(closed.error).toBeUndefined()
      const late = await engine.send('mcpApps.readResource', { instanceId: instance.instanceId, token: instance.token, generation: instance.generation, uri: result.pages[0].uri })
      expect(late.error).toBeDefined()
      await engine.send('fileViews.release', { windowId: 1, leaseId: lease.result!.leaseId })
    }
  }, 90_000)

  it('模型 skill 路径与显式技能路径都在同回合声明并实际调用 office_recalculate', async () => {
    const viewer = await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'auto' })
    const viewerOffset = requests.length; actions = ['viewer-only']
    await engine.send('agent.submit', { sessionId: viewer.result!.id, text: 'review only', model: 'mock', skills: [{ name: 'xlsx-viewer', pluginId: 'bundled:spreadsheets', ref: 'bundled:spreadsheets:xlsx-viewer' }] })
    await engine.waitEvent('run.completed', params => params.sessionId === viewer.result!.id, 60_000)
    expect(requests[viewerOffset]?.tools?.map(tool => tool.function.name)).not.toContain('office_recalculate')
    const session = await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'auto' })
    expect(session.error).toBeUndefined(); const id = session.result!.id
    actions = [{ name: 'skill', args: { name: 'bundled:spreadsheets:xlsx' } }, { name: 'office_recalculate', args: { input: join(ws, 'sample.xlsx') } }, 'done']
    const offset = requests.length
    await engine.send('agent.submit', { sessionId: id, text: 'load office skill then recalculate', model: 'mock' })
    await engine.waitEvent('run.completed', params => params.sessionId === id, 60_000)
    const names = (index: number) => requests[index]?.tools?.map(tool => tool.function.name) ?? []
    expect(names(offset)).not.toContain('office_recalculate')
    expect(names(offset + 1)).toContain('office_recalculate')
    const officeIds = new Set(engine.events.filter(event => event.method === 'tool.started' && event.params.sessionId === id && event.params.name === 'office_recalculate').map(event => event.params.callId))
    const completed = engine.events.filter(event => event.method === 'tool.completed' && event.params.sessionId === id && officeIds.has(event.params.callId))
    expect(completed.at(-1)?.params.isError).not.toBe(true)
    expect(completed.length, JSON.stringify(engine.events.filter(event => event.params.sessionId === id && event.method.startsWith('tool.')))).toBe(1)

    const explicit = await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'auto' })
    actions = [{ name: 'office_recalculate', args: { input: join(ws, 'sample.xlsx') } }, 'done']
    const explicitOffset = requests.length
    await engine.send('agent.submit', { sessionId: explicit.result!.id, text: 'recalculate', model: 'mock', skills: [{ name: 'xlsx', pluginId: 'bundled:spreadsheets', ref: 'bundled:spreadsheets:xlsx' }] })
    await engine.waitEvent('run.completed', params => params.sessionId === explicit.result!.id, 60_000)
    expect(names(explicitOffset)).toContain('office_recalculate')
    const explicitIds = new Set(engine.events.filter(event => event.method === 'tool.started' && event.params.sessionId === explicit.result!.id && event.params.name === 'office_recalculate').map(event => event.params.callId))
    const explicitCalls = engine.events.filter(event => event.method === 'tool.completed' && event.params.sessionId === explicit.result!.id && explicitIds.has(event.params.callId))
    expect(explicitCalls.length).toBe(1)
    expect(explicitCalls[0].params.isError).not.toBe(true)
  }, 90_000)

  it('草稿拒绝写入，绑定真实会话后导入副本经过 ask 审批并记录改动，原件不变', async () => {
    const plugin = plugins.find(item => item.name === 'pdf')!, surface = plugin.surfaces[0]
    const source = join(ws, 'sample.pdf'), before = readFileSync(source)
    const context = await engine.send<FileViewContext>('fileViews.registerContext', { windowId: 2, scopeId: 'draft:copy', roots: [{ id: 'copy-root', path: ws, name: 'copy', kind: 'directory' }] })
    const lease = await engine.send<FileViewLease>('fileViews.acquire', { windowId: 2, source: { kind: 'context', contextId: context.result!.contextId, path: source }, operationId: randomUUID() })
    const prepared = await engine.send<McpAppsPrepareResult>('mcpApps.prepare', { windowId: 2, docGen: 1, sessionId: 'draft:copy', serverName: surface.serverName, resourceUri: surface.resourceUri, launchMode: 'file-route', pluginId: plugin.pluginId, fileLeaseId: lease.result!.leaseId })
    expect(prepared.error).toBeUndefined()
    const panel = prepared.result!
    const call = { instanceId: panel.instanceId, generation: panel.generation, token: panel.token, toolName: 'import_copy', args: {} }
    expect((await engine.send('mcpApps.callTool', call)).error?.message).toContain('创建会话')
    // 草稿 scope 是默认 home；以同一 scope 创建真实会话再迁移，防止借 bindDraft 偷换项目。
    const session = await engine.send<{ id: string }>('session.create', { cwd: home, permissionMode: 'ask' })
    const sessionId = session.result!.id
    const bound = await engine.send<{ generation: number }>('mcpApps.bindDraft', { instanceId: panel.instanceId, sessionId })
    expect(bound.error).toBeUndefined()
    expect((await engine.send('mcpApps.callTool', call)).error?.message).toContain('代次')
    call.generation = bound.result!.generation
    const importing = engine.send<{ structuredContent: { path: string; turnId: string } }>('mcpApps.callTool', call, 30_000)
    const approval = await engine.waitEvent('approval.request', params => params.sessionId === sessionId, 15_000)
    expect(approval.params.kind).toBe('exec')
    await engine.send('approval.respond', { requestId: approval.params.requestId, approved: true })
    const imported = await importing
    expect(imported.error).toBeUndefined()
    const copy = imported.result!.structuredContent
    expect(copy.path.startsWith(join(home, '.cogent', 'document-imports'))).toBe(true)
    expect(existsSync(copy.path)).toBe(true)
    expect(readFileSync(copy.path)).toEqual(before); expect(readFileSync(source)).toEqual(before)
    const changes = await engine.send<Array<{ turnId: string; items: Array<{ kind: string }> }>>('changes.get', { sessionId })
    expect(changes.result!.find(item => item.turnId === copy.turnId)?.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'added' })]))
    await engine.send('mcpApps.close', { instanceId: panel.instanceId, generation: call.generation })
    await engine.send('fileViews.release', { windowId: 2, leaseId: lease.result!.leaseId })
  }, 60_000)

  it('动态页面工具复用 ask/计划模式与会话记忆，显式只读工具在计划模式仍可调用', async () => {
    const session = await engine.send<{ id: string }>('session.create', { cwd: ws, permissionMode: 'ask' })
    const sessionId = session.result!.id, surface = plugins.find(item => item.name === 'pdf')!.surfaces[0]
    const panel = (await engine.send<McpAppsPrepareResult>('mcpApps.prepare', { windowId: 3, docGen: 1, sessionId, serverName: surface.serverName, resourceUri: surface.resourceUri, launchMode: 'surface' })).result!
    await engine.send('mcpApps.pageTools.sync', { ...panel, tools: [{ name: 'mutate', inputSchema: { type: 'object' } }, { name: 'capture_view', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] })
    const submit = async (name: string) => {
      actions = [{ name: `page:${name}`, args: {} }, 'done']
      await engine.send('agent.submit', { sessionId, text: name, model: 'mock' })
    }
    const reply = async (name: string) => {
      const call = await engine.waitEvent('mcpApps.pageTool.call', params => params.instanceId === panel.instanceId && params.toolName === name, 15_000)
      expect((await engine.send('mcpApps.pageTool.respond', { instanceId: panel.instanceId, token: panel.token, generation: panel.generation, requestId: call.params.requestId, result: { content: [{ type: 'text', text: 'page-result' }] } })).error).toBeUndefined()
      await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 20_000)
    }
    await submit('mutate')
    const approval = await engine.waitEvent('approval.request', params => params.sessionId === sessionId, 15_000)
    expect(approval.params.kind).toBe('exec')
    await engine.send('approval.respond', { requestId: approval.params.requestId, approved: true, mcpAlways: 'tool' })
    await reply('mutate')
    const offset = engine.events.length
    await submit('mutate'); await reply('mutate')
    expect(engine.events.slice(offset).filter(event => event.method === 'approval.request')).toEqual([])
    await engine.send('session.setPlanMode', { sessionId, enabled: true })
    const planOffset = engine.events.length
    await submit('mutate'); await engine.waitEvent('run.completed', params => params.sessionId === sessionId, 20_000)
    expect(engine.events.slice(planOffset).filter(event => event.method === 'mcpApps.pageTool.call')).toEqual([])
    expect(engine.events.slice(planOffset).find(event => event.method === 'tool.completed')?.params.isError).toBe(true)
    await submit('capture_view'); await reply('capture_view')
    await engine.send('mcpApps.close', { instanceId: panel.instanceId })
  }, 90_000)
})
