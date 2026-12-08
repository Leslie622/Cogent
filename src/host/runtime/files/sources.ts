/** Host 从真实消息/工具元数据提取文件来源；renderer 提交的路径或词表不能为自身授权。 */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { homedir } from 'node:os'
import type { FileContext, FileReference } from '../../../shared/files'
import { explicitFileTargets } from '../../../shared/markdown-file-targets'
import { resolveFileTarget } from './paths'

export interface FileSource {
  context: Pick<FileContext, 'cwd' | 'roots' | 'platform'>
  saved: boolean
  references?: FileReference[]
  roots?: FileSourceRoot[]
  explicitTargets?: string[]
  reference?: (path: string) => Promise<boolean>
}
/** 路径来自 Host 登记，检查函数在真正命中该根时才复核持久身份。 */
export interface FileSourceRoot {
  path: string
  kind: 'directory' | 'file'
  target: () => string | Promise<string>
  /** 仅 Host 持久目录身份签入；受管工作目录可位于应用数据根内，不从 wire 读取此标记。 */
  managed?: true
}
const targetsCache = new Map<string, string[]>()
export function messageFileTargets(text: string, context: Pick<FileContext, 'cwd' | 'platform'>): string[] {
  let raw = targetsCache.get(text)
  if (raw === undefined) {
    raw = explicitFileTargets(fromMarkdown(text), text)
    // 仅保留有限的解析结果；不让长期对话消息形成第二份无限文本缓存。
    if (text.length <= 100_000) {
      if (targetsCache.size >= 64) targetsCache.delete(targetsCache.keys().next().value!)
      targetsCache.set(text, raw)
    }
  }
  return raw.flatMap(target => {
    try { return [resolveFileTarget(target, context, homedir()).path] }
    catch { return [] } // 非本机目标不转授权；点击时由目标解析边界报告具体原因。
  })
}
