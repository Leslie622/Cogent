/** Host静态打印桥只接受当前请求、预算内PDF；取消发私有撤销并撤掉迟到确认。 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { OfficeRuntimeOwner } from '../../../../src/host/runtime/office/runtime-owner'
import { OfficeHtmlPrintBridge } from '../../../../src/host/runtime/office/print/host-bridge'
import type { OfficePrintRequest } from '../../../../src/protocol'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean() })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'cogent-print-test-')), input = join(root, 'report.html')
  await writeFile(input, '<h1>报告</h1>')
  const office = new OfficeRuntimeOwner({ hostRoot: root, workerPath: 'unused' }), sent: Array<{ method: string; requestId: string }> = []
  let onRequest: ((request: OfficePrintRequest) => void) | undefined
  const bridge = new OfficeHtmlPrintBridge(office, (method, request) => { sent.push({ method, requestId: request.requestId }); if (method === 'office.print.request') onRequest?.(request as OfficePrintRequest) }, true)
  cleanups.push(async () => { await bridge.dispose(); await office.dispose(); await rm(root, { recursive: true, force: true }) })
  return { root, input, office, bridge, sent, setRequest: (callback: typeof onRequest) => { onRequest = callback } }
}
it('固定HTML交接与PDF登记复用本会话摘要授权', async () => {
  const f = await setup()
  f.setRequest(request => { expect(request.html).toBe('<h1>报告</h1>'); f.bridge.accept({ requestId: request.requestId, pdfBase64: Buffer.from('%PDF-frozen').toString('base64') }) })
  const result = await f.bridge.print('s', { path: f.input })
  expect(await readFile(result.files[0].path, 'utf8')).toBe('%PDF-frozen')
  expect(f.office.resolveSessionOutput('s', result.files[0].path)).toBeDefined()
  expect(f.office.resolveSessionOutput('other', result.files[0].path)).toBeUndefined()
})
it('取消发撤销，迟到确认不复活；错误或超预算格式不能登记PDF', async () => {
  const f = await setup(), controller = new AbortController()
  f.setRequest(() => controller.abort(new Error('取消')))
  await expect(f.bridge.print('s', { path: f.input }, false, controller.signal)).rejects.toThrow('取消')
  expect(f.sent.map(event => event.method)).toEqual(['office.print.request', 'office.print.cancel'])
  expect(f.bridge.accept({ requestId: f.sent[0].requestId, pdfBase64: 'JVBERi0=' })).toEqual({ accepted: false })
  f.setRequest(request => { f.bridge.accept({ requestId: request.requestId, pdfBase64: Buffer.from('not-pdf').toString('base64') }) })
  await expect(f.bridge.print('s', { path: f.input })).rejects.toThrow('不是预算内PDF')
})
it('HTML限额在快照阶段生效；准备期也占用并发名额，退出回收全部请求', async () => {
  const f = await setup()
  await writeFile(f.input, Buffer.alloc(4 * 1024 ** 2 + 1))
  await expect(f.bridge.print('s', { path: f.input })).rejects.toThrow('输入超限')
  expect(f.sent).toEqual([])
  await writeFile(f.input, '<h1>报告</h1>')
  const first = f.bridge.print('s', { path: f.input }).catch((error: unknown) => error)
  const second = f.bridge.print('s', { path: f.input }).catch((error: unknown) => error)
  await expect(f.bridge.print('s', { path: f.input })).rejects.toThrow('并发已满')
  await f.bridge.dispose()
  expect(await first).toBeInstanceOf(Error)
  expect(await second).toBeInstanceOf(Error)
})
