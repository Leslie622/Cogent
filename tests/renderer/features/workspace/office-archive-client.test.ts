import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { readOfficeResponse, validateOfficeArchiveInWorker } from '@/features/files/visual/office/office-archive-client'
import { OFFICE_ARCHIVE_LIMITS, validateOfficeArchive } from '@/features/files/visual/office/office-archive-profile'
import { SafeZipError } from '@shared/safe-zip'
import { ArchiveWorkerFake } from './office-archive-worker-fake'

const archive = () => zipSync({ 'word/document.xml': strToU8('docx') }).buffer
beforeEach(() => { ArchiveWorkerFake.instances = []; vi.stubGlobal('Worker', ArchiveWorkerFake) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('Office ZIP Worker 桥', () => {
  it('双向传递原始 buffer，完整成功后终止 Worker', async () => {
    const buffer = archive(), result = validateOfficeArchiveInWorker(buffer, 'doc.docx')
    const worker = ArchiveWorkerFake.instances[0]
    expect(worker.request?.buffer).toBe(buffer)
    expect(worker.transfers).toEqual([buffer])
    worker.complete()
    expect(await result).toBe(buffer)
    expect(worker.terminateCount).toBe(1)
  })
  it('已取消不创建 Worker，运行期间取消立即终止，迟到消息无效', async () => {
    const aborted = AbortSignal.abort(new Error('already cancelled'))
    await expect(validateOfficeArchiveInWorker(archive(), 'doc.docx', aborted)).rejects.toThrow('already cancelled')
    expect(ArchiveWorkerFake.instances).toHaveLength(0)
    const controller = new AbortController(), result = validateOfficeArchiveInWorker(archive(), 'doc.docx', controller.signal)
    const rejected = expect(result).rejects.toThrow('cancelled')
    controller.abort(new Error('cancelled'))
    const worker = ArchiveWorkerFake.instances[0]
    expect(worker.terminateCount).toBe(1)
    worker.complete()
    await rejected
  })
  it('创建 Worker 时发生取消，注册后复查并拒绝派发', async () => {
    const controller = new AbortController()
    const result = validateOfficeArchiveInWorker(archive(), 'doc.docx', controller.signal, {
      createWorker: () => {
        const worker = new ArchiveWorkerFake()
        controller.abort(new Error('cancelled in creation'))
        return worker as unknown as Worker
      }
    })
    await expect(result).rejects.toThrow('cancelled in creation')
    expect(ArchiveWorkerFake.instances[0].request).toBeUndefined()
    expect(ArchiveWorkerFake.instances[0].terminateCount).toBe(1)
  })
  it('超时、错误帧、畸形帧、Worker异常与派发失败均收尾', async () => {
    vi.useFakeTimers()
    const timed = validateOfficeArchiveInWorker(archive(), 'doc.docx', undefined, { timeoutMs: 10 })
    const timeout = expect(timed).rejects.toThrow('已终止')
    await vi.advanceTimersByTimeAsync(10); await timeout
    expect(ArchiveWorkerFake.instances[0].terminateCount).toBe(1)
    const failed = validateOfficeArchiveInWorker(archive(), 'doc.docx')
    ArchiveWorkerFake.instances[1].reply({ ok: false, error: 'bad ZIP' })
    await expect(failed).rejects.toThrow('bad ZIP')
    const malformed = validateOfficeArchiveInWorker(archive(), 'doc.docx')
    ArchiveWorkerFake.instances[2].reply({ ok: true, buffer: new ArrayBuffer(1) })
    await expect(malformed).rejects.toThrow('回包无效')
    const broken = validateOfficeArchiveInWorker(archive(), 'doc.docx')
    ArchiveWorkerFake.instances[3].dispatchEvent(new ErrorEvent('error', { message: 'crashed' }))
    await expect(broken).rejects.toThrow('crashed')
    const dispatch = validateOfficeArchiveInWorker(archive(), 'doc.docx', undefined, {
      createWorker: () => {
        const worker = new ArchiveWorkerFake()
        worker.postMessage = () => { throw new Error('cannot transfer') }
        return worker as unknown as Worker
      }
    })
    await expect(dispatch).rejects.toThrow('无法交给校验')
    expect(ArchiveWorkerFake.instances.every(worker => worker.terminateCount === 1)).toBe(true)
  })
  it('非ZIP老格式保留原始字节，改名老扩展的ZIP仍校验', async () => {
    const buffer = new ArrayBuffer(4)
    expect(await validateOfficeArchiveInWorker(buffer, 'legacy.doc')).toBe(buffer)
    expect(ArchiveWorkerFake.instances).toHaveLength(0)
    const disguised = validateOfficeArchiveInWorker(archive(), 'legacy.doc')
    ArchiveWorkerFake.instances[0].complete()
    await expect(disguised).resolves.toBeDefined()
  })
  it('纯 Worker profile 用实际展开量拒绝伪造小声明，不靠大型夹具', () => {
    const bytes = zipSync({ 'word/hidden.bin': new Uint8Array(128 * 1024), tail: strToU8('tail') })
    const data = new DataView(bytes.buffer), central = data.getUint32(bytes.length - 22 + 16, true)
    data.setUint32(22, 1, true); data.setUint32(central + 24, 1, true)
    expect(() => validateOfficeArchive(bytes.buffer, 'a.docx', {
      compressedBytes: 4096, entries: 2, entryBytes: 1024, totalBytes: 2048
    })).toThrow(SafeZipError)
  })
})

describe('Office 压缩输入读取', () => {
  it('按流获取同一原始字节且释放 reader，失败响应明确拒绝', async () => {
    const expected = archive(), controller = new AbortController()
    expect(await readOfficeResponse(new Response(expected), controller.signal)).toEqual(expected)
    await expect(readOfficeResponse(new Response('', { status: 500 }), controller.signal)).rejects.toThrow('字节加载失败')
    await expect(readOfficeResponse(new Response('small', { headers: { 'content-length': String(OFFICE_ARCHIVE_LIMITS.compressedBytes + 1) } }), controller.signal)).rejects.toThrow('预算')
  })
  it('读取中取消会取消真实 stream，不继续复制或启动解码', async () => {
    const controller = new AbortController(), cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ start(target) { target.enqueue(new Uint8Array([80, 75])) }, cancel })
    const result = readOfficeResponse(new Response(stream), controller.signal)
    const rejected = expect(result).rejects.toThrow('read cancelled')
    controller.abort(new Error('read cancelled'))
    await rejected
    expect(cancel).toHaveBeenCalled()
  })
})
