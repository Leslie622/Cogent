/**
 * HTML 快照受管存储（对话内 HTML 可视化）：`<hostRoot>/html-renders/v1/sessions/<根会话>/<生产会话>/<renderId>/`
 * 存 `document.html` 与不可变的 `metadata.json`。
 *
 * 目录与 ID 只由 Host 推导，随机 ID 保证不原地覆盖任何已被引用的字节。发布先写字节、再原子落元数据：
 * 有元数据才算已发布，崩溃夹在中间的目录是没有引用的孤儿，由回收清理。读取先核大小与摘要，损坏就报错，
 * 不回退到当前源文件冒充旧版本。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { HTML_RENDER_LIMITS } from '../../../protocol'
import { writeAtomicFile } from '../../../node/atomic-file'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const renderId = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const height = z.number().int().min(HTML_RENDER_LIMITS.minHint).max(HTML_RENDER_LIMITS.maxHint)

export const htmlRenderMetadataSchema = z.object({
  version: z.literal(1),
  renderId,
  /** 存储树与预算的归属：子会话的页面归父会话的树 */
  rootSessionId: id,
  /** 实际调用工具的会话 */
  producerSessionId: id,
  turnId: id,
  callId: z.string().min(1).max(512),
  createdAt: z.number().int().nonnegative(),
  /** 成品字节数与摘要 */
  bytes: z.number().int().positive().max(HTML_RENDER_LIMITS.pageBytes),
  sha256: digest,
  /** 注入的 bootstrap 版本：主题变量、高度上报与消息桥的合同变更时递增 */
  bootstrap: z.literal(1),
  title: z.string().min(1).max(HTML_RENDER_LIMITS.titleUnits),
  height,
  heights: z.array(z.tuple([z.number().int().min(1).max(10_000), height])).min(1).max(24).optional(),
  /** 内嵌图片登记表：与页内 `data-cogent-image` 序号对应 */
  images: z.array(z.object({ mime: z.string().regex(/^image\/[a-z0-9.+-]+$/), bytes: z.number().int().positive().max(HTML_RENDER_LIMITS.imageBytes) })).max(9999)
})
export type HtmlRenderMetadata = z.infer<typeof htmlRenderMetadataSchema>
export type HtmlRenderIdentity = Pick<HtmlRenderMetadata, 'rootSessionId' | 'producerSessionId' | 'renderId'>

export interface StoredHtmlRender { meta: HtmlRenderMetadata; dir: string }
export interface HtmlRenderListing { entries: StoredHtmlRender[]; orphans: string[]; problems: string[] }

const signature = (info: Stats): string => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function directories(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

export class HtmlRenderStorage {
  readonly root: string
  private readonly sessions: string
  constructor(hostRoot: string) {
    this.root = join(hostRoot, 'html-renders', 'v1')
    this.sessions = join(this.root, 'sessions')
  }

  dir(meta: HtmlRenderIdentity): string {
    return join(this.sessions, id.parse(meta.rootSessionId), id.parse(meta.producerSessionId), renderId.parse(meta.renderId))
  }

  /** 原子发布：字节落盘并 fsync 后换名，随后原子写元数据；中途失败整个目录回收，不留半份成品。 */
  async publish(meta: HtmlRenderMetadata, html: string, signal: AbortSignal): Promise<void> {
    const dir = this.dir(meta)
    await mkdir(dir, { recursive: true })
    let published = false
    try {
      signal.throwIfAborted()
      const candidate = join(dir, `document-${randomUUID()}.tmp`)
      const file = await open(candidate, 'wx', 0o600)
      try { await file.writeFile(html, { signal }); await file.sync() } finally { await file.close() }
      await rename(candidate, join(dir, 'document.html'))
      signal.throwIfAborted()
      await writeAtomicFile(join(dir, 'metadata.json'), JSON.stringify(meta), { mode: 0o600 })
      published = true
    } finally {
      if (!published) await rm(dir, { recursive: true, force: true }).catch((error: unknown) => process.stderr.write(`[html-render] 回收未发布目录失败：${message(error)}\n`))
    }
  }

  /** 读取持久页面：只认受管根内的真实目录与摘要相符的字节。缺失一律报既定原因，不把原始错误与路径带出去。 */
  async read(meta: HtmlRenderIdentity & Pick<HtmlRenderMetadata, 'bytes' | 'sha256'>, signal?: AbortSignal): Promise<string> {
    const dir = this.dir(meta)
    try {
      signal?.throwIfAborted()
      if (await realpath(dir) !== join(await realpath(this.root), relative(this.root, dir))) throw new Error('可视化快照目录被替换')
      const file = await open(join(dir, 'document.html'), 'r')
      try {
        const before = await file.stat()
        if (!before.isFile()) throw new Error('可视化快照不是普通文件')
        const bytes = await file.readFile()
        signal?.throwIfAborted()
        if (signature(before) !== signature(await file.stat())) throw new Error('可视化快照在读取期间发生变化，请重试')
        if (bytes.byteLength !== meta.bytes || createHash('sha256').update(bytes).digest('hex') !== meta.sha256) throw new Error('可视化快照缺失或已损坏，无法打开；不会用当前源文件冒充当时的页面')
        return bytes.toString('utf8')
      } finally { await file.close() }
    } catch (error) {
      if (missing(error)) throw new Error('可视化快照已丢失，无法打开；不会用当前源文件冒充当时的页面')
      throw error
    }
  }

  /** 全量登记：逐层读三段目录的元数据。目录在而元数据缺失的是孤儿（发布中途崩溃），损坏的保留现场并报告。 */
  async list(): Promise<HtmlRenderListing> {
    const listing: HtmlRenderListing = { entries: [], orphans: [], problems: [] }
    for (const root of await directories(this.sessions)) {
      for (const producer of await directories(join(this.sessions, root))) {
        for (const render of await directories(join(this.sessions, root, producer))) {
          const dir = join(this.sessions, root, producer, render)
          try {
            const meta = htmlRenderMetadataSchema.parse(JSON.parse(await readFile(join(dir, 'metadata.json'), 'utf8')))
            if (meta.renderId !== render || meta.rootSessionId !== root || meta.producerSessionId !== producer) throw new Error('元数据与目录归属不符')
            listing.entries.push({ meta, dir })
          } catch (error) {
            if (missing(error)) listing.orphans.push(dir)
            else listing.problems.push(`${relative(this.root, dir)}：${message(error)}`)
          }
        }
      }
    }
    return listing
  }

  /** 目录对应的根会话（sessions/<根会话>/…）；受管根之外的路径没有归属。 */
  rootOf(dir: string): string | undefined {
    const inside = relative(this.sessions, dir)
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
    return inside.split(sep)[0]
  }

  /** 只删受管 sessions 根内的目录；调用方已确认它没有持久引用。 */
  async remove(dir: string): Promise<void> {
    if (this.rootOf(dir) === undefined) throw new Error('可视化存储路径越界')
    await rm(dir, { recursive: true, force: true })
  }
}
