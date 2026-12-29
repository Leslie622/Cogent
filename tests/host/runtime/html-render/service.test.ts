/** 可视化 owner：暂存 → 最终确认 → 转录提交的门，快照生命周期、查看租约归属与回收。 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { HTML_RENDER_LIMITS, type FileDescriptor } from '../../../../src/protocol'
import { HtmlRenderLibraryCatalog } from '../../../../src/host/runtime/html-render/libraries'
import { HtmlRenderBridge } from '../../../../src/host/runtime/html-render/host-bridge'
import { HtmlRenderService, type HtmlRenderCaller } from '../../../../src/host/runtime/html-render/service'
import { HtmlRenderStorage, type HtmlRenderMetadata } from '../../../../src/host/runtime/html-render/storage'
import { HTML_RENDER_DEFAULT_THEMES } from '../../../../src/shared/html-render/theme'
import { referencedRenderIds } from '../../../../src/host/runtime/html-render/retention'

vi.mock('../../../../src/host/runtime/html-render/retention', async (original) => {
  const actual = await original<typeof import('../../../../src/host/runtime/html-render/retention')>()
  return { ...actual, referencedRenderIds: vi.fn(actual.referencedRenderIds) }
})

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const PAGE = '<!doctype html><html><head><title>t</title></head><body><h1>季度销量</h1><p>正文</p></body></html>'
const RECEIPT = '可视化「季度销量」已发布，会显示在对话里。（内部操作：不要在回复中重复粘贴页面，也不要仅凭此回执声称已做过视觉检查。）'
const sha = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex')
const limits = HTML_RENDER_LIMITS as { sessionBytes: number; measureTimeoutMs: number }
const roots: string[] = []
afterEach(async () => {
  limits.sessionBytes = 1024 ** 3; limits.measureTimeoutMs = 6_000
  vi.mocked(referencedRenderIds).mockClear()
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

/** 夹具：真实的存储与执行器桥；文件来源授权与 Main 执行器是可编排的替身。 */
async function fixture(options: { enabled?: boolean } = {}) {
  const hostRoot = await mkdtemp(join(tmpdir(), 'cogent-html-service-')); roots.push(hostRoot)
  const disk = new Map<string, Buffer>(), pathOf = new Map<string, string>(), denied = new Set<string>()
  const registered: string[] = [], freed: string[] = []
  let sequence = 0
  const register = (path: string): FileDescriptor => {
    if (!disk.has(path)) throw new Error('ENOENT')
    const descriptor = { fileId: `file-${++sequence}`, version: 'v1', kind: 'text', size: disk.get(path)!.byteLength } as FileDescriptor
    pathOf.set(descriptor.fileId, path); registered.push(descriptor.fileId)
    return descriptor
  }
  const files = {
    registerSourcePath: vi.fn((_sessionId: string, path: string) => { if (denied.has(path)) return Promise.reject(new Error('文件不在已授权工作区、目录或真实消息引用中')); return Promise.resolve(register(path)) }),
    // 同真实 FileService：父句柄必须登记过且还没释放，否则依赖读不到
    registerDependency: vi.fn((_sessionId: string, alias: string, parentId: string) => {
      if (!registered.includes(parentId) || freed.includes(parentId)) return Promise.reject(new Error('文件句柄已失效'))
      return Promise.resolve(register(alias))
    }),
    readChunk: vi.fn(({ fileId }: { fileId: string }) => Promise.resolve({ base64: disk.get(pathOf.get(fileId)!)!.toString('base64') })),
    release: vi.fn(({ fileId }: { fileId: string }) => { freed.push(fileId); return Promise.resolve() })
  }
  const hooks: {
    preview: (frame: { requestId: string }) => void
    measure: (frame: { requestId: string }) => void
  } = {
    preview: (frame) => wired.acceptPreview({ requestId: frame.requestId, pngBase64: PNG.toString('base64'), width: 728, contentHeight: 1200, capturedTop: 0, capturedHeight: 4000 }),
    measure: (frame) => wired.acceptMeasure({ requestId: frame.requestId, heights: [[728, 430], [320, 560]] })
  }
  const sent: Array<[string, Record<string, unknown>]> = []
  const wired = new HtmlRenderBridge((method, value) => {
    const frame = value as Record<string, unknown>
    sent.push([method, frame])
    if (method === 'html.preview.request') hooks.preview(frame as never)
    if (method === 'html.measure.request') hooks.measure(frame as never)
  }, options.enabled ?? true)
  const sessions = new Set(['root', 'fork', 'other'])
  const transcriptRefs = new Map<string, Set<string>>([['root', new Set()]])
  const idle = { value: true }
  const service = new HtmlRenderService({
    hostRoot, files: files as unknown as ConstructorParameters<typeof HtmlRenderService>[0]['files'], libraries: HtmlRenderLibraryCatalog.empty, bridge: wired,
    requireSession: (id: string) => { if (!sessions.has(id)) throw new Error('会话不存在') },
    hasReference: (id, render) => transcriptRefs.get(id)?.has(render.renderId) === true,
    idle: () => idle.value
  })
  const caller = (extra: Partial<HtmlRenderCaller> = {}): HtmlRenderCaller => ({ sessionId: 'root', rootSessionId: 'root', files: { sessionId: 'root', turnId: 'turn-1' }, cwd: hostRoot, seesImages: true, ...extra })
  /** 走完暂存、最终确认与转录提交，拿到已持久发布的引用 */
  const publish = async (callId: string, title = '季度销量', input: { html?: string; path?: string } = {}) => {
    await service.stage(caller(), callId, { ...(input.path === undefined ? { html: PAGE } : {}), ...input, title })
    const settled = (await service.settle('root', callId, true))!
    const reference = settled.details!.htmlRender
    transcriptRefs.get('root')!.add(reference.renderId)
    return { settled, reference, committed: service.committed('root', callId, reference) }
  }
  const snapshots = async (): Promise<string[]> => {
    const out: string[] = []
    for (const entry of await readdir(join(hostRoot, 'html-renders', 'v1', 'sessions'), { recursive: true, withFileTypes: true }).catch(() => [] as never[])) {
      if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)) out.push(join(entry.parentPath, entry.name))
    }
    return out
  }
  return { hostRoot, disk, denied, registered, freed, files, hooks, sent, bridge: wired, sessions, transcriptRefs, idle, service, caller, publish, snapshots }
}

