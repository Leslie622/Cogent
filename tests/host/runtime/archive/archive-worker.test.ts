/** 实际 Node Worker 源码夹具：有界读取、逐块落盘、失败后终止/可清理，缺入口不能主线程回退。 */
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import { createArchiveExtractor, type ArchiveExtractor } from '../../../../src/host/runtime/archive/client'

const root = mkdtempSync(join(tmpdir(), 'cogent-archive-worker-'))
const workerPath = join(root, 'worker.mjs'), clients: ArchiveExtractor[] = []
const limits = { compressedBytes: 1024 * 1024, entries: 20, entryBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 }
beforeAll(async () => { await build({ entryPoints: [resolve('src/host/runtime/archive/worker.ts')], outfile: workerPath, bundle: true, platform: 'node', format: 'esm', target: 'node22' }) })
afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.dispose())) })
afterAll(() => rmSync(root, { recursive: true, force: true }))
function fixture(name: string, bytes: Uint8Array, worker = workerPath) {
  const sourcePath = join(root, name + '.zip'), destination = join(root, name)
  writeFileSync(sourcePath, bytes)
  const client = createArchiveExtractor({ workerPath: worker }); clients.push(client)
  return { client, sourcePath, destination, limits }
}

it('STORED/DEFLATE 与零长度文件逐块写 staging，只回统计且 Host 事件循环仍可响应', async () => {
  const files = { 'nested/large.txt': strToU8('archive-worker-body '.repeat(30000)), 'nested/empty.txt': new Uint8Array(), 'small.txt': strToU8('中文') }
  for (const level of [0, 6] as const) {
    const app = fixture('ok-' + level, zipSync(files, { level }))
    let ticked = false
    const tick = new Promise<void>(done => setImmediate(() => { ticked = true; done() }))
    const stats = await app.client.extract(app)
    await tick
    expect(ticked).toBe(true); expect(stats.entries).toBe(3)
    expect(Object.keys(stats).sort()).toEqual(['compressedBytesRead', 'entries', 'totalBytes'])
    expect(readFileSync(join(app.destination, 'nested', 'large.txt'))).toEqual(Buffer.from(files['nested/large.txt']))
    expect(readFileSync(join(app.destination, 'nested', 'empty.txt'))).toHaveLength(0)
    expect(readFileSync(join(app.destination, 'small.txt'), 'utf8')).toBe('中文')
  }
})

it('超压缩/实际展开预算与坏 CRC 不发布；reject 后目录已无 Worker 持有且可以移除', async () => {
  const bytes = Buffer.from(zipSync({ 'body.txt': strToU8('x'.repeat(20000)) }))
  const compressed = fixture('compressed', bytes)
  await expect(compressed.client.extract({ ...compressed, limits: { ...limits, compressedBytes: bytes.length - 1 } })).rejects.toThrow('压缩字节')
  const actual = Buffer.from(bytes)
  const central = actual.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  actual.writeUInt32LE(1, 22); actual.writeUInt32LE(1, central + 24)
  const forged = fixture('forged', actual)
  await expect(forged.client.extract({ ...forged, limits: { ...limits, entryBytes: 1000 } })).rejects.toThrow('实际展开量')
  rmSync(forged.destination, { recursive: true, force: true })
  const crc = Buffer.from(bytes); crc.writeUInt32LE(0, 14); crc.writeUInt32LE(0, central + 16)
  const corrupt = fixture('crc', crc)
  await expect(corrupt.client.extract(corrupt)).rejects.toThrow('CRC')
  rmSync(corrupt.destination, { recursive: true, force: true })
})

it('目的叶目录必须全新且缺失 Worker 明确失败，不写回退数据', async () => {
  const bytes = zipSync({ 'body.txt': strToU8('safe') })
  const app = fixture('existing', bytes)
  mkdirSync(app.destination)
  await expect(app.client.extract(app)).rejects.toThrow('EEXIST')
  expect(readdirSync(app.destination)).toEqual([])
  const missing = fixture('missing', bytes, join(root, 'does-not-exist.mjs'))
  await expect(missing.client.extract(missing)).rejects.toThrow()
  expect(readdirSync(root)).not.toContain('missing')
})
