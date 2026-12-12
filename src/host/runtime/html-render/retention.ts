/**
 * 持久引用源扫描（对话内 HTML 可视化）：引用只认转录里实际存在的 ID。
 *
 * 引用随 `html_render` 的工具结果进入 pi 转录（JSONL）；归档、旧分支、压缩前的条目都还在同一份文件里，
 * 所以回收与删除按文件全文核对，不只看当前模型上下文或活跃分支。子会话的转录同样是引用源。
 * 任一源读不了，引用集合就不完整：调用方据此保留全部，不把未知引用集合当空集。
 */
import { createReadStream, type Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

const RENDER_ID = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi
const UUID_WIDTH = 36
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** 转录文件所在的三组目录（与 SessionArtifactRetention 同一组源；<hostRoot>/sessions 是旧版会话目录）。 */
export function transcriptSourceRoots(hostRoot: string): string[] {
  return [join(hostRoot, 'sessions'), join(hostRoot, 'pi', 'sessions'), join(hostRoot, 'pi', 'subagents')]
}

async function entries(path: string): Promise<Dirent[]> {
  try { return await readdir(path, { withFileTypes: true }) }
  catch (error) { if (missing(error)) return []; throw error }
}

async function* sourceFiles(path: string): AsyncGenerator<string> {
  for (const item of await entries(path)) {
    const file = join(path, item.name)
    if (item.isSymbolicLink()) throw new Error('持久引用源包含链接，无法确认完整引用集合')
    if (item.isDirectory()) yield* sourceFiles(file)
    else if (item.isFile() && /\.(?:jsonl?|corrupt)(?:[.-].*)?$/i.test(item.name)) yield file
  }
}

/** 流式读一份文件，把「上一块的尾部 + 本块」交给访问者：跨块的长串不会漏掉。 */
async function scan(path: string, visit: (text: string) => void, overlap: number, aborted: () => boolean): Promise<void> {
  let tail = ''
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    if (aborted()) return
    const text = tail + String(chunk)
    visit(text)
    tail = overlap > 0 ? text.slice(-overlap) : ''
  }
}

export interface RenderReferences {
  /** 被至少一份可读转录提到的 ID（小写） */
  ids: Set<string>
  /** false = 有源读不了，ids 不完整 */
  complete: boolean
  problems: string[]
}

/** 全部转录里出现的候选 ID。候选集合先拍快照：扫描之后新发布的引用不会让本次结论变宽。 */
export async function referencedRenderIds(roots: readonly string[], candidates: Iterable<string>, aborted: () => boolean = () => false): Promise<RenderReferences> {
  const wanted = new Set([...candidates].map((id) => id.toLowerCase()))
  const result: RenderReferences = { ids: new Set(), complete: true, problems: [] }
  if (wanted.size === 0) return result
  for (const root of roots) {
    const files = sourceFiles(root)
    const next = (): Promise<IteratorResult<string>> => files.next()
    try {
      for (let item = await next(); item.done !== true; item = await next()) {
        if (aborted()) return result
        try {
          await scan(item.value, (text) => {
            for (const match of text.matchAll(RENDER_ID)) if (wanted.has(match[0])) result.ids.add(match[0])
          }, UUID_WIDTH - 1, aborted)
        } catch (error) {
          result.complete = false
          result.problems.push(`${item.value}：${message(error)}`)
        }
      }
    } catch (error) {
      result.complete = false
      result.problems.push(`${root}：${message(error)}`)
    }
  }
  return result
}

/** 某一份转录是否实际含有这个 ID（分叉继承的页面据此只读查看）；读不了按没有算。 */
export async function transcriptMentions(file: string, renderId: string): Promise<boolean> {
  const needle = renderId.toLowerCase()
  let found = false
  try {
    await scan(file, (text) => { if (text.toLowerCase().includes(needle)) found = true }, needle.length - 1, () => found)
  } catch { return false }
  return found
}
