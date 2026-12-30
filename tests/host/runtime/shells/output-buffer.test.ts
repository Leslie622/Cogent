import { describe, expect, it } from 'vitest'
import { ShellOutputBuffer } from '../../../../src/host/runtime/shells/output-buffer'

describe('ShellOutputBuffer', () => {
  it('retains only trailing bytes and reports truncation', () => {
    const buffer = new ShellOutputBuffer(32)
    buffer.append(Buffer.from('0123456789abcdef', 'utf8'))
    buffer.append(Buffer.from('GHIJKLMNOPQRSTUV', 'utf8'))
    expect(buffer.totalBytes).toBe(32)
    expect(buffer.truncated).toBe(false)

    buffer.append(Buffer.from('WXYZ', 'utf8'))
    const tail = buffer.readTail(32)
    expect(tail.totalBytes).toBe(36)
    expect(tail.truncated).toBe(true)
    expect(tail.text.endsWith('WXYZ')).toBe(true)
    expect(Buffer.byteLength(tail.text, 'utf8')).toBeLessThanOrEqual(32)
  })

  it('skips orphaned leading UTF-8 continuation bytes after slicing', () => {
    const buffer = new ShellOutputBuffer(64)
    buffer.append(Buffer.from('中文测试ABC', 'utf8'))
    // '中文测试' = 12 字节, 'ABC' = 3 字节；取最后 5 字节会落在 '试'(E8 AF 95) 中间
    const tail = buffer.readTail(5)
    expect(tail.text).toBe('ABC')
    expect(tail.text.includes('\uFFFD')).toBe(false)
    expect(tail.truncated).toBe(true)
  })

  it('shrinks settled buffer to requested limit', () => {
    const buffer = new ShellOutputBuffer(128)
    buffer.append(Buffer.from('a'.repeat(100), 'utf8'))
    buffer.shrink(16)
    const tail = buffer.readTail(128)
    expect(tail.text).toBe('a'.repeat(16))
    expect(tail.totalBytes).toBe(100)
    expect(tail.truncated).toBe(true)
  })
})
