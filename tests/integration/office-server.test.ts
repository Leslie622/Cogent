/** 真实 stdio 服务的多视图、分页、精确 quote 与租约撤销；loopback 仅模拟 Host 字节端点。 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { DocumentModel } from '../../src/shared/office-documents'
import { listenLoopback, closeLoopback, testEngineNode } from './_support/harness'
const handles = new Map<string, string>(), ids = [randomUUID(), randomUUID(), randomUUID()]
const model: DocumentModel = { format: 'pdf', blocks: [{ anchor: 'page:1', kind: 'page', page: 1, text: 'Exact quoted words ⽇本' }, { anchor: 'page:2', kind: 'page', page: 2, text: 'Second PAGE' }], pages: [{ number: 1, width: 100, height: 100 }, { number: 2, width: 100, height: 100 }], sheets: [], warnings: [] }
const bridge = createServer((req, res) => {
  const url = new URL(req.url!, 'http://127.0.0.1'), id = req.headers['x-cogent-instance'], handle = req.headers['x-cogent-grant']
  if (typeof id !== 'string' || handles.get(id) !== handle) { res.writeHead(403); res.end(); return }
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(url.pathname === '/structure' ? model : { name: `${id}.pdf`, version: 'v1', count: 2, pages: [{ page: 1 }, { page: 2 }], warnings: [] }))
})
let endpoint: string
const client = new Client({ name: 'office-contract-test', version: '1' })
beforeAll(async () => {
  endpoint = `http://127.0.0.1:${await listenLoopback(bridge)}`
  // 引擎 Node 走 harness 的三级链：随包运行时缺失（CI 不执行 fetch:runtime）时回退，而不是 ENOENT。
  const command = testEngineNode()
  await client.connect(new StdioClientTransport({ command, args: [resolve('resources/plugins/pdf/dist/server.mjs')], stderr: 'pipe' }))
  for (const [index, id] of ids.entries()) {
    handles.set(id, `handle-${index}`)
    const result = await client.callTool({ name: 'open_document', arguments: {}, _meta: { session_id: index < 2 ? 'one' : 'two', 'com.cogent/instanceId': id, 'com.cogent/file': { endpoint, grantHandle: `handle-${index}` } } })
    expect(result.isError).not.toBe(true)
  }
})
afterAll(async () => { await client.close(); await closeLoopback(bridge) })
const call = (name: string, args: Record<string, unknown> = {}, session = 'one', instanceId?: string) => client.callTool({ name, arguments: args, _meta: { session_id: session, ...(instanceId !== undefined && { 'com.cogent/instanceId': instanceId }) } })
it('多视图不猜目标，按 viewId 隔离会话，cursor 与 query 绑定，quote 必须精确', async () => {
  const views = await call('get_view')
  expect(views.structuredContent).toMatchObject({ ambiguous: true, views: [{ viewId: ids[0] }, { viewId: ids[1] }] })
  expect((await call('read_document')).isError).toBe(true)
  const first = await call('read_document', { viewId: ids[0], limit: 1 }), cursor = (first.structuredContent as { cursor: string }).cursor
  expect((first.structuredContent as { blocks: unknown[] }).blocks).toHaveLength(1)
  expect((await call('read_document', { viewId: ids[0], limit: 1, cursor })).structuredContent).toMatchObject({ blocks: [{ anchor: 'page:2' }] })
  expect((await call('read_document', { viewId: ids[0], anchor: 'page:1', cursor })).isError).toBe(true)
  expect((await call('read_document', { viewId: ids[0] }, 'two')).isError).toBe(true)
  expect((await call('search_document', { viewId: ids[0], query: '日本' })).structuredContent).toMatchObject({ hits: [{ anchor: 'page:1' }] })
  expect((await call('show_in_viewer', { viewId: ids[0], anchor: 'page:1', quote: 'Exact quoted words' })).structuredContent).toMatchObject({ viewId: ids[0], reveal: true, revealSeq: 1 })
  expect((await call('show_in_viewer', { viewId: ids[0], anchor: 'page:1', quote: 'exact quoted words' })).isError).toBe(true)
})
it('报告按序号收敛，旧租约撤销后不能读取缓存正文', async () => {
  await call('report_view', { seq: 2, text: 'new' }, 'one', ids[0]); await call('report_view', { seq: 1, text: 'late' }, 'one', ids[0])
  expect((await call('get_view', { viewId: ids[0] })).structuredContent).toMatchObject({ views: [{ report: { seq: 2, text: 'new' } }] })
  handles.delete(ids[0])
  expect((await call('read_document', { viewId: ids[0] })).isError).toBe(true)
})
it('长页面拆成带原锚点和文字偏移的有界分页，cursor 不可跨视图借用', async () => {
  model.blocks[0].text = 'A'.repeat(9000)
  const first = await call('read_document', { viewId: ids[1], limit: 1 })
  const content = first.structuredContent as { blocks: Array<{ text: string; anchor: string; textOffset: number }>; cursor: string }
  expect(content.blocks[0]).toMatchObject({ anchor: 'page:1', textOffset: 0 }); expect(content.blocks[0].text).toHaveLength(4000)
  const next = await call('read_document', { viewId: ids[1], limit: 1, cursor: content.cursor })
  expect(next.structuredContent).toMatchObject({ blocks: [{ anchor: 'page:1', textOffset: 4000 }] })
  expect((await call('read_document', { viewId: ids[2], cursor: content.cursor }, 'two')).isError).toBe(true)
})
