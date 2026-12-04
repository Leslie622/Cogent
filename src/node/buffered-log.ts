/** 高频子进程日志合并100ms后异步顺序落盘；内存只保256K字符尾部，退出显式排空。 */
import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
export class BufferedLog {
  private buffer = ''
  private timer?: ReturnType<typeof setTimeout>
  private tail = Promise.resolve()
  private writing = false
  constructor(private path: string, private failed: (error: unknown) => void) {}
  append(line: string): void {
    this.buffer = (this.buffer + line).slice(-256 * 1024)
    this.schedule()
  }
  private schedule(): void { this.timer ??= setTimeout(() => { this.timer = undefined; void this.flush() }, 100); this.timer.unref() }
  private flush(): Promise<void> {
    if (this.writing) return this.tail
    const text = this.buffer; this.buffer = ''
    if (text === '') return this.tail
    this.writing = true
    this.tail = this.tail.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      let size = 0
      try { size = (await stat(this.path)).size } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (size + Buffer.byteLength(text) > 5 * 1024 * 1024) { await rm(this.path + '.1', { force: true }); await rename(this.path, this.path + '.1') }
      await appendFile(this.path, text, { mode: 0o600 })
    }).catch(error => this.failed(error)).finally(() => { this.writing = false; if (this.buffer !== '') this.schedule() })
    return this.tail
  }
  async drain(): Promise<void> { do { clearTimeout(this.timer); this.timer = undefined; await this.flush() } while (this.buffer !== ''); clearTimeout(this.timer); this.timer = undefined }
}
