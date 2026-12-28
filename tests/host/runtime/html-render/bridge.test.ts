/** Host ↔ Main 执行器桥：回执按 requestId 归属、名额排队、取消与失败各自的去向。 */
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { HTML_RENDER_LIMITS } from '../../../../src/protocol'
import { HtmlRenderBridge, type HtmlRenderControl } from '../../../../src/host/runtime/html-render/host-bridge'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const request = { html: '<!doctype html><html><body>x</body></html>', theme: { appearance: 'light' as const, variables: {} }, width: 728, offsetY: 0 }
const measureRequest = { html: request.html, theme: request.theme, widths: [320, 728] }
const limits = HTML_RENDER_LIMITS as { previewTimeoutMs: number; measureTimeoutMs: number }
afterEach(() => { limits.previewTimeoutMs = 20_000; limits.measureTimeoutMs = 6_000 })
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const reason = (error: unknown): string => (error as Error).message

/** 夹具 Main：记录 Host 发来的每一帧，并可按需立即回执。 */
function fixture(enabled = true) {
  const sent: Array<[HtmlRenderControl, Record<string, unknown>]> = []
  let responder: (method: HtmlRenderControl, frame: Record<string, unknown>) => void = () => {}
  let broken = false
  const bridge = new HtmlRenderBridge((method, value) => {
    if (broken) throw new Error('stdio 已关闭')
    const frame = value as Record<string, unknown>
    sent.push([method, frame])
    responder(method, frame)
  }, enabled)
  const of = (method: HtmlRenderControl): Array<Record<string, unknown>> => sent.filter(([name]) => name === method).map(([, frame]) => frame)
  return {
    bridge, of,
    reply: (fn: typeof responder) => { responder = fn },
    breakChannel: () => { broken = true },
    /** 给当前所有在途的预览请求回一张 PNG */
    settlePreviews: () => { for (const frame of of('html.preview.request')) bridge.acceptPreview({ requestId: String(frame.requestId), pngBase64: PNG }) }
  }
}

it('桌面壳不在位时通道不可用：预览给出明确原因，测量当作没测到，都不发请求', async () => {
  const f = fixture(false)
  expect(f.bridge.available).toBe(false)
  await expect(f.bridge.preview(request)).rejects.toThrow('HTML 预览仅在桌面应用内可用')
  expect(await f.bridge.measure(measureRequest)).toBeUndefined()
  expect(f.of('html.preview.request')).toEqual([])
})

it('预览请求带 requestId 与冻结页面；回执按 requestId 归属后才交给调用方', async () => {
  const f = fixture()
  f.reply((method, frame) => {
    if (method === 'html.preview.request') f.bridge.acceptPreview({ requestId: String(frame.requestId), pngBase64: PNG, width: 728, contentHeight: 1800, capturedTop: 0, capturedHeight: 1500, console: [{ level: 'error', text: 'Uncaught boom' }], consoleDropped: 2 })
  })
  const result = await f.bridge.preview(request)
  expect(result).toEqual({ requestId: String(f.of('html.preview.request')[0].requestId), pngBase64: PNG, width: 728, contentHeight: 1800, capturedTop: 0, capturedHeight: 1500, console: [{ level: 'error', text: 'Uncaught boom' }], consoleDropped: 2 })
  expect(f.of('html.preview.request')).toEqual([{ requestId: result.requestId, ...request }])
  expect(f.of('html.preview.cancel')).toEqual([])
})