it('三道门：暂存不落盘，最终确认后才发布并带着测量结果，转录提交后才可查看', async () => {
  const f = await fixture()
  await f.service.stage(f.caller(), 'call-1', { html: PAGE, title: ' 季度销量 ' })
  expect(await f.snapshots()).toEqual([])
  await expect(f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'root', renderId: randomUUID() })).rejects.toThrow()
  const settled = (await f.service.settle('root', 'call-1', true))!
  expect(settled.isError).toBeUndefined()
  expect(settled.content).toEqual([{ type: 'text', text: RECEIPT }])
  const reference = settled.details!.htmlRender
  expect(reference).toMatchObject({ version: 1, title: '季度销量', height: 430, heights: [[320, 560], [728, 430]] })
  expect(reference.renderId).toMatch(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  expect(reference.sha256).toMatch(/^[a-f0-9]{64}$/)
  // 测量在发布之前完成：元数据里就有结果，没有晚于引用的测量
  const [dir] = await f.snapshots()
  expect(relative(f.hostRoot, dir)).toBe(join('html-renders', 'v1', 'sessions', 'root', 'root', reference.renderId))
  const frozen = await readFile(join(dir, 'document.html'), 'utf8')
  expect(frozen).toContain('<h1>季度销量</h1>')
  expect(frozen).toContain('id="cogent-theme"')
  const meta = JSON.parse(await readFile(join(dir, 'metadata.json'), 'utf8')) as HtmlRenderMetadata
  expect(meta).toMatchObject({
    version: 1, renderId: reference.renderId, rootSessionId: 'root', producerSessionId: 'root', turnId: 'turn-1', callId: 'call-1',
    bytes: Buffer.byteLength(frozen), sha256: sha(frozen), bootstrap: 1, title: '季度销量', height: 430, heights: [[320, 560], [728, 430]], images: []
  })
  expect(reference.sha256).toBe(meta.sha256)
  expect(meta.createdAt).toBeGreaterThan(0)
  // 仍等转录提交：不能查看；提交回调带来的引用与发布的不一致也不算提交
  await expect(f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'root', renderId: reference.renderId })).rejects.toThrow('可视化不存在或已被回收')
  expect(f.service.committed('root', 'call-1', { ...reference, sha256: '0'.repeat(64) })).toBe(false)
  expect(f.service.committed('root', 'call-1', undefined)).toBe(false)
  f.transcriptRefs.get('root')!.add(reference.renderId)
  expect(f.service.committed('root', 'call-1', reference)).toBe(true)
  const lease = await f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'root', renderId: reference.renderId })
  expect(lease.leaseId).toMatch(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  expect(lease).toEqual({ leaseId: lease.leaseId, renderId: reference.renderId, title: '季度销量', sha256: meta.sha256, height: 430, heights: [[320, 560], [728, 430]], html: frozen, images: [] })
  f.service.release(lease.leaseId)
})

