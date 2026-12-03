/** 引擎 stdio 按行拆分：跨块多字节字符、CRLF、EOF 残行与单帧上限。 */
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { splitLines } from '../../../../src/electron/main/host/line-splitter'

it('按换行拆分并去掉 CR，跨块的多字节字符只在整行解码一次', async () => {
  const stream = new PassThrough(), lines: string[] = []
  splitLines(stream, line => lines.push(line), () => {})
  const text = Buffer.from('{"a":"中文😀"}\r\n')
  stream.write(text.subarray(0, 12)); stream.write(text.subarray(12, 20)); stream.write(text.subarray(20))
  stream.write(Buffer.from('tail'))
  await new Promise<void>(resolve => { stream.once('end', resolve); stream.end() })
  expect(lines).toEqual(['{"a":"中文😀"}', 'tail'])
})

it('空行不上报；多行同块一次全部上报', async () => {
  const stream = new PassThrough(), lines: string[] = []
  splitLines(stream, line => lines.push(line), () => {})
  stream.write('a\n\nbb\nccc')
  await new Promise<void>(resolve => { stream.once('end', resolve); stream.end() })
  expect(lines).toEqual(['a', 'bb', 'ccc'])
})

it('待处理片段超过上限：上报一次并停止读取，后续数据与残行都不再到达', () => {
  const stream = new PassThrough(), onLine = vi.fn(), onOverflow = vi.fn()
  splitLines(stream, onLine, onOverflow, 8)
  stream.write('ok\n')
  stream.write('123456789')
  stream.write('more\nignored')
  stream.end()
  expect(onLine.mock.calls).toEqual([['ok']])
  expect(onOverflow).toHaveBeenCalledOnce()
  expect(onOverflow).toHaveBeenCalledWith(9)
  expect(stream.listenerCount('data')).toBe(0)
})

it('detach 返回值可提前停止读取', () => {
  const stream = new PassThrough(), onLine = vi.fn()
  const detach = splitLines(stream, onLine, () => {})
  detach()
  stream.write('x\n'); stream.end()
  expect(onLine).not.toHaveBeenCalled()
})

it.each([['123456789\n'], ['1234', '56789\nafter\n']])('带换行的超限帧也在解码前拒绝：%j', (...chunks) => {
  const stream = new PassThrough(), onLine = vi.fn(), onOverflow = vi.fn()
  splitLines(stream, onLine, onOverflow, 8)
  for (const chunk of chunks) stream.write(chunk)
  expect(onLine).not.toHaveBeenCalled()
  expect(onOverflow).toHaveBeenCalledExactlyOnceWith(9)
  stream.destroy()
})

it('预算按 UTF-8 字节计算，恰好达到上限的帧可用', () => {
  const stream = new PassThrough(), onLine = vi.fn(), onOverflow = vi.fn()
  splitLines(stream, onLine, onOverflow, 6)
  stream.write('中文\n')
  stream.write('中文a\n')
  expect(onLine).toHaveBeenCalledExactlyOnceWith('中文')
  expect(onOverflow).toHaveBeenCalledExactlyOnceWith(7)
  stream.destroy()
})

it('回调内 detach 后同一块剩余帧也不会发布', () => {
  const stream = new PassThrough(), onLine = vi.fn(() => detach())
  const detach = splitLines(stream, onLine, () => {})
  stream.write('a\nb\n')
  expect(onLine).toHaveBeenCalledExactlyOnceWith('a')
  stream.destroy()
})
