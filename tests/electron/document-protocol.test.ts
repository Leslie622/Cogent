/** 专用文档代码源不能成为任意文件或Host读取代理。 */
import { beforeEach, expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({ handle: vi.fn<(scheme: string, handler: (request: { url: string; method: string }) => Promise<Response>) => void>(), fetch: vi.fn<(url: string) => Promise<Response>>(), register: vi.fn() }))
vi.mock('electron', () => ({ net: { fetch: mock.fetch }, protocol: { handle: mock.handle, registerSchemesAsPrivileged: mock.register } }))
import { installDocumentProtocol, registerDocumentScheme } from '../../src/electron/main/document-protocol'
import { officePreviewCsp } from '../../src/shared/office-preview-csp'
beforeEach(() => { vi.clearAllMocks(); mock.fetch.mockImplementation(() => Promise.resolve(new Response('asset', { headers: { 'content-type': 'text/javascript' } }))); installDocumentProtocol() })
const request = (url: string, method = 'GET'): Promise<Response> => mock.handle.mock.calls[0][1]({ url, method })
it('仅注册安全标准scheme；合法入口与代码资产提供opaque CORS', async () => {
  registerDocumentScheme()
  expect(mock.register).toHaveBeenCalledWith([expect.objectContaining({ scheme: 'cogent-document', privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true } })])
  const response = await request('cogent-document://preview/assets/office.js')
  expect(await response.text()).toBe('asset')
  expect(response.headers.get('access-control-allow-origin')).toBe('*')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(mock.fetch.mock.calls[0][0]).toMatch(/^file:.*\/renderer\/assets\/office.js$/)
  const office = await request('cogent-document://preview/office-preview.html', 'HEAD')
  expect(office.body).toBeNull()
  // 响应头必须与构建期 meta 同一串；少 wasm/connect/font/media 任一条都会在生产态被交集收窄。
  expect(office.headers.get('content-security-policy')).toBe(officePreviewCsp({ code: 'cogent-document:' }))
})
it.each([
  'cogent-document://other/assets/a.js', 'cogent-document://preview:80/assets/a.js',
  'cogent-document://user@preview/assets/a.js', 'cogent-document://preview/index.html',
  'cogent-document://preview/assets/%2e%2e/%2e%2e/private.txt',
  'cogent-document://preview/assets/%5c..%5cprivate.txt', 'cogent-document://preview/assets/%00bad.js',
  'cogent-document://preview/api/rpc'
])('拒绝非代码资源或越界：%s', async url => {
  expect((await request(url)).status).toBe(403)
  expect(mock.fetch).not.toHaveBeenCalled()
})
it('拒绝写方法、坏编码与不存在文件', async () => {
  expect((await request('cogent-document://preview/assets/a.js', 'POST')).status).toBe(403)
  expect((await request('cogent-document://preview/assets/%zz')).status).toBe(400)
  mock.fetch.mockRejectedValue(new Error('ENOENT'))
  expect((await request('cogent-document://preview/assets/missing.js')).status).toBe(404)
})