it('最终确认没过或调用被取消：不回成功引用；回合结束仍在等提交的按失败收口，字节回收', async () => {
  const f = await fixture()
  await f.service.stage(f.caller(), 'blocked', { html: PAGE, title: '被拦截' })
  expect(await f.service.settle('root', 'blocked', false)).toEqual({ content: [{ type: 'text', text: '可视化未发布：本次调用在最终确认前被取消或拦截。' }], isError: true })
  await expect(f.service.settle('root', 'blocked', true)).rejects.toThrow('可视化候选不存在或已取消，未发布')
  expect(await f.service.settle('root', 'blocked', false)).toBeUndefined()
  const controller = new AbortController(); controller.abort(new Error('本回合已停止'))
  await f.service.stage(f.caller(), 'aborted', { html: PAGE, title: '已取消' })
  expect((await f.service.settle('root', 'aborted', true, controller.signal))!.isError).toBe(true)
  expect(await f.snapshots()).toEqual([])
  await f.service.stage(f.caller(), 'never', { html: PAGE, title: '没等到提交' })
  await f.service.settle('root', 'never', true)
  expect(await f.snapshots()).toHaveLength(1)
  expect(f.service.finishRun('root')).toEqual(['never'])
  await f.service.drain()
  expect(await f.snapshots()).toEqual([])
  // 回合结束时停在暂存的候选一并撤销；别的会话的候选不受影响
  await f.service.stage(f.caller({ sessionId: 'other', rootSessionId: 'other' }), 'staged', { html: PAGE, title: '暂存' })
  await f.service.stage(f.caller(), 'staged', { html: PAGE, title: '暂存' })
  expect(f.service.finishRun('root')).toEqual([])
  await expect(f.service.settle('root', 'staged', true)).rejects.toThrow('可视化候选不存在或已取消，未发布')
  expect((await f.service.settle('other', 'staged', true))!.isError).toBeUndefined()
})

it('落盘之后调用才被取消：已发布的字节照样回收，不回引用', async () => {
  const f = await fixture()
  const controller = new AbortController()
  f.hooks.measure = (frame) => { setTimeout(() => controller.abort(new Error('本回合已停止')), 0); f.bridge.acceptMeasure({ requestId: frame.requestId, heights: [[728, 430]] }) }
  await f.service.stage(f.caller(), 'late', { html: PAGE, title: '落盘后取消' })
  await expect(f.service.settle('root', 'late', true, controller.signal)).rejects.toThrow('可视化未发布：本回合已停止')
  expect(await f.snapshots()).toEqual([])
})

