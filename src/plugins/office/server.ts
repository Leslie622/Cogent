/** 四包标准 MCP 服务：只消费 Host 租约，零磁盘路径参数；视图按会话/实例隔离。 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { normalizeDocumentText, selectDocumentBlocks, type DocumentBlock, type DocumentModel, type OfficeDocumentState } from '../../shared/office-documents'
const format = process.env.COGENT_OFFICE_FORMAT ?? 'pdf', root = dirname(fileURLToPath(import.meta.url)), resourceUri = `ui://cogent-${format}/panel.html`
interface View {
  id: string
  sessionId: string
  endpoint: string
  handle: string
  name: string
  version: string
  count: number
  pages: Array<{
    page?: number
    sheet?: string
    range?: string
  }>
  warnings: string[]
  anchor?: string
  quote?: string
  revealSeq: number
  report?: OfficeDocumentState['report']
  model?: DocumentModel
}
const views = new Map<string, View>()
function touchView(view: View): View {
  views.delete(view.id)
  views.set(view.id, view)
  return view
}
const server = new Server({ name: `cogent-${format}`, version: '1.1.0' }, { capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': {} } } })
const selector = { viewId: z.string().max(100).optional() }, location = { anchor: z.string().min(1).max(1000).optional() }
const specs = {
  open_document: { description: '从文件入口打开 Host 提供的只读租约，不接受磁盘路径。', schema: z.object({}).strict(), appOnly: true },
  import_copy: { description: '经审批把文档复制到工作区，原件不变。', schema: z.object({}).strict(), appOnly: true },
  read_document: {
    description: '按 1-based 锚点读取正文：page:N[-M]、p:N[-M]、t:N[/rRcC]、slide:N[-M]、slide:N/shape:ID、Sheet!A1[:D20]。返回块锚点和 cursor，公式与缓存值分开。', schema: z.object({ ...selector, ...location, cursor: z.string().max(2000).optional(), limit: z.number().int().min(1).max(100).default(40) }).strict()
  },
  search_document: {
    description: '大小写无关全文搜索，含 CJK 部首归一，返回锚点和上下文；仅读当前会话存活租约。', schema: z.object({ ...selector, ...location, query: z.string().min(1).max(500), cursor: z.string().max(2000).optional(), limit: z.number().int().min(1).max(100).default(30) }).strict()
  },
  show_in_viewer: {
    description: '聚焦指定 viewId 的标签，跳转 anchor 并高亮精确 quote。多视图没有明确活动目标时需指定 viewId。', schema: z.object({ ...selector, ...location, quote: z.string().min(1).max(1000).optional() }).strict()
  },
  get_view: { description: '读取文档、版本、可见锚点和选区 reports；多视图未指定 viewId 返回清单与歧义提示。', schema: z.object(selector).strict() },
  get_current_document: { description: '兼容入口：读取当前文档及面板资源，多视图需指定 viewId。', schema: z.object(selector).strict() },
  report_view: {
    description: '面板按递增序号上报位置和选区，防止迟到报告覆盖新状态。', schema: z.object({ seq: z.number().int().nonnegative(), anchor: z.string().max(1000).optional(), text: z.string().max(10000).optional(), active: z.boolean().optional() }).strict(), appOnly: true
  }
}
async function fetchGrant(view: View, path: string): Promise<Response> {
  const endpoint = new URL(view.endpoint)
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username !== '' || endpoint.password !== '')
    throw new Error('文件桥必须是 Host loopback 端点')
  const response = await fetch(`${endpoint.origin}/${path}`, { headers: { 'X-Cogent-Instance': view.id, 'X-Cogent-Grant': view.handle }, signal: AbortSignal.timeout(180000), redirect: 'error' })
  if (!response.ok)
    throw new Error(`文件租约读取失败 (${response.status})`)
  return response
}
const jsonResult = (value: Record<string, unknown>, text = JSON.stringify(value)) => ({ content: [{ type: 'text' as const, text }], structuredContent: value })
function result(view: View, reveal = false) {
  const state: OfficeDocumentState = {
    viewId: view.id, name: view.name, version: view.version, readOnly: true, anchor: view.anchor, quote: view.quote, revealSeq: view.revealSeq, reveal,
    pages: Array.from({ length: view.count }, (_, index) => ({
      uri: `ui://cogent-${format}/${view.id}/page/${index}.png`, label: view.pages[index]?.sheet ? `${view.pages[index].sheet}!${view.pages[index].range ?? ''}` : `第 ${view.pages[index]?.page ?? index + 1} 页`
    })),
    textUri: `ui://cogent-${format}/${view.id}/text.txt`, structureUri: `ui://cogent-${format}/${view.id}/structure.json`, warnings: view.warnings, report: view.report
  }
  return {
    ...jsonResult({ ...state }, `${view.name}：${view.count} 个页面/表区域（只读），viewId=${view.id}${view.anchor === undefined ? '' : `；定位 ${view.anchor}`}`), _meta: { 'com.cogent/instanceId': view.id }
  }
}
async function liveViews(sessionId: string): Promise<View[]> {
  const live = await Promise.all([...views.values()].filter(view => view.sessionId === sessionId).map(async (view) => {
    try {
      await fetchGrant(view, 'stat')
      return view
    }
    catch {
      views.delete(view.id)
      return undefined
    }
  }))
  return live.filter((view): view is View => view !== undefined)
}
async function modelOf(view: View): Promise<DocumentModel> {
  view.model ??= await (await fetchGrant(view, 'structure')).json() as DocumentModel
  return view.model
}
function readable(model: DocumentModel): DocumentBlock[] {
  if (model.format !== 'pdf')
    return model.blocks
  return model.pages.map(page => ({
    anchor: `page:${page.number}`, kind: 'page', page: page.number, text: model.blocks.filter(block => block.page === page.number).map(block => block.text).join('')
  }))
}
function pageOffset(cursor: string | undefined, identity: string): number {
  if (cursor === undefined)
    return 0
  return z.object({ identity: z.literal(identity), offset: z.number().int().nonnegative() }).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).offset
}
const nextCursor = (identity: string, offset: number): string => Buffer.from(JSON.stringify({ identity, offset })).toString('base64url')
const queryIdentity = (view: View, operation: string, anchor: string | undefined, query?: string): string => createHash('sha256').update(JSON.stringify([view.id, view.version, operation, anchor, query])).digest('hex')
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: Object.entries(specs).map(([name, spec]) => ({
    name, description: spec.description, inputSchema: z.toJSONSchema(spec.schema, { io: 'input' }) as {
      type: 'object'
    },
    annotations: { readOnlyHint: name !== 'import_copy', destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri, visibility: 'appOnly' in spec ? ['app'] : ['model', 'app'] } }
  }))
}))
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const name = request.params.name
    if (!Object.hasOwn(specs, name))
      throw new Error('未知办公面板工具')
    const args = request.params.arguments ?? {}
    specs[name as keyof typeof specs].schema.parse(args)
    const meta = request.params._meta ?? {}, sessionId = typeof meta.session_id === 'string' ? meta.session_id : ''
    const instanceId = meta['com.cogent/instanceId']
    if (name === 'open_document') {
      const file = z.object({ grantHandle: z.string(), endpoint: z.string().url() }).parse(meta['com.cogent/file'])
      if (typeof instanceId !== 'string' || sessionId === '')
        throw new Error('请从文件入口打开，不能用路径参数绕过租约')
      const existing = views.get(instanceId)
      if (existing !== undefined && existing.handle === file.grantHandle) {
        await fetchGrant(existing, 'stat')
        return result(touchView(existing))
      }
      if (views.size >= 64)
        views.delete(views.keys().next().value!)
      const view: View = { id: instanceId, sessionId, handle: file.grantHandle, endpoint: file.endpoint, name: '', version: '', count: 0, pages: [], warnings: [], revealSeq: 0 }
      Object.assign(view, await (await fetchGrant(view, 'render')).json())
      views.set(view.id, view)
      return result(view)
    }
    // Host 权威实例身份可在 bindDraft 后迁移会话，模型参数不能冒充。
    if (typeof instanceId === 'string') {
      const bound = views.get(instanceId)
      if (bound !== undefined)
        bound.sessionId = sessionId
    }
    let candidates = (await liveViews(sessionId)).filter(view => (typeof instanceId !== 'string' || view.id === instanceId) && (args.viewId === undefined || view.id === args.viewId))
    if (name === 'get_view') {
      const list = candidates.map(view => ({ viewId: view.id, name: view.name, version: view.version, readOnly: true, report: view.report }))
      return jsonResult({ ambiguous: list.length > 1, views: list }, list.length > 1 ? `多个文档视图，请指定 viewId：\n${list.map(view => `${view.viewId}：${view.name}`).join('\n')}` : JSON.stringify(list))
    }
    if (name === 'show_in_viewer' && candidates.length > 1 && args.viewId === undefined)
      candidates = candidates.filter(view => view.report?.active === true)
    if (candidates.length !== 1)
      throw new Error(candidates.length === 0 ? '当前会话没有此文档的存活视图，请先打开文件' : `多个文档视图，请明确 viewId：${candidates.map(view => `${view.id} (${view.name})`).join(', ')}`)
    const view = touchView(candidates[0])
    if (name === 'report_view') {
      const report = specs.report_view.schema.parse(args)
      if (report.seq > (view.report?.seq ?? -1)) {
        if (report.active === true)
          for (const other of views.values())
            if (other.sessionId === sessionId && other.report !== undefined)
              other.report.active = false
        view.report = { ...report, updatedAt: Date.now() }
      }
      return jsonResult({ acceptedSeq: view.report?.seq })
    }
    if (name === 'get_current_document')
      return result(view)
    if (name === 'show_in_viewer') {
      const location = specs.show_in_viewer.schema.parse(args), model = await modelOf(view)
      const blocks = selectDocumentBlocks(model, location.anchor)
      if (location.anchor !== undefined && blocks.length === 0 && model.format !== 'xlsx')
        throw new Error('锚点超出文档范围')
      if (location.quote !== undefined && !blocks.map(block => block.text).join('').includes(location.quote))
        throw new Error('此锚点没有精确匹配的 quote，请先读取正文')
      view.anchor = location.anchor
      view.quote = location.quote
      view.revealSeq++
      return result(view, true)
    }
    const model = await modelOf(view), anchor = typeof args.anchor === 'string' ? args.anchor : undefined
    const selected = selectDocumentBlocks({ ...model, blocks: readable(model) }, anchor)
    if (name === 'read_document') {
      const query = specs.read_document.schema.parse(args), identity = queryIdentity(view, 'read', anchor)
      // 极长页面仍可通过 cursor 读完；不让单块撑破 Host 的结果预算。
      const chunks = selected.flatMap(block => {
        if (block.text.length <= 4000)
          return [block]
        const parts: Array<DocumentBlock & {
          textOffset: number
        }> = []
        for (let start = 0;start < block.text.length;) {
          let end = Math.min(block.text.length, start + 4000)
          if (end < block.text.length && /[\uD800-\uDBFF]/.test(block.text[end - 1]))
            end--
          parts.push({ ...block, text: block.text.slice(start, end), textOffset: start })
          start = end
        }
        return parts
      })
      const offset = pageOffset(query.cursor, identity), blocks = chunks.slice(offset, offset + query.limit)
      return jsonResult({
        viewId: view.id, version: view.version, blocks, warnings: model.warnings, ...(offset + blocks.length < chunks.length && { cursor: nextCursor(identity, offset + blocks.length) })
      })
    }
    if (name === 'search_document') {
      const query = specs.search_document.schema.parse(args), identity = queryIdentity(view, 'search', anchor, query.query)
      const normalized = normalizeDocumentText(query.query), offset = pageOffset(query.cursor, identity)
      const matches = selected.flatMap(block => {
        const normalizedFull = normalizeDocumentText(block.text)
        const index = normalizedFull.indexOf(normalized)
        if (index < 0) return []
        // 逐码点映射 NFKC 归一偏移回原文区间（避免 ﬁ、㈱ 等扩缩字符导致片段错位）；异常组合序列退回归一文本切片。
        const spanMap: Array<{ start: number; end: number }> = []
        let normalizedMapped = ''
        let codeOffset = 0
        for (const ch of block.text) {
          const piece = normalizeDocumentText(ch)
          for (let i = 0; i < piece.length; i++) spanMap.push({ start: codeOffset, end: codeOffset + ch.length })
          normalizedMapped += piece
          codeOffset += ch.length
        }
        const mappedIndex = normalizedMapped.indexOf(normalized)
        const snippet = mappedIndex >= 0 && normalized.length > 0 && mappedIndex + normalized.length <= spanMap.length
          ? block.text.slice(Math.max(0, spanMap[mappedIndex].start - 60), spanMap[mappedIndex + normalized.length - 1].end + 100)
          : normalizedFull.slice(Math.max(0, index - 60), index + normalized.length + 100)
        return [{
          anchor: block.anchor, snippet, ...(block.formula !== undefined && { formula: block.formula, cached: block.cached })
        }]
      })
      const hits = matches.slice(offset, offset + query.limit)
      return jsonResult({
        viewId: view.id, version: view.version, hits, total: matches.length, ...(offset + hits.length < matches.length && { cursor: nextCursor(identity, offset + hits.length) })
      })
    }
    throw new Error('副本导入必须通过 Host 写入审批入口')
  }
  catch (error) {
    return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true }
  }
})
server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [{ uri: resourceUri, name: `${format} 协同面板`, mimeType: 'text/html;profile=mcp-app' }] }))
server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri
  if (uri === resourceUri)
    return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: await readFile(join(root, 'ui/panel.html'), 'utf8') }] }
  const url = new URL(uri)
  if (url.protocol !== 'ui:' || url.hostname !== `cogent-${format}`)
    throw new Error('资源来源不符')
  const match = /^\/([a-f0-9-]{36})\/(text\.txt|structure\.json|page\/(\d+)\.png)$/.exec(url.pathname)
  const view = match === null ? undefined : views.get(match[1])
  if (view === undefined || match === null)
    throw new Error('文档资源不存在或已关闭')
  touchView(view)
  const response = await fetchGrant(view, match[2] === 'text.txt' ? 'text' : match[2] === 'structure.json' ? 'structure' : `image?index=${match[3]}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.byteLength > 8 * 1024 * 1024)
    throw new Error('文档资源超过 8 MiB')
  const mimeType = match[2] === 'text.txt' ? 'text/plain' : match[2] === 'structure.json' ? 'application/json' : 'image/png'
  return { contents: [{ uri, mimeType, ...(mimeType === 'image/png' ? { blob: bytes.toString('base64') } : { text: bytes.toString('utf8') }) }] }
})
await server.connect(new StdioServerTransport())
