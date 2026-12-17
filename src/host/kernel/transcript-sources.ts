/** 受管转录的持久引用源：保存旧分支、诊断备份与独立的子会话目录。 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

export function transcriptSourceRoots(hostRoot: string): string[] {
  return [join(hostRoot, 'sessions'), join(hostRoot, 'pi', 'sessions'), join(hostRoot, 'pi', 'subagents')]
}

export async function* transcriptSourceFiles(path: string): AsyncGenerator<string> {
  const entries = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const item of entries) {
    const file = join(path, item.name)
    if (item.isSymbolicLink()) throw new Error('持久引用源包含链接，无法确认完整引用集合')
    if (item.isDirectory()) yield* transcriptSourceFiles(file)
    else if (item.isFile() && /\.(?:jsonl?|corrupt)(?:[.-].*)?$/i.test(item.name)) yield file
  }
}