it('测量失败只丢 heights：初始高度回落到提示值并说明；模型给了提示高度就以它为初值', async () => {
  const f = await fixture()
  const measured = f.hooks.measure
  f.hooks.measure = () => {}
  limits.measureTimeoutMs = 20
  const failed = await f.publish('no-measure')
  expect(failed.reference).toMatchObject({ height: 480 })
  expect(failed.reference.heights).toBeUndefined()
  expect(failed.settled.content[0].text).toContain('宽度测量没有完成，初始高度先按提示值显示，随后由页面自动校正。')
  limits.measureTimeoutMs = 6_000
  f.hooks.measure = measured
  const stage = (callId: string, height?: number) => f.service.stage(f.caller(), callId, { html: PAGE, title: 'x', ...(height === undefined ? {} : { height }) }).then(() => f.service.settle('root', callId, true)).then((settled) => settled!.details!.htmlRender)
  const reference = await stage('hinted', 900)
  expect(reference.height).toBe(900)
  expect(reference.heights).toEqual([[320, 560], [728, 430]])
  expect((await stage('low', 10)).height).toBe(80)
  expect((await stage('high', 99_999)).height).toBe(2000)
  // 列宽处的测量值超过提示上限时同样夹取
  f.hooks.measure = (frame) => f.bridge.acceptMeasure({ requestId: frame.requestId, heights: [[320, 3000], [728, 2600]] })
  const tall = await stage('tall')
  expect(tall.height).toBe(2000)
  expect(tall.heights).toEqual([[320, 2000], [728, 2000]])
})

it('输入在暂存时逐项核对；同一次调用只能提交一个可视化；根会话不在了不接新工作', async () => {
  const f = await fixture()
  for (const [input, reason] of [
    [{ html: PAGE, path: 'a.html', title: 'x' }, /只能提供其中一个/], [{ title: 'x' }, /请提供 html/], [{ html: '  \n', title: 'x' }, /html 不能为空/],
    [{ html: PAGE, title: '  ' }, /title 不能为空/], [{ html: PAGE, title: '标'.repeat(201) }, /不超过 200 个字符/], [{ html: 'x'.repeat(HTML_RENDER_LIMITS.inlineUnits + 1), title: 'x' }, /超过 512000 个字符/],
    [{ path: '\\\\server\\share\\a.html', title: 'x' }, /HTML 路径 .*：不允许网络共享/]
  ] as const) await expect(f.service.stage(f.caller(), 'bad', input), reason.source).rejects.toThrow(reason)
  await f.service.stage(f.caller(), 'once', { html: PAGE, title: 'x' })
  await expect(f.service.stage(f.caller(), 'once', { html: PAGE, title: 'x' })).rejects.toThrow('同一次调用只能提交一个可视化')
  f.sessions.delete('root')
  await expect(f.service.stage(f.caller(), 'gone', { html: PAGE, title: 'x' })).rejects.toThrow('会话不存在')
})

it('文件模式：页面与图片都先过来源授权；直接登记不了的图片按父文件依赖合同读取；每次登记读完即释放', async () => {
  const f = await fixture()
  const pagePath = join(f.hostRoot, 'chart.html'), imagePath = join(f.hostRoot, 'a.png')
  f.disk.set(pagePath, Buffer.from(PAGE.replace('<p>正文</p>', '<img src="./a.png" alt="a">')))
  f.disk.set(imagePath, PNG)
  f.denied.add(imagePath)
  const { reference } = await f.publish('file', '文件页面', { path: 'chart.html' })
  // 图片先按自己的来源授权登记（被拒），才落到父文件依赖合同
  expect(f.files.registerSourcePath.mock.calls.map(([session, path]) => [session, path])).toEqual([['root', pagePath], ['root', imagePath]])
  expect(f.files.registerDependency).toHaveBeenCalledExactlyOnceWith('root', imagePath, f.registered[0])
  const lease = await f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'root', renderId: reference.renderId })
  expect(lease.html).toContain(`<img data-cogent-image="0" src="data:image/png;base64,${PNG.toString('base64')}" alt="a">`)
  expect(lease.images).toEqual([{ mime: 'image/png' }])
  expect([...f.registered].sort()).toEqual([...f.freed].sort())
  // 没有来源授权的页面、改了扩展名的文件、读不出图片字节：都给带文件名的原因，不留未释放的登记
  f.registered.length = 0; f.freed.length = 0
  f.denied.delete(imagePath)
  f.disk.set(join(f.hostRoot, 'secret.html'), Buffer.from(PAGE)); f.denied.add(join(f.hostRoot, 'secret.html'))
  await expect(f.service.stage(f.caller(), 'denied', { path: 'secret.html', title: 'x' })).rejects.toThrow(/^HTML 文件 .*secret\.html：文件不在已授权工作区、目录或真实消息引用中$/)
  f.disk.set(join(f.hostRoot, 'rename.html'), Buffer.from('{"not":"html"}'))
  await expect(f.service.stage(f.caller(), 'renamed', { path: 'rename.html', title: 'x' })).rejects.toThrow(/^HTML 文件 .*rename\.html：HTML 文件须以 <!doctype html> 或 <html 开头$/)
  f.disk.set(join(f.hostRoot, 'broken.png'), Buffer.from('not an image'))
  f.disk.set(join(f.hostRoot, 'broken.html'), Buffer.from(PAGE.replace('<p>正文</p>', '<img src="./broken.png">')))
  await expect(f.service.stage(f.caller(), 'broken', { path: 'broken.html', title: 'x' })).rejects.toThrow('图片 ./broken.png：不是可识别的图片字节（支持 PNG、JPEG、GIF、WebP、BMP、ICO、AVIF、SVG），未发布')
  expect([...f.registered].sort()).toEqual([...f.freed].sort())
  expect(await f.snapshots()).toHaveLength(1)
})