it('形状不符的回执直接拒绝；未知或迟到的 requestId 不收', async () => {
  const f = fixture()
  const unknown = randomUUID()
  expect(f.bridge.acceptPreview({ requestId: unknown, pngBase64: PNG })).toEqual({ accepted: false })
  expect(f.bridge.acceptMeasure({ requestId: unknown, heights: [[320, 400]] })).toEqual({ accepted: false })
  // 宽度、控制台级别、字符数与条数都按预算核对；回执不是合法的 UUID 或 base64 也拒收
  for (const bad of [
    { requestId: 'not-a-uuid' }, { requestId: unknown, width: 10 }, { requestId: unknown, capturedHeight: 4001 },
    { requestId: unknown, console: [{ level: 'debug', text: 'x' }] }, { requestId: unknown, console: [{ level: 'log', text: 'x'.repeat(501) }] },
    { requestId: unknown, console: Array.from({ length: 21 }, () => ({ level: 'log', text: 'x' })) }, { requestId: unknown, pngBase64: '不是 base64' }
  ]) expect(() => f.bridge.acceptPreview(bad)).toThrow()
  expect(() => f.bridge.acceptMeasure({ requestId: unknown, heights: [[320, 400, 1]] })).toThrow()
  // 请求已经结束后，同一个 requestId 再来的回执没有归属
  let requestId = ''
  f.reply((method, frame) => { if (method === 'html.preview.request') { requestId = String(frame.requestId); f.bridge.acceptPreview({ requestId, error: '页面崩溃' }) } })
  await expect(f.bridge.preview(request)).rejects.toThrow('预览执行失败：页面崩溃')
  expect(f.bridge.acceptPreview({ requestId, pngBase64: PNG })).toEqual({ accepted: false })
})

it('执行器报错、回执不是预算内的 PNG、通道发送失败都抛出可读原因', async () => {
  const f = fixture()
  f.reply((method, frame) => { if (method === 'html.preview.request') f.bridge.acceptPreview({ requestId: String(frame.requestId), error: '渲染进程已退出' }) })
  await expect(f.bridge.preview(request)).rejects.toThrow('预览执行失败：渲染进程已退出')
  f.reply((method, frame) => { if (method === 'html.preview.request') f.bridge.acceptPreview({ requestId: String(frame.requestId), pngBase64: Buffer.from('<html>not a png</html>').toString('base64') }) })
  await expect(f.bridge.preview(request)).rejects.toThrow('预览结果不是预算内的 PNG 截图')
  f.reply(() => {})
  f.breakChannel()
  await expect(f.bridge.preview(request)).rejects.toThrow('stdio 已关闭')
})

it('调用方取消：撤销请求带回同一个 requestId，按调用方的原因拒绝，之后的回执不收', async () => {
  const f = fixture()
  const controller = new AbortController()
  f.reply((method) => { if (method === 'html.preview.request') controller.abort(new Error('用户取消了本次调用')) })
  await expect(f.bridge.preview(request, controller.signal)).rejects.toThrow('用户取消了本次调用')
  const requestId = String(f.of('html.preview.request')[0].requestId)
  expect(f.of('html.preview.cancel')).toEqual([{ requestId }])
  expect(f.bridge.acceptPreview({ requestId, pngBase64: PNG })).toEqual({ accepted: false })
  // 信号已取消时不再发请求
  await expect(f.bridge.preview(request, controller.signal)).rejects.toThrow('用户取消了本次调用')
  expect(f.of('html.preview.request')).toHaveLength(1)
})

it('执行名额只有两个：第三个排队，前面释放后才发出；排队中取消的不发', async () => {
  const f = fixture()
  const first = f.bridge.preview(request), second = f.bridge.preview(request), queued = f.bridge.preview(request)
  const cancelled = new AbortController()
  const cancelMe = f.bridge.preview(request, cancelled.signal).catch(reason)
  await flush()
  expect(f.of('html.preview.request')).toHaveLength(2)
  cancelled.abort(new Error('本回合已停止'))
  expect(await cancelMe).toBe('本回合已停止')
  expect(f.of('html.preview.cancel')).toEqual([])
  f.bridge.acceptPreview({ requestId: String(f.of('html.preview.request')[0].requestId), pngBase64: PNG })
  await first
  await flush()
  expect(f.of('html.preview.request')).toHaveLength(3)
  f.settlePreviews()
  await Promise.all([second, queued])
})

