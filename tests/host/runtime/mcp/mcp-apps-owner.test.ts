/** 实际 McpClient + 内存传输验证宿主边界；不以 renderer mock 替代 Host 的 visibility 与代次校验。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonRpcMessage } from '@earendil-works/pi-mcp'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { McpRuntimeManager } from '../../../../src/host/runtime/mcp/runtime'
import { McpAppsOwner, guardImageContent } from '../../../../src/host/runtime/mcp/apps-owner'
import { FileLeaseBridge } from '../../../../src/host/runtime/file-views/lease-bridge'
import { extractMcpResult } from '../../../../src/host/runtime/message-projection'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cogent-apps-'))
  const config = new McpConfigStore(root)
  config.sync([{ name: 'one', type: 'stdio', command: process.execPath }, { name: 'two', type: 'stdio', command: process.execPath }])
  const requests: Array<{ server: string; method: string; params: Record<string, unknown> }> = []
  let mime = 'text/html;profile=mcp-app', resource = '<html><body>app</body></html>'
  const runtime = new McpRuntimeManager({ config, hostRoot: root, transportFactory: definition => {
    const pair = createInMemoryTransportPair()
    pair.server.onMessage((message: JsonRpcMessage) => {
      if (!('method' in message) || !('id' in message)) return
      const params = (message.params ?? {}) as Record<string, unknown>
      requests.push({ server: definition.name, method: message.method, params })
      const tools = ['both', 'model', 'app'].map(name => ({ name, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: 'ui://sample/panel.html', ...(name !== 'both' && { visibility: [name] }) } } }))
      const result = message.method === 'initialize' ? { protocolVersion: params.protocolVersion, serverInfo: { name: definition.name, version: '1' }, capabilities: { tools: {}, resources: {} } }
        : message.method === 'tools/list' ? { tools }
          : message.method === 'resources/list' ? { resources: [] }
            : message.method === 'resources/templates/list' ? { resourceTemplates: [] }
              : message.method === 'resources/read' ? { contents: [{ uri: params.uri, mimeType: mime, text: resource }] }
                : { content: [{ type: 'text', text: 'public' }], _meta: { privateUiData: 'only-the-view' } }
      void pair.server.send({ jsonrpc: '2.0', id: message.id, result })
    })
    void pair.server.start()
    return pair.client
  } })
  const events: Array<{ method: string; params: Record<string, unknown> }> = []
  const changes = vi.fn()
  const authorize = vi.fn(() => Promise.resolve({ block: false }))
  const owner = new McpAppsOwner({ runtime, leaseBridge: new FileLeaseBridge(() => { throw new Error('无文件租约') }),
    scopeOfSession: id => id === 's1' || id === 's2' ? {} : undefined,
    scopeOfDraft: () => ({}), ownsDraft: (sessionId, draftId) => sessionId === 's1' && draftId === 'one',
    authorizeServerTool: authorize, onPageToolsChanged: changes, notify: (method, params) => { events.push({ method, params }) } })
  cleanup.push(async () => { owner.dispose(); await runtime.disposeAll(); rmSync(root, { recursive: true, force: true }) })
  const open = (sessionId = 's1', serverName = 'one') => owner.prepare({ windowId: 1, docGen: 1, sessionId, serverName, resourceUri: 'ui://sample/panel.html', launchMode: 'tool-result' })
  return { owner, runtime, config, events, changes, requests, authorize, open, resource: (value: string, type = mime) => { resource = value; mime = type } }
}
describe('MCP Apps owner', () => {
  it('页面工具同步失败后，原面板与该面板的请求仍完成释放', async () => {
    const { owner, open, events, changes } = fixture()
    const panel = await open()
    owner.syncPageTools({ ...panel, tools: [{ name: 'capture_view', inputSchema: { type: 'object' } }] })
    const [tool] = owner.pageToolsOf('s1')
    const pending = expect(owner.callPageTool('s1', tool.qualifiedName, {}, { modelSupportsImage: false })).rejects.toThrow('实例已关闭')
    changes.mockImplementationOnce(() => { throw new Error('工具目录同步失败') })
    expect(() => owner.close({ instanceId: panel.instanceId })).toThrow('工具目录同步失败')
    await pending
    expect(owner.live(panel.instanceId)).toBeUndefined()
    expect(owner.pageToolsOf('s1')).toEqual([])
    expect(events.some(event => event.method === 'mcpApps.closed' && event.params.instanceId === panel.instanceId)).toBe(true)
  })
  it('草稿仅能迁移到由它创建的会话，同项目的另一个会话不接管面板', async () => {
    const { owner, open } = fixture()
    const panel = await open('draft:one')
    await expect(owner.bindDraft({ instanceId: panel.instanceId, sessionId: 's2' })).rejects.toThrow('原草稿')
    const binding = await owner.bindDraft({ instanceId: panel.instanceId, sessionId: 's1' })
    expect(binding.generation).toBe(panel.generation + 1)
    expect(await owner.bindDraft({ instanceId: panel.instanceId, sessionId: 's1' })).toEqual(binding)
    expect(owner.live(panel.instanceId)?.sessionId).toBe('s1')
  })
  it('不依赖插件 manifest 打开标准 UI；app/model visibility 在直接调用处均生效', async () => {
    const f = fixture(); const panel = await f.open()
    expect(panel.html).toContain('<html>')
    await expect(f.runtime.callTool({}, 'mcp__one__app', {})).rejects.toThrow('not visible to model')
    await expect(f.owner.callServerTool({ ...panel, toolName: 'model', args: {} })).rejects.toThrow('不可见')
    const result = await f.owner.callServerTool({ ...panel, toolName: 'app', args: {} })
    expect(result).toHaveProperty('_meta.privateUiData', 'only-the-view')
    expect(f.authorize).toHaveBeenCalledTimes(1)
    const call = f.requests.find(request => request.method === 'tools/call')!
    expect(call.params._meta).toMatchObject({ session_id: 's1', 'com.cogent/instanceId': panel.instanceId })
    expect(f.requests.filter(request => request.method === 'tools/call').map(request => request.server)).toEqual(['one'])
  })
  it('严格校验 UI MIME、资源大小与实例票据', async () => {
    const f = fixture(); f.resource('plain', 'text/plain')
    await expect(f.open()).rejects.toThrow('text/html;profile=mcp-app')
    f.resource('<html/>', 'text/html;profile=mcp-app')
    const panel = await f.open()
    f.resource('x'.repeat(10 * 1024 * 1024), 'text/html;profile=mcp-app')
    await expect(f.owner.readResource({ ...panel, uri: panel.resourceUri })).resolves.toHaveProperty('contents.0.text.length', 10 * 1024 * 1024)
    await expect(f.owner.readResource({ ...panel, token: 'wrong', uri: 'ui://sample/x' })).rejects.toThrow('票据')
    f.resource('export const ready = true', 'application/javascript')
    await expect(f.owner.readResource({ ...panel, uri: 'ui://sample/app.js' })).resolves.toHaveProperty('contents.0.mimeType', 'application/javascript')
    f.resource('x'.repeat(8 * 1024 * 1024 + 1), 'text/plain')
    await expect(f.owner.readResource({ ...panel, uri: 'ui://sample/x' })).rejects.toThrow('exceeds')
  })
  it('标准工具的原始输入与私有 UI 结果成对缓存，后打开的面板收到实际参数', async () => {
    const f = fixture()
    f.owner.routeToolResult('s1', 'one', 'ui://sample/panel.html', { content: [{ type: 'text', text: 'result' }], _meta: { uiOnly: true } }, { query: 'actual input' })
    const panel = await f.open()
    expect(panel.initialToolInput).toEqual({ query: 'actual input' })
    expect(panel.initialToolResult).toHaveProperty('_meta.uiOnly', true)
  })
  it('工具目录换代与关闭立即撤销旧工具，并拒绝挂起调用', async () => {
    const f = fixture(), panel = await f.open()
    const tools = [{ name: 'capture_view', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]
    f.owner.syncPageTools({ ...panel, tools })
    const first = f.owner.pageToolsOf('s1')[0].qualifiedName
    const pending = f.owner.callPageTool('s1', first, {}, { modelSupportsImage: true })
    const rejected = expect(pending).rejects.toThrow('目录已更新')
    f.owner.syncPageTools({ ...panel, tools }); await rejected
    expect(f.owner.getPageToolMeta('s1', first)).toBeUndefined()
    const second = f.owner.pageToolsOf('s1')[0].qualifiedName
    const call = f.owner.callPageTool('s1', second, {}, { modelSupportsImage: true })
    const closed = expect(call).rejects.toThrow('已关闭')
    f.owner.close(panel); await closed
    expect(f.owner.pageToolsOf('s1')).toEqual([])
    expect(f.changes).toHaveBeenLastCalledWith('s1', panel.instanceId, 2, [])
  })
  it('多会话不共享页面工具；禁用服务后旧实例即时不可调用', async () => {
    const f = fixture(), panel = await f.open()
    f.owner.syncPageTools({ ...panel, tools: [{ name: 'capture_view', inputSchema: { type: 'object' } }] })
    const name = f.owner.pageToolsOf('s1')[0].qualifiedName
    expect(f.owner.getPageToolMeta('s2', name)).toBeUndefined()
    f.config.sync([{ name: 'one', type: 'stdio', command: process.execPath, enabled: false }])
    await f.runtime.refresh()
    expect(f.owner.getPageToolMeta('s1', name)).toBeUndefined()
    f.owner.invalidateUnavailable()
    expect(f.owner.live(panel.instanceId)).toBeUndefined()
  })
  it('错误的页面内容块及时拒绝等待者；_meta 不进入模型呈现', async () => {
    const f = fixture(), panel = await f.open()
    f.owner.syncPageTools({ ...panel, tools: [{ name: 'broken', inputSchema: { type: 'object' } }] })
    const call = f.owner.callPageTool('s1', f.owner.pageToolsOf('s1')[0].qualifiedName, {}, { modelSupportsImage: false })
    const rejected = expect(call).rejects.toThrow()
    const event = f.events.find(event => event.method === 'mcpApps.pageTool.call')!
    f.owner.respondPageTool({ ...panel, requestId: String(event.params.requestId), result: { content: [{ type: 'text', text: 42 }] } })
    await rejected
    expect(extractMcpResult({ content: [], _meta: { secret: 'hidden' }, details: { mcpApp: { serverName: 'one', resourceUri: 'ui://sample/panel.html', sessionId: 's1' } } }, 'mcp__one__both')).toEqual({ app: { serverName: 'one', resourceUri: 'ui://sample/panel.html', sessionId: 's1' } })
  })
  it('图片模态与像素守卫不向文本模型泄漏 base64', () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cD1sAAAAASUVORK5CYII='
    expect(guardImageContent([{ type: 'image', mimeType: 'image/png', data }], false)[0]).toMatchObject({ type: 'text' })
    expect(JSON.stringify(guardImageContent([{ type: 'image', mimeType: 'image/png', data }], false))).not.toContain(data)
    expect(() => guardImageContent([{ type: 'image', mimeType: 'image/png', data: 'bad!' }], true)).toThrow('编码')
  })
  it('页面调用中止会通知 renderer 停止，关闭审批中的面板不会继续调用服务', async () => {
    const f = fixture(), panel = await f.open()
    f.owner.syncPageTools({ ...panel, tools: [{ name: 'capture_view', inputSchema: { type: 'object' } }] })
    const controller = new AbortController()
    const result = f.owner.callPageTool('s1', f.owner.pageToolsOf('s1')[0].qualifiedName, {}, { modelSupportsImage: true, signal: controller.signal })
    const rejected = expect(result).rejects.toThrow('Aborted')
    controller.abort(); await rejected
    expect(f.events.at(-1)?.method).toBe('mcpApps.pageTool.cancel')
    f.authorize.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({ block: false }), 10)))
    const pending = f.owner.callServerTool({ ...panel, toolName: 'app', args: {}, requestId: 'cancel-me' })
    const canceled = expect(pending).rejects.toThrow()
    f.owner.cancel({ ...panel, requestId: 'cancel-me' }); await canceled
    expect(f.requests.filter(request => request.method === 'tools/call')).toEqual([])
  })
})
