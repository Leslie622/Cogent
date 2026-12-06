/** 只回收完整持久转录/会话均未引用的UUID文本副本；归档、旧分支和损坏现场同样保留引用。 */
import { createReadStream } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { readdir, unlink, rmdir } from 'node:fs/promises'
import { join } from 'node:path'

const NAME = /^[a-f0-9-]{36}\.txt$/i
const REFERENCES = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.txt/gi
export type ArtifactKind = 'tool-output' | 'mcp-input' | 'attachment-analysis'
const ROOTS: Record<ArtifactKind, string[]> = { 'tool-output': ['tool-outputs', 'v1'], 'mcp-input': ['pi', 'mcp-input'], 'attachment-analysis': ['attachments', 'v1', 'analysis'] }

export function artifactDirectory(root: string, kind: ArtifactKind, sessionId?: string): string {
  if (sessionId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error('副本会话身份非法')
  const directory = join(root, ...ROOTS[kind], ...(sessionId === undefined ? [] : [`owner-${sessionId}`]))
  mkdirSync(directory, { recursive: true })
  return directory
}

async function entries(path: string) {
  try { return await readdir(path, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
async function* sourceFiles(path: string): AsyncGenerator<string> {
  for (const item of await entries(path)) {
    const file = join(path, item.name)
    if (item.isSymbolicLink()) throw new Error('持久引用源包含链接，无法确认完整引用集合')
    if (item.isDirectory()) yield* sourceFiles(file)
    else if (item.isFile() && /\.(?:jsonl?|corrupt)(?:[.-].*)?$/i.test(item.name)) yield file
  }
}

export class SessionArtifactRetention {
  private epoch = 0
  private collecting?: Promise<number>
  private removing?: Promise<unknown>
  constructor(private readonly root: string, private readonly active: () => boolean) {}
  /** 新预约/删除使进行中的扫描永久过期，即使新回合在扫描期间已经结束也不能删除。 */
  invalidate(): void { this.epoch++ }
  collect(): Promise<number> {
    if (this.collecting !== undefined) return this.collecting
    const task = this.sweep().catch(error => { process.stderr.write(`[host] 副本引用回收已保留现场：${error instanceof Error ? error.message : String(error)}\n`); return 0 })
    this.collecting = task
    void task.finally(() => { if (this.collecting === task) this.collecting = undefined })
    return task
  }
  async drain(): Promise<void> { await this.collecting }
  /** 新回合使扫描失效后只需等已经发出的删除；失效的只读扫描不再阻塞输入。退出仍drain全部。 */
  async beforeWrite(): Promise<void> { this.invalidate(); await this.removing }
  private async remove(operation: () => Promise<unknown>): Promise<void> {
    const task = operation(); this.removing = task
    try { await task } finally { if (this.removing === task) this.removing = undefined }
  }
  private async sweep(): Promise<number> {
    const epoch = this.epoch
    const current = () => !this.active() && this.epoch === epoch
    if (!current()) return 0
    // 候选先拍快照：扫描之后创建的新文件不进入本次集合。
    const files: Array<{ path: string; name: string }> = [], directories: string[] = []
    for (const parts of Object.values(ROOTS)) {
      const directory = join(this.root, ...parts)
      for (const item of await entries(directory)) {
        if (item.isFile() && NAME.test(item.name)) files.push({ path: join(directory, item.name), name: item.name.toLowerCase() })
        else if (item.isDirectory() && /^owner-[A-Za-z0-9_-]{1,128}$/.test(item.name)) {
          const owner = join(directory, item.name); directories.push(owner)
          for (const file of await entries(owner)) if (file.isFile() && NAME.test(file.name)) files.push({ path: join(owner, file.name), name: file.name.toLowerCase() })
        }
      }
    }
    if (files.length === 0 || !current()) return 0
    const retained = new Set<string>()
    // 子会话转录（pi/subagents/<父会话 id>/）同样是引用源：它引用的副本随父会话在则留、父会话删除时
    // 随子目录一并清（子会话目录由子会话座级联删除）
    for (const path of [join(this.root, 'sessions'), join(this.root, 'pi', 'sessions'), join(this.root, 'pi', 'subagents')]) for await (const file of sourceFiles(path)) {
      let tail = ''
      for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
        if (!current()) return 0
        const text = tail + String(chunk)
        for (const match of text.matchAll(REFERENCES)) retained.add(match[0].toLowerCase())
        tail = text.slice(-48)
      }
    }
    let removed = 0
    for (const file of files) {
      if (!current()) return removed
      if (!retained.has(file.name)) { await this.remove(() => unlink(file.path)); removed++ }
    }
    for (const directory of directories) {
      if (!current()) break
      try { await this.remove(() => rmdir(directory)) } catch (error) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
    }
    return removed
  }
}