it('超时从入队起算：到期撤销请求并说明未完成；测量超时或出错只丢结果', async () => {
  const f = fixture()
  limits.previewTimeoutMs = 20
  await expect(f.bridge.preview(request)).rejects.toThrow('预览执行超过 0.02 秒未完成')
  expect(f.of('html.preview.cancel')).toHaveLength(1)
  limits.measureTimeoutMs = 20
  expect(await f.bridge.measure(measureRequest)).toBeUndefined()
  limits.measureTimeoutMs = 6_000
  f.reply((method, frame) => { if (method === 'html.measure.request') f.bridge.acceptMeasure({ requestId: String(frame.requestId), error: '加载失败' }) })
  expect(await f.bridge.measure(measureRequest)).toBeUndefined()
  f.reply(() => {})
  f.breakChannel()
  expect(await f.bridge.measure(measureRequest)).toBeUndefined()
  const cancelled = new AbortController(); cancelled.abort(new Error('本回合已停止'))
  await expect(f.bridge.measure(measureRequest, cancelled.signal)).rejects.toThrow('本回合已停止')
})

it('测量回各宽度的内容高度，自己占一个执行名额', async () => {
  const f = fixture()
  f.reply((method, frame) => { if (method === 'html.measure.request') f.bridge.acceptMeasure({ requestId: String(frame.requestId), heights: [[320, 520], [728, 431]] }) })
  expect(await f.bridge.measure(measureRequest)).toEqual([[320, 520], [728, 431]])
  expect(f.of('html.measure.request')[0]).toMatchObject(measureRequest)
  expect(Object.keys(f.of('html.measure.request')[0]).sort()).toEqual(['html', 'requestId', 'theme', 'widths'])
  const first = f.bridge.preview(request), measuring = f.bridge.measure(measureRequest), queued = f.bridge.preview(request)
  await flush()
  expect(f.of('html.preview.request')).toHaveLength(2)
  f.bridge.acceptPreview({ requestId: String(f.of('html.preview.request')[0].requestId), pngBase64: PNG })
  await first
  await flush()
  // 排队的预览在测量还占着名额时发出：此刻共两条预览请求
  expect(f.of('html.preview.request')).toHaveLength(2)
  f.settlePreviews()
  await Promise.all([measuring, queued])
})

it('Host 退出：排队的与在途的请求一并作废，在途的发出撤销', async () => {
  const f = fixture()
  const results = Promise.all([f.bridge.preview(request).catch(reason), f.bridge.preview(request).catch(reason), f.bridge.preview(request).catch(reason)])
  await flush()
  f.bridge.dispose()
  expect(await results).toEqual([expect.any(String), expect.any(String), 'Host 正在退出，预览已取消'])
  expect(f.of('html.preview.cancel')).toHaveLength(2)
  await expect(f.bridge.preview(request)).rejects.toThrow()
})

it('连续多次排队交接后名额计数不泄漏，后续并发请求仍可正常获取', async () => {
  const f = fixture()
  const total = HTML_RENDER_LIMITS.previews + 5
  const pending = Array.from({ length: total }, () => f.bridge.preview(request))
  for (let i = 0; i < total; i++) {
    await flush()
    const frame = f.of('html.preview.request')[i]
    expect(frame).toBeDefined()
    f.bridge.acceptPreview({ requestId: String(frame.requestId), pngBase64: PNG })
  }
  await Promise.all(pending)
  // 若 active 泄漏，这里两个请求都会卡死在排队中发不出
  const nextA = f.bridge.preview(request)
  const nextB = f.bridge.preview(request)
  await flush()
  const issued = f.of('html.preview.request').slice(total)
  expect(issued).toHaveLength(2)
  for (const frame of issued) f.bridge.acceptPreview({ requestId: String(frame.requestId), pngBase64: PNG })
  await Promise.all([nextA, nextB])
})
