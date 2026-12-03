/** 同一纯内核用于安装与文档解析：预检拒绝、实际流式预算、CRC 与提前停止均用真实 ZIP。 */
import { deflateSync, Inflate, strFromU8, strToU8, zipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import { readZipEntries, SafeZipError, visitZip, type ZipLimits } from '../../src/shared/safe-zip'

const limits: ZipLimits = { compressedBytes: 4 * 1024 * 1024, entries: 100, entryBytes: 4 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 }
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
function records(bytes: Uint8Array) {
  const data = view(bytes), end = bytes.length - 22
  let central = data.getUint32(end + 16, true)
  return Array.from({ length: data.getUint16(end + 10, true) }, () => {
    const entry = { central, local: data.getUint32(central + 42, true) }
    central += 46 + data.getUint16(central + 28, true) + data.getUint16(central + 30, true) + data.getUint16(central + 32, true)
    return entry
  })
}
function patchOriginal(bytes: Uint8Array, index: number, size: number): void {
  const data = view(bytes), record = records(bytes)[index]
  data.setUint32(record.local + 22, size, true); data.setUint32(record.central + 24, size, true)
}
function expectCode(action: () => unknown, code: SafeZipError['code']): SafeZipError {
  try { action() } catch (error) {
    expect(error).toBeInstanceOf(SafeZipError)
    expect((error as SafeZipError).code).toBe(code)
    return error as SafeZipError
  }
  throw new Error('预期 ZIP 被拒绝')
}
function descriptorZip(signed: boolean, level: 0 | 9 = 9, text = 'descriptor 正文'): Uint8Array {
  const raw = zipSync({ 'word/document.xml': strToU8(text) }, { level })
  const record = records(raw)[0], data = view(raw), extra = signed ? 16 : 12
  const result = new Uint8Array(raw.length + extra)
  result.set(raw.subarray(0, record.central))
  const descriptor = new DataView(result.buffer, record.central, extra)
  let offset = 0
  if (signed) { descriptor.setUint32(0, 0x08074b50, true); offset = 4 }
  for (const [field, source] of [[0, 16], [4, 20], [8, 24]]) descriptor.setUint32(offset + field, data.getUint32(record.central + source, true), true)
  result.set(raw.subarray(record.central), record.central + extra)
  const patched = view(result)
  patched.setUint16(record.local + 6, data.getUint16(record.local + 6, true) | 8, true)
  for (const field of [14, 18, 22]) patched.setUint32(record.local + field, 0, true)
  patched.setUint16(record.central + extra + 8, data.getUint16(record.central + 8, true) | 8, true)
  patched.setUint32(result.length - 22 + 16, record.central + extra, true)
  return result
}
function withExtra(raw: Uint8Array, extra: Uint8Array): Uint8Array {
  const data = view(raw), record = records(raw)[0]
  const localNameEnd = 30 + data.getUint16(26, true)
  const centralNameEnd = record.central + 46 + data.getUint16(record.central + 28, true)
  const chunks = [raw.subarray(0, localNameEnd), extra, raw.subarray(localNameEnd, centralNameEnd), extra, raw.subarray(centralNameEnd)]
  const result = new Uint8Array(raw.length + extra.length * 2)
  let at = 0
  for (const chunk of chunks) { result.set(chunk, at); at += chunk.length }
  const patched = view(result), end = result.length - 22
  patched.setUint16(28, extra.length, true)
  patched.setUint16(record.central + extra.length + 30, extra.length, true)
  patched.setUint32(end + 16, record.central + extra.length, true)
  patched.setUint32(end + 12, data.getUint32(raw.length - 22 + 12, true) + extra.length, true)
  return result
}
function replacePayload(raw: Uint8Array, payload: Uint8Array): Uint8Array {
  const original = view(raw), record = records(raw)[0]
  const start = record.local + 30 + original.getUint16(record.local + 26, true) + original.getUint16(record.local + 28, true)
  const central = start + payload.length, result = new Uint8Array(central + raw.length - record.central)
  result.set(raw.subarray(0, start)); result.set(payload, start); result.set(raw.subarray(record.central), central)
  const data = view(result)
  data.setUint32(record.local + 18, payload.length, true); data.setUint32(central + 20, payload.length, true)
  data.setUint32(result.length - 22 + 16, central, true)
  return result
}

describe('安全 ZIP · 正常解码', () => {
  it.each([
    ['stored block', 'hello'.repeat(1000), 0, 0],
    ['fixed huffman', 'hello', 9, 1],
    ['dynamic huffman', 'a long repeated sentence to force dynamic huffman coding '.repeat(1000), 9, 2]
  ] as const)('DEFLATE %s 完整流可读，末字节合法padding不要求归零', (_label, text, level, type) => {
    const content = strToU8(text), raw = zipSync({ file: content }), payload = deflateSync(content, { level })
    expect((payload[0] >>> 1) & 3).toBe(type)
    expect(readZipEntries(replacePayload(raw, payload), limits).get('file')).toEqual(content)
    if (type !== 0) {
      // fflate 0.8.3 推送后 s.p 为末字节已消费位数；修改其余高位仍是合法字节填充。
      const inflater = new Inflate(() => {})
      inflater.push(payload, true)
      const usedBits = (inflater as unknown as { s: { p: number } }).s.p
      expect(usedBits).toBeGreaterThan(0)
      payload[payload.length - 1] |= (0xff << usedBits) & 0xff
      expect(readZipEntries(replacePayload(raw, payload), limits).get('file')).toEqual(content)
    }
  })
  it.each([0, 9] as const)('STORED/DEFLATE level %s 支持目录、空文件、中文与非零 byteOffset', level => {
    const raw = zipSync({ 'folder/': new Uint8Array(), 'folder/empty.txt': new Uint8Array(), 'folder/测试.txt': strToU8('正文 % <xml/>') }, { level })
    const wrapped = new Uint8Array(raw.length + 19); wrapped.set(raw, 11)
    const bytes = wrapped.subarray(11, 11 + raw.length)
    const result = readZipEntries(bytes, limits)
    expect([...result.keys()]).toEqual(['folder/empty.txt', 'folder/测试.txt'])
    expect(result.get('folder/empty.txt')).toEqual(new Uint8Array())
    expect(strFromU8(result.get('folder/测试.txt')!)).toBe('正文 % <xml/>')
    expect(visitZip(bytes, limits)).toMatchObject({ entries: 3, totalBytes: strToU8('正文 % <xml/>').length })
  })
  it.each([[false, 0], [true, 0], [false, 9], [true, 9]] as const)('ZIP32 descriptor（signature=%s, level=%s）使用真实负载并核验声明', (signed, level) => {
    const bytes = descriptorZip(signed, level)
    expect(strFromU8(readZipEntries(bytes, limits).get('word/document.xml')!)).toBe('descriptor 正文')
    const record = records(bytes)[0], corrupted = bytes.slice()
    corrupted[record.central - (signed ? 16 : 12) + (signed ? 4 : 0)] ^= 1
    expectCode(() => visitZip(corrupted, limits), 'corrupt')
  })
  it('descriptor 的 STORED 负载包含 ZIP 头/descriptor 签名仍按已核跨度消费', () => {
    const text = 'prefix PK\u0007\u0008middle PK\u0003\u0004suffix'
    expect(strFromU8(readZipEntries(descriptorZip(true, 0, text), limits).get('word/document.xml')!)).toBe(text)
  })
  it('Unicode 路径扩展只接受与原名相同的解释，不能改名为根外路径', () => {
    const raw = zipSync({ member: strToU8('content') })
    const makeExtra = (name: string) => {
      const encoded = strToU8(name), result = new Uint8Array(9 + encoded.length), data = view(result)
      data.setUint16(0, 0x7075, true); data.setUint16(2, 5 + encoded.length, true); result[4] = 1
      // 对同一 ASCII 文件名造包，直接从一个 STORED ZIP 的 CRC 取得文件名校验。
      const nameZip = zipSync({ crc: strToU8('member') }, { level: 0 })
      data.setUint32(5, view(nameZip).getUint32(records(nameZip)[0].central + 16, true), true)
      result.set(encoded, 9); return result
    }
    expect(strFromU8(readZipEntries(withExtra(raw, makeExtra('member')), limits).get('member')!)).toBe('content')
    expectCode(() => visitZip(withExtra(raw, makeExtra('../escape')), limits), 'unsafe-path')
    const invalid = withExtra(raw, makeExtra('member')); invalid[30 + 'member'.length + 5] ^= 1
    expectCode(() => visitZip(invalid, limits), 'corrupt')
  })
  it('普通 ZIP 注释与空归档可读，预算边界相等可通过', () => {
    const bytes = zipSync({ 'a.txt': strToU8('abc') }, { comment: 'ZIP 注释' })
    expect(strFromU8(readZipEntries(bytes, { compressedBytes: bytes.length, entries: 1, entryBytes: 3, totalBytes: 3 }).get('a.txt')!)).toBe('abc')
    expect(visitZip(zipSync({}), limits)).toEqual({ entries: 0, totalBytes: 0, compressedBytesRead: 0 })
  })
  it('规范化普通相对分隔符；选择器只保留目标，不返回目录', () => {
    const bytes = zipSync({ './word/': new Uint8Array(), './word//document.xml': strToU8('xml'), 'media\\image.bin': strToU8('img') })
    const result = readZipEntries(bytes, limits, entry => entry.name.endsWith('.xml'))
    expect([...result.keys()]).toEqual(['word/document.xml'])
  })
})

describe('安全 ZIP · 解码前拒绝', () => {
  it.each(['../escape', 'nested/../escape', '/root', '\\\\server\\share', 'C:\\escape', 'C:relative', '\\\\?\\C:\\escape',
    'bad\0name', 'bad\u0001name', 'dir/file:stream', 'NUL.txt', 'CON', 'COM1.cfg', 'LPT¹.txt', 'trailing.', 'trailing ', 'a/?file', 'dir/.',
    'PROGRA~1/file', 'dir/LONGFI~1.XML', 'A1B2C3~99/entry', 'AB1234~1.DOC', 'CONIN$', 'conout$.txt', 'dir/CONOUT$'])('非法跨平台路径：%s', name => {
    const onEntry = vi.fn()
    expectCode(() => visitZip(zipSync({ safe: new Uint8Array(), [name]: new Uint8Array() }), limits, { onEntry }), 'unsafe-path')
    expect(onEntry).not.toHaveBeenCalled()
  })
  it('先登记长目录再用8.3短名写同一物理目录，在创建任何文件前拒绝整个包', () => {
    const starts: string[] = []
    const bytes = zipSync({ 'Program Files/': new Uint8Array(), 'Program Files/safe.txt': strToU8('safe'), 'PROGRA~1/other.txt': strToU8('alias') })
    expectCode(() => visitZip(bytes, limits, { onEntry: entry => starts.push(entry.name) }), 'unsafe-path')
    expect(starts).toEqual([])
  })
  it.each(['CON .txt', 'NUL .txt', 'COM1 .cfg', 'AUX .xml', 'CONIN$ .txt', 'CONOUT$  .txt', 'folder/LPT1 .cfg'])('设备名stem尾空格变体在整包写出前拒绝：%s', name => {
    const onEntry = vi.fn(), onData = vi.fn()
    const bytes = zipSync({ 'first.txt': strToU8('safe'), [name]: strToU8('device') })
    expectCode(() => visitZip(bytes, limits, { onEntry, onData }), 'unsafe-path')
    expect(onEntry).not.toHaveBeenCalled()
    expect(onData).not.toHaveBeenCalled()
  })
  it.each([['A', 'a'], ['σ', 'ς'], ['I', 'ı'], ['a/./b', 'a/b'], ['a\\b', 'a/b'], ['folder/', 'folder'], ['file', 'file/nested'], ['file/nested', 'file']])('重复或父文件冲突：%s 与 %s', (one, two) => {
    expectCode(() => visitZip(zipSync({ [one]: new Uint8Array(), [two]: new Uint8Array() }), limits), 'duplicate-path')
  })
  it('不同子文件不能借父目录大小写别名在Windows合并，且正常同拼写父目录不受影响', () => {
    const starts = vi.fn()
    expectCode(() => visitZip(zipSync({ 'foo/a': strToU8('a'), 'FOO/b': strToU8('b') }), limits, { onEntry: starts }), 'duplicate-path')
    expect(starts).not.toHaveBeenCalled()
    expect([...readZipEntries(zipSync({ 'foo/a': strToU8('a'), 'foo/b': strToU8('b') }), limits).keys()]).toEqual(['foo/a', 'foo/b'])
  })
  it.each([0o120777, 0o020666, 0o010666, 0o060666, 0o140666])('拒绝 Unix 链接/设备/FIFO/socket mode=%s', mode => {
    const bytes = zipSync({ member: new Uint8Array() }), data = view(bytes)
    data.setUint32(records(bytes)[0].central + 38, (mode << 16) >>> 0, true)
    expectCode(() => visitZip(bytes, limits), 'unsafe-path')
  })
  it('拒绝 Windows reparse 标记与目录伪装为带内容文件', () => {
    const bytes = zipSync({ member: strToU8('x') }), data = view(bytes), central = records(bytes)[0].central
    data.setUint32(central + 38, 0x400, true)
    expectCode(() => visitZip(bytes, limits), 'unsafe-path')
    data.setUint32(central + 38, 0x10, true)
    expectCode(() => visitZip(bytes, limits), 'corrupt')
  })
  it.each([
    { compressedBytes: 1 }, { entries: 0 }, { entryBytes: 2 }, { totalBytes: 2 },
    { entries: Number.NaN }, { totalBytes: Infinity }, { entryBytes: -1 }
  ])('所有预算在写出前检查：%j', policy => {
    const onEntry = vi.fn(), bytes = zipSync({ member: strToU8('abc') })
    expectCode(() => visitZip(bytes, { ...limits, ...policy }, { onEntry }), 'limit')
    expect(onEntry).not.toHaveBeenCalled()
  })
  it('条目声明总量包括未选中的成员；预检完整包后才进入选择器', () => {
    const select = vi.fn(() => false), bytes = zipSync({ first: strToU8('ab'), second: strToU8('cd') })
    expectCode(() => readZipEntries(bytes, { ...limits, totalBytes: 3 }, select), 'limit')
    expect(select).not.toHaveBeenCalled()
  })
  it.each([1, 64, 8192])('拒绝加密标志 %s', flag => {
    const bytes = zipSync({ member: new Uint8Array() }), record = records(bytes)[0], data = view(bytes)
    data.setUint16(record.central + 8, flag, true)
    expectCode(() => visitZip(bytes, limits), 'unsupported')
  })
  it('拒绝 ZIP64、多卷、不支持的方法和伪造本地头', () => {
    for (const change of [
      (bytes: Uint8Array) => view(bytes).setUint32(records(bytes)[0].central + 24, 0xffffffff, true),
      (bytes: Uint8Array) => view(bytes).setUint16(bytes.length - 22 + 4, 1, true),
      (bytes: Uint8Array) => view(bytes).setUint16(records(bytes)[0].central + 10, 12, true)
    ]) {
      const bytes = zipSync({ member: strToU8('x') }); change(bytes)
      expectCode(() => visitZip(bytes, limits), 'unsupported')
    }
    const bytes = zipSync({ member: strToU8('x') }), data = view(bytes)
    data.setUint16(records(bytes)[0].local + 6, 8, true)
    expectCode(() => visitZip(bytes, limits), 'corrupt')
  })
  it('ZIP64 扩展、损坏扩展字段、非法 UTF-8 文件名和伪造注释内 EOCD 均拒绝', () => {
    const raw = zipSync({ member: strToU8('x') })
    expectCode(() => visitZip(withExtra(raw, new Uint8Array([1, 0, 0, 0])), limits), 'unsupported')
    expectCode(() => visitZip(withExtra(raw, new Uint8Array([2, 0, 9, 0])), limits), 'corrupt')
    const invalidName = raw.slice(), record = records(raw)[0], data = view(invalidName)
    data.setUint16(record.local + 6, 0x800, true); data.setUint16(record.central + 8, 0x800, true)
    invalidName[record.local + 30] = 0xff; invalidName[record.central + 46] = 0xff
    expectCode(() => visitZip(invalidName, limits), 'corrupt')
    const comment = new Uint8Array(raw.length + 22); comment.set(raw)
    view(comment).setUint16(raw.length - 2, 22, true)
    view(comment).setUint32(raw.length, 0x06054b50, true)
    view(comment).setUint32(raw.length + 16, raw.length, true)
    expectCode(() => visitZip(comment, limits), 'corrupt')
  })
})

describe('安全 ZIP · 实际展开、完整性与提前停止', () => {
  it.each([
    new Uint8Array([0, 0, 0, 0]),
    new Uint8Array([80, 75, 3, 4]),
    deflateSync(strToU8('concatenated stream'))
  ])('DEFLATE EOF 后的垃圾或第二条流即使 CRC/声明正确也拒绝：%j', tail => {
    const data = strToU8('hello'.repeat(100)), raw = zipSync({ file: data }), payload = deflateSync(data)
    const joined = new Uint8Array(payload.length + tail.length); joined.set(payload); joined.set(tail, payload.length)
    const onData = vi.fn()
    expectCode(() => visitZip(replacePayload(raw, joined), limits, { onData }), 'corrupt')
    expect(onData).not.toHaveBeenCalled()
  })
  it('缺少BFINAL终止标记，即使产出和CRC已经正确也拒绝', () => {
    const data = strToU8('hello'), raw = zipSync({ file: data }), payload = deflateSync(data)
    payload[0] &= 0xfe
    expectCode(() => visitZip(replacePayload(raw, payload), limits), 'corrupt')
  })
  it('EOF出现在声明负载中途，不继续推送剩余垃圾块', () => {
    const data = strToU8('hello'.repeat(100)), payload = deflateSync(data), tail = new Uint8Array(payload.length + 4096)
    tail.set(payload)
    const onData = vi.fn()
    const error = expectCode(() => visitZip(replacePayload(zipSync({ file: data }), tail), limits, { onData }), 'corrupt')
    expect(error.stats.compressedBytesRead).toBeLessThanOrEqual(1024)
    expect(onData).not.toHaveBeenCalled()
  })
  it('fflate内部状态形状变化时fail closed，不把已收到的解码结果交给sink', () => {
    const original = Object.getOwnPropertyDescriptor(Inflate.prototype, 'push')!.value as (this: Inflate, chunk: Uint8Array, final?: boolean) => void
    const changed = vi.spyOn(Inflate.prototype, 'push').mockImplementation(function (this: Inflate, chunk, final) {
      original.call(this, chunk, final)
      delete (this as unknown as { s?: unknown }).s
    })
    const onData = vi.fn()
    try {
      expectCode(() => visitZip(zipSync({ file: strToU8('hello') }), limits, { onData }), 'unsupported')
      expect(onData).not.toHaveBeenCalled()
    } finally { changed.mockRestore() }
  })
  it('头部同时伪造 1 字节，实际超限时停止推送，越界块不交给 sink', () => {
    const bytes = zipSync({ bomb: new Uint8Array(2 * 1024 * 1024).fill(65), tail: strToU8('not visited') }, { level: 9 })
    patchOriginal(bytes, 0, 1)
    const starts: string[] = [], data = vi.fn()
    const error = expectCode(() => visitZip(bytes, { ...limits, entryBytes: 32 * 1024, totalBytes: 64 * 1024 }, {
      onEntry: entry => starts.push(entry.name), onData: data
    }), 'limit')
    expect(error.stats.compressedBytesRead).toBeLessThan(view(bytes).getUint32(records(bytes)[0].central + 20, true))
    expect(error.stats.compressedBytesRead).toBeLessThanOrEqual(1024)
    expect(error.stats.totalBytes).toBeGreaterThan(32 * 1024)
    expect(starts).toEqual(['bomb'])
    expect(data).not.toHaveBeenCalled()
  })
  it('实际总量跨成员累计，未选中的成员仍触发总预算', () => {
    const bytes = zipSync({ first: new Uint8Array(32 * 1024), hidden: new Uint8Array(64 * 1024), tail: strToU8('tail') })
    patchOriginal(bytes, 1, 1)
    expectCode(() => readZipEntries(bytes, { ...limits, totalBytes: 48 * 1024 }, entry => entry.name === 'first'), 'limit')
  })
  it('实际大小谎报即使未超预算也不接受；上报过大也在完成时拒绝', () => {
    const short = zipSync({ file: strToU8('actual') }); patchOriginal(short, 0, 1)
    expectCode(() => visitZip(short, limits), 'corrupt')
    const long = zipSync({ file: strToU8('actual') }); patchOriginal(long, 0, 100)
    expectCode(() => visitZip(long, limits), 'corrupt')
  })
  it('CRC 错误包括未选择成员，不能用中央/本地头一致洗白', () => {
    const bytes = zipSync({ visible: strToU8('safe'), hidden: strToU8('damaged') })
    const data = view(bytes), record = records(bytes)[1], wrong = data.getUint32(record.central + 16, true) ^ 1
    data.setUint32(record.central + 16, wrong >>> 0, true); data.setUint32(record.local + 14, wrong >>> 0, true)
    expectCode(() => readZipEntries(bytes, limits, entry => entry.name === 'visible'), 'corrupt')
  })
  it('STORED 的长度不一致提前拒绝；相同长度的负载篡改在 CRC 检查拒绝', () => {
    const bytes = zipSync({ file: strToU8('actual') }, { level: 0 }), record = records(bytes)[0]
    const forged = bytes.slice(); patchOriginal(forged, 0, 1)
    expectCode(() => visitZip(forged, limits), 'corrupt')
    bytes[record.local + 30 + 'file'.length] ^= 1
    expectCode(() => visitZip(bytes, limits), 'corrupt')
  })
  it('截断、未登记成员、重叠跨度、本地名称和 descriptor 不一致均拒绝', () => {
    const base = zipSync({ first: strToU8('first'), second: strToU8('second') }), list = records(base)
    for (const size of [0, 1, 4, 21, 22, base.length - 1]) expectCode(() => visitZip(base.subarray(0, size), limits), 'corrupt')
    const overlap = base.slice(); view(overlap).setUint32(list[1].central + 42, 0, true)
    expectCode(() => visitZip(overlap, limits), 'corrupt')
    const name = base.slice(); name[list[0].local + 30] ^= 1
    expectCode(() => visitZip(name, limits), 'corrupt')
    const missing = base.slice(); view(missing).setUint16(missing.length - 22 + 8, 1, true); view(missing).setUint16(missing.length - 22 + 10, 1, true)
    expectCode(() => visitZip(missing, limits), 'corrupt')
  })
  it('中央与本地压缩跨度同时伪造为截断数据，仍由解码器拒绝', () => {
    const raw = zipSync({ file: strToU8('hello'.repeat(100)) }, { level: 9 }), record = records(raw)[0]
    const bytes = new Uint8Array(raw.length - 1)
    bytes.set(raw.subarray(0, record.central - 1)); bytes.set(raw.subarray(record.central), record.central - 1)
    const data = view(bytes), compressed = view(raw).getUint32(record.central + 20, true) - 1
    data.setUint32(record.local + 18, compressed, true)
    data.setUint32(record.central - 1 + 20, compressed, true)
    data.setUint32(bytes.length - 22 + 16, record.central - 1, true)
    expectCode(() => visitZip(bytes, limits), 'corrupt')
  })
  it('sink 抛错立即停止且保留原异常，后续成员不进入', () => {
    const bytes = zipSync({ first: strToU8('first'), second: strToU8('second') }), cause = new Error('disk full'), starts: string[] = []
    expect(() => visitZip(bytes, limits, {
      onEntry: entry => starts.push(entry.name), onData: () => { throw cause }
    })).toThrow(cause)
    expect(starts).toEqual(['first'])
  })
})