it('预览只回给调用的模型：不能看图的模型不附截图；页面问题与几何照样报告', async () => {
  const f = await fixture()
  const outcome = await f.service.preview(f.caller(), { html: PAGE, width: 600, appearance: 'dark', offsetY: 200 })
  expect(outcome.image).toEqual({ data: PNG.toString('base64'), mimeType: 'image/png' })
  expect(outcome.report).toEqual({ width: 728, contentHeight: 1200, capturedTop: 0, capturedHeight: 4000, truncated: false, issues: [], console: [], consoleDropped: 0, imageAttached: true })
  expect(f.sent).toHaveLength(1)
  const [method, frame] = f.sent[0]
  expect(method).toBe('html.preview.request')
  expect(frame.requestId).toBeTypeOf('string')
  expect(frame.html).toContain('id="cogent-theme"')
  expect(frame.theme).toEqual({ appearance: 'dark', variables: HTML_RENDER_DEFAULT_THEMES.dark.variables })
  expect([frame.width, frame.offsetY]).toEqual([600, 200])
  const blind = await f.service.preview(f.caller({ seesImages: false }), { html: PAGE })
  expect(blind.image).toBeUndefined()
  expect(blind.report.imageAttached).toBe(false)
  // 缺失的图片列成问题，不打断预览
  const issues = await f.service.preview(f.caller(), { html: PAGE.replace('<p>正文</p>', '<img src="./missing.png">') })
  expect(issues.report.issues).toEqual(['图片 ./missing.png：ENOENT'])
})

it('预览执行失败、会话不存在或桌面壳不在位时给出原因', async () => {
  const f = await fixture()
  expect(f.service.available).toBe(true)
  f.hooks.preview = (frame) => f.bridge.acceptPreview({ requestId: frame.requestId, error: '渲染进程已退出' })
  await expect(f.service.preview(f.caller(), { html: PAGE })).rejects.toThrow('预览执行失败：渲染进程已退出')
  await expect(f.service.preview(f.caller({ sessionId: 'stranger', rootSessionId: 'stranger' }), { html: PAGE })).rejects.toThrow('会话不存在')
  const shellLess = await fixture({ enabled: false })
  expect(shellLess.service.available).toBe(false)
  await expect(shellLess.service.preview(shellLess.caller(), { html: PAGE })).rejects.toThrow('HTML 预览仅在桌面应用内可用')
})

it('查看归属看根会话树；分叉继承的页面以查看会话的转录确实含该引用为准', async () => {
  const f = await fixture()
  const { reference } = await f.publish('one')
  const params = { windowId: 1, docGen: 0, renderId: reference.renderId }
  await expect(f.service.acquire({ ...params, sessionId: 'other' })).rejects.toThrow('该可视化不属于此会话')
  await expect(f.service.acquire({ ...params, sessionId: 'ghost' })).rejects.toThrow('会话不存在')
  await expect(f.service.acquire({ ...params, sessionId: 'fork', renderId: randomUUID() })).rejects.toThrow('可视化不存在或已被回收')
  await expect(f.service.acquire({ ...params, sessionId: 'fork' })).rejects.toThrow('该可视化不属于此会话')
  f.transcriptRefs.set('fork', new Set([reference.renderId]))
  expect((await f.service.acquire({ ...params, sessionId: 'fork' })).renderId).toBe(reference.renderId)
  f.transcriptRefs.get('fork')!.clear()
  await expect(f.service.acquire({ ...params, sessionId: 'fork' })).rejects.toThrow('该可视化不属于此会话')
})

