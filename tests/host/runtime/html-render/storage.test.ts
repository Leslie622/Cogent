/** HTML 快照受管存储：原子发布、按摘要读取、全量登记与越界拒绝。 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { HtmlRenderStorage, htmlRenderMetadataSchema } from '../../../../src/host/runtime/html-render/storage'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
async function fixture() {
  const hostRoot = await mkdtemp(join(tmpdir(), 'cogent-html-storage-')); roots.push(hostRoot)
  const storage = new HtmlRenderStorage(hostRoot)
  return { hostRoot, storage }
}
const meta = (html: string, extra: Record<string, unknown> = {}) => htmlRenderMetadataSchema.parse({
  version: 1, renderId: randomUUID(), rootSessionId: 'root-1', producerSessionId: 'child-1', turnId: 'turn-1', callId: 'call-1', createdAt: 1,
  bytes: Buffer.byteLength(html), sha256: sha(html), bootstrap: 1, title: '季度销量', height: 480, images: [], ...extra
})
const signal = (): AbortSignal => new AbortController().signal

it('发布先写字节再原子落元数据：目录按根会话/生产会话/renderId 推导，读取核对大小与摘要', async () => {
  const { storage } = await fixture()
  const document = meta('<!doctype html><html><body>季度销量</body></html>', { images: [{ mime: 'image/png', bytes: 70 }], heights: [[320, 400], [728, 350]] })
  await storage.publish(document, '<!doctype html><html><body>季度销量</body></html>', signal())
  const dir = storage.dir(document)
  expect(dir).toBe(join(storage.root, 'sessions', 'root-1', 'child-1', document.renderId))
  expect(storage.root.endsWith(join('html-renders', 'v1'))).toBe(true)
  expect(await readFile(join(dir, 'document.html'), 'utf8')).toBe('<!doctype html><html><body>季度销量</body></html>')
  expect(JSON.parse(await readFile(join(dir, 'metadata.json'), 'utf8'))).toEqual(document)
  expect(await storage.read(document)).toBe('<!doctype html><html><body>季度销量</body></html>')
  expect(await storage.list()).toEqual({ entries: [{ meta: document, dir }], orphans: [], problems: [] })
  // 不留临时文件：中途写入的候选文件都已换名
  const { readdir } = await import('node:fs/promises')
  expect((await readdir(dir)).sort()).toEqual(['document.html', 'metadata.json'])
})

it('读取只认摘要相符的持久字节：被改写、丢失或元数据不符都报错，不回退到当前源文件', async () => {
  const { storage } = await fixture()
  const document = meta('<p>frozen</p>')
  await storage.publish(document, '<p>frozen</p>', signal())
  await writeFile(join(storage.dir(document), 'document.html'), '<p>replaced by a later edit</p>')
  await expect(storage.read(document)).rejects.toThrow('可视化快照缺失或已损坏，无法打开；不会用当前源文件冒充当时的页面')
  await expect(storage.read({ ...document, bytes: document.bytes + 1 })).rejects.toThrow('不会用当前源文件冒充')
  await expect(storage.read({ ...document, sha256: '0'.repeat(64) })).rejects.toThrow('不会用当前源文件冒充')
  await rm(join(storage.dir(document), 'document.html'))
  await expect(storage.read(document)).rejects.toThrow('可视化快照已丢失，无法打开；不会用当前源文件冒充当时的页面')
  await expect(storage.read({ ...document, renderId: randomUUID() })).rejects.toThrow('可视化快照已丢失')
  const controller = new AbortController(); controller.abort(new Error('已取消'))
  await expect(storage.read(document, controller.signal)).rejects.toThrow('已取消')
})

it('发布前已取消或身份非法时什么都不留下', async () => {
  const { storage } = await fixture()
  const controller = new AbortController(); controller.abort(new Error('用户取消了本次调用'))
  const document = meta('<p>x</p>')
  await expect(storage.publish(document, '<p>x</p>', controller.signal)).rejects.toThrow('用户取消了本次调用')
  await expect(storage.read(document)).rejects.toThrow('可视化快照已丢失')
  // 目录由 ID 推导：带路径分隔或盘符的身份在落盘前就被拒绝，受管根里什么都不留
  await expect(storage.publish({ ...document, rootSessionId: '../escape' }, '<p>x</p>', signal())).rejects.toThrow()
  await expect(storage.publish({ ...document, producerSessionId: 'C:\\x' }, '<p>x</p>', signal())).rejects.toThrow()
  expect(await storage.list()).toEqual({ entries: [], orphans: [], problems: [] })
})

it('全量登记：有元数据才算已发布；元数据缺失是孤儿，损坏或与目录归属不符的保留现场并报告', async () => {
  const { storage } = await fixture()
  const kept = meta('<p>kept</p>')
  const misplaced = meta('<p>misplaced</p>')
  const broken = meta('<p>broken</p>')
  await storage.publish(kept, '<p>kept</p>', signal())
  await storage.publish(misplaced, '<p>misplaced</p>', signal())
  await storage.publish(broken, '<p>broken</p>', signal())
  // 元数据被改写成另一个 renderId：与目录归属不符
  await writeFile(join(storage.dir(misplaced), 'metadata.json'), JSON.stringify({ ...misplaced, renderId: randomUUID() }))
  await writeFile(join(storage.dir(broken), 'metadata.json'), '{ not json')
  const orphan = join(storage.root, 'sessions', 'root-1', 'child-1', randomUUID())
  await mkdir(orphan, { recursive: true })
  await writeFile(join(orphan, 'document.html'), '<p>published midway</p>')
  const listing = await storage.list()
  expect(listing.entries).toEqual([{ meta: kept, dir: storage.dir(kept) }])
  expect(listing.orphans).toEqual([orphan])
  expect(listing.problems).toHaveLength(2)
  expect(listing.problems).toEqual(expect.arrayContaining([expect.stringContaining('元数据与目录归属不符'), expect.stringContaining(broken.renderId)]))
  expect(listing.problems.some((problem) => problem.includes(misplaced.renderId) && problem.includes('元数据与目录归属不符'))).toBe(true)
  expect(storage.rootOf(orphan)).toBe('root-1')
  expect(storage.rootOf(storage.root)).toBeUndefined()
  expect(storage.rootOf(join(tmpdir(), 'elsewhere', 'root-1'))).toBeUndefined()
})

it('只删受管 sessions 根内的目录；目录被换成指向别处的链接后不再按快照读取', async () => {
  const { storage, hostRoot } = await fixture()
  const document = meta('<p>x</p>')
  await expect(storage.remove(join(hostRoot, 'html-renders', 'v1', 'sessions'))).rejects.toThrow('可视化存储路径越界')
  await expect(storage.remove(join(tmpdir(), 'cogent-html-storage-outside'))).rejects.toThrow('可视化存储路径越界')
  const outside = await mkdtemp(join(tmpdir(), 'cogent-html-storage-outside-')); roots.push(outside)
  const dir = join(storage.root, 'sessions', 'root-2', 'child-2', randomUUID())
  await mkdir(join(storage.root, 'sessions', 'root-2', 'child-2'), { recursive: true })
  await writeFile(join(outside, 'document.html'), '<p>smuggled</p>')
  // Windows 上用 junction，不需要创建符号链接的特权
  await symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir')
  const foreign = { ...document, rootSessionId: 'root-2', producerSessionId: 'child-2', renderId: basename(dir) }
  await expect(storage.read({ ...foreign, bytes: 18, sha256: sha('<p>smuggled</p>') })).rejects.toThrow('可视化快照目录被替换')
  await storage.remove(dir)
  expect(await readFile(join(outside, 'document.html'), 'utf8')).toBe('<p>smuggled</p>')
})
