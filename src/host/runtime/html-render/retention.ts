/**
 * 持久引用源扫描（对话内 HTML 可视化）：引用只认转录里实际存在的 ID。
 *
 * 引用随 `html_render` 的工具结果进入 pi 转录（JSONL）；归档、旧分支、压缩前的条目都还在同一份文件里，
 * 所以回收与删除按文件全文核对，不只看当前模型上下文或活跃分支。子会话的转录同样是引用源。
 * 任一源读不了，引用集合就不完整：调用方据此保留全部，不把未知引用集合当空集。
 */
import { createReadStream } from 'node:fs'
import { transcriptSourceFiles } from '../../kernel/transcript-sources'

const RENDER_ID = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi
const UUID_WIDTH = 36
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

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
    try {
      for await (const file of transcriptSourceFiles(root)) {
        if (aborted()) return result
        try {
          // 保留上一块的尾部，避免漏掉跨块的 UUID。
          let tail = ''
          for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
            if (aborted()) return result
            const text = tail + String(chunk)
            for (const match of text.matchAll(RENDER_ID)) {
              const id = match[0].toLowerCase()
              if (wanted.has(id)) result.ids.add(id)
            }
            tail = text.slice(-(UUID_WIDTH - 1))
          }
        } catch (error) {
          result.complete = false
          result.problems.push(`${file}：${message(error)}`)
        }
      }
    } catch (error) {
      result.complete = false
      result.problems.push(`${root}：${message(error)}`)
    }
  }
  return result
}