it('租约按窗口与文档代次撤销：迟到的释放只认 leaseId；仍被租约占着的字节回收不得删', async () => {
  const f = await fixture()
  const { reference } = await f.publish('one')
  const params = { sessionId: 'root', renderId: reference.renderId }
  await f.service.acquire({ ...params, windowId: 1, docGen: 0 })
  const stale = await f.service.acquire({ ...params, windowId: 1, docGen: 3 })
  const other = await f.service.acquire({ ...params, windowId: 2, docGen: 0 })
  expect(f.service.releaseDocument(1, 0)).toBe(1)
  expect(f.service.releaseDocument(1, 0)).toBe(0)
  expect(await f.service.collect()).toBe(0)
  expect(await f.snapshots()).toHaveLength(1)
  f.service.release(stale.leaseId)
  expect(await f.service.collect()).toBe(0)
  f.service.release(other.leaseId)
  f.service.release(other.leaseId)
  // 没有任何持久引用，也不被持有：回收
  expect(await f.service.collect()).toBe(1)
  expect(await f.snapshots()).toEqual([])
})

it('空闲回收：清孤儿目录与没有持久引用的快照；引用源读不完整、不空闲、有引用或被持有的时候不动', async () => {
  const f = await fixture()
  const kept = (await f.publish('kept', '仍被引用')).reference
  await f.publish('a', '未引用 A')
  const dropped = (await f.publish('b', '未引用 B')).reference
  const orphan = join(f.hostRoot, 'html-renders', 'v1', 'sessions', 'root', 'root', randomUUID())
  await mkdir(orphan, { recursive: true }); await writeFile(join(orphan, 'document.html'), '<p>half</p>')
  // 引用源读不完整：不能把未知引用集合当空集，只清孤儿
  vi.mocked(referencedRenderIds).mockResolvedValueOnce({ ids: new Set(), complete: false, problems: ['源读不了'] })
  expect(await f.service.collect()).toBe(1)
  await expect(readFile(join(orphan, 'document.html'))).rejects.toThrow()
  expect(await f.snapshots()).toHaveLength(3)
  // 不空闲时不回收
  f.idle.value = false
  expect(await f.service.collect()).toBe(0)
  f.idle.value = true
  // 转录里实际提到 kept：只回收没人引用的两份
  const source = join(f.hostRoot, 'pi', 'sessions', 'root')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'session.jsonl'), `{"details":{"htmlRender":${JSON.stringify(kept)}}}`)
  expect(await f.service.collect()).toBe(2)
  const remaining = await f.snapshots()
  expect(remaining).toEqual([expect.stringMatching(new RegExp(`${kept.renderId}$`))])
  expect(remaining.some((dir) => dir.endsWith(dropped.renderId))).toBe(false)
})

it('删会话：封闭这棵树的新工作，撤销在途与租约；仍被别的会话转录引用的页面保留', async () => {
  const f = await fixture()
  const shared = (await f.publish('shared', '被分叉继承')).reference
  const own = (await f.publish('own', '本会话独有')).reference
  const source = join(f.hostRoot, 'pi', 'sessions', 'fork')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'session.jsonl'), `{"details":{"htmlRender":${JSON.stringify(shared)}}}`)
  f.transcriptRefs.set('fork', new Set([shared.renderId]))
  // 删除之后才第一次来查看的继承者：同一份转录，核过引用才放行
  f.sessions.add('later'); f.transcriptRefs.set('later', new Set([shared.renderId]))
  const lease = await f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'fork', renderId: shared.renderId })
  await f.service.stage(f.caller(), 'pending', { html: PAGE, title: '在途' })
  await f.service.releaseSession('root')
  expect(await f.snapshots()).toEqual([expect.stringMatching(new RegExp(`${shared.renderId}$`))])
  await expect(f.service.stage(f.caller(), 'after', { html: PAGE, title: 'x' })).rejects.toThrow('会话已删除')
  await expect(f.service.settle('root', 'pending', true)).rejects.toThrow('可视化候选不存在或已取消，未发布')
  await expect(f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'root', renderId: own.renderId })).rejects.toThrow('可视化不存在或已被回收')
  // 来源已删：保留下来的页面对继承它的会话照常可看——删除前看过的，和删除后才第一次来的；树里别的页面不随之放行
  expect((await f.service.acquire({ windowId: 1, docGen: 0, sessionId: 'fork', renderId: shared.renderId })).renderId).toBe(shared.renderId)
  expect((await f.service.acquire({ windowId: 2, docGen: 0, sessionId: 'later', renderId: shared.renderId })).renderId).toBe(shared.renderId)
  await expect(f.service.acquire({ windowId: 2, docGen: 0, sessionId: 'later', renderId: own.renderId })).rejects.toThrow('可视化不存在或已被回收')
  await expect(f.service.acquire({ windowId: 2, docGen: 0, sessionId: 'other', renderId: shared.renderId })).rejects.toThrow('该可视化不属于此会话')
  f.service.release(lease.leaseId)
})

it('删除时引用源读不完整：保留这棵树的全部快照，只清孤儿', async () => {
  const f = await fixture()
  await f.publish('one'); await f.publish('two')
  const orphan = join(f.hostRoot, 'html-renders', 'v1', 'sessions', 'root', 'root', randomUUID())
  await mkdir(orphan, { recursive: true })
  vi.mocked(referencedRenderIds).mockResolvedValueOnce({ ids: new Set(), complete: false, problems: ['源读不了'] })
  await f.service.releaseSession('root')
  expect(await f.snapshots()).toHaveLength(2)
  await expect(readFile(join(orphan, 'x'))).rejects.toThrow()
})

it('每根会话树的持久空间有预算：超出的在暂存时就拒绝，已发布的不动，别的树不受影响', async () => {
  const f = await fixture()
  await f.publish('first', '第一份')
  // 预算收到「已发布的那一页再多一点」：已有的不动，再来一页就超出。页面大小随注入的 bootstrap 变，不写死数字
  const [first] = await f.snapshots()
  const { bytes } = JSON.parse(await readFile(join(first, 'metadata.json'), 'utf8')) as { bytes: number }
  expect(bytes).toBeGreaterThan(0)
  limits.sessionBytes = bytes + 1
  const overflow = /GiB 上限，未发布：已发布的页面不会被自动删除，请让用户清理不再需要的会话$/
  await expect(f.service.stage(f.caller(), 'second', { html: PAGE, title: '超出' })).rejects.toThrow(overflow)
  // 子会话的页面归父会话的树：同一份预算
  await expect(f.service.stage(f.caller({ sessionId: 'child' }), 'child', { html: PAGE, title: '子会话' })).rejects.toThrow(overflow)
  // 别的树有自己的预算
  await expect(f.service.stage(f.caller({ sessionId: 'other', rootSessionId: 'other' }), 'free', { html: PAGE, title: '别的树' })).resolves.toBeUndefined()
  expect(await f.snapshots()).toHaveLength(1)
})

it('ready() 遇到瞬态列目录失败后清除缓存 Promise，后续请求可自动恢复', async () => {
  const f = await fixture()
  const listSpy = vi.spyOn(HtmlRenderStorage.prototype, 'list').mockRejectedValueOnce(new Error('EIO: transient'))
  try {
    await expect(f.service.stage(f.caller(), 'retry-1', { html: PAGE, title: '第一次失败' })).rejects.toThrow('EIO: transient')
    // 第一次失败不应永久毒化索引：下一次调用重新执行 list 并正常发布
    const published = await f.publish('retry-2', '恢复后发布')
    expect(published.committed).toBe(true)
    expect(listSpy).toHaveBeenCalledTimes(2)
  } finally {
    listSpy.mockRestore()
  }
})
