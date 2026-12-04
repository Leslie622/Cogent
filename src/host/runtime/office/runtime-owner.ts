/** Host 办公作业单一 owner：有界队列、独立 worker、取消后等待整棵进程树退出再释放槽位。 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { OFFICE_LIMITS, snapshotInput, type OfficeInput } from './input'
import type { OfficeEngine, OfficeJobResult } from './engine'
import { fileDigest } from '../../../node/file-digest'
import { subprocessEnvironment } from '../../../node/subprocess-environment'

type Capabilities = ReturnType<OfficeEngine['capabilities']>
export interface OfficeRuntimeOwnerOptions { hostRoot: string; workerPath: string; nodeBin?: string; concurrency?: number; defaultTimeoutMs?: number; kitRoot?: string }
export class OfficeRuntimeError extends Error { constructor(readonly code: string, message: string) { super(message) } }
interface Waiter { priority: 'foreground' | 'background'; start: () => void; reject: (error: Error) => void }

export class OfficeRuntimeOwner {
  private running = 0
  private readonly queue: Waiter[] = []
  private readonly lifetime = new AbortController()
  private readonly jobs = new Set<Promise<unknown>>()
  private readonly activeOutputs = new Set<string>()
  private readonly outputRoot: string
  private capabilitiesCache?: Capabilities
  private prepared?: Promise<void>
  private readonly cache = new Map<string, OfficeJobResult>()
  private readonly outputs = new Map<string, { sha256: string; sessions: Set<string> }>()
  private integrityError?: string
  private integrityCheck?: Promise<void>
  constructor(private readonly options: OfficeRuntimeOwnerOptions) { this.outputRoot = join(options.hostRoot, 'tmp', 'office') }

  /** 全量校验在后台进行时先登记 Promise；办公作业会等待它，避免在未核验工具链上执行。 */
  trackIntegrityCheck(check: Promise<void>): void { this.integrityCheck = check }

  /** 随包工具链全量校验失败后由 Host 调用：办公作业明确拒绝，普通会话继续可用。 */
  markIntegrityDegraded(reason: string): void {
    this.integrityError = reason
    // 校验失败前可能已查询/缓存过健康能力或产物；降级后不能继续返回旧结果。
    this.capabilitiesCache = undefined
    this.cache.clear()
  }

  /** 等待后台完整性校验，但必须让取消/超时/Host 退出信号立即生效，不能把作业卡到 450 MB 校验结束。 */
  private async awaitIntegrity(signal: AbortSignal): Promise<void> {
    const check = this.integrityCheck
    if (check === undefined) return
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        reject(signal.reason instanceof OfficeRuntimeError ? signal.reason : new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      check.then(() => { signal.removeEventListener('abort', onAbort); resolve() }, error => { signal.removeEventListener('abort', onAbort); reject(error instanceof Error ? error : new Error(String(error))) })
    })
  }

  private async prepareInputs(): Promise<void> {
    const directory = join(this.options.hostRoot, 'tmp', 'office-inputs')
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    for (const entry of entries) if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)) await rm(join(directory, entry.name), { recursive: true, force: true })
  }

  private acquire(priority: Waiter['priority'], signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const release = (): void => { this.running--; this.queue.shift()?.start() }
      const start = (): void => { signal.removeEventListener('abort', abort); this.running++; resolve(release) }
      const waiter: Waiter = { priority, start, reject }
      const abort = (): void => { const index = this.queue.indexOf(waiter); if (index >= 0) this.queue.splice(index, 1); reject(signal.reason instanceof OfficeRuntimeError ? signal.reason : new DOMException('Aborted', 'AbortError')) }
      if (this.running < (this.options.concurrency ?? 2)) { start(); return }
      if (this.queue.length >= 8) { reject(new OfficeRuntimeError('OFFICE_BUSY', '办公作业队列已满')); return }
      signal.addEventListener('abort', abort, { once: true })
      const index = priority === 'foreground' ? this.queue.findIndex(item => item.priority === 'background') : -1
      if (index < 0) this.queue.push(waiter); else this.queue.splice(index, 0, waiter)
    })
  }

  newOutputDir(): string { const dir = join(this.outputRoot, randomUUID()); mkdirSync(dir, { recursive: true }); return dir }
  cleanup(maxAgeMs = 3_600_000): string[] {
    if (!existsSync(this.outputRoot)) return []
    const removed: string[] = []
    for (const name of readdirSync(this.outputRoot)) {
      const dir = join(this.outputRoot, name)
      if (this.activeOutputs.has(dir) || !/^[a-f0-9-]{36}$/.test(name)) continue
      try {
        if (Date.now() - statSync(dir).mtimeMs > maxAgeMs) {
          const real = realpathSync.native(dir)
          rmSync(dir, { recursive: true, force: true })
          for (const path of this.outputs.keys()) if (path.startsWith(real + sep)) this.outputs.delete(path)
          removed.push(name)
        }
      } catch { /* 被占用时留待下一轮 */ }
    }
    return removed
  }
  status(): { busy: number; queued: number; nativeKitAvailable: boolean; capabilities?: Capabilities } {
    return { busy: this.running, queued: this.queue.length, nativeKitAvailable: this.capabilitiesCache?.recalculate.includes('xlsx') === true, ...(this.capabilitiesCache !== undefined && { capabilities: this.capabilitiesCache }) }
  }

  /** 私有产物域优先于工作区根授权；工作区可以是主目录/磁盘，不能借此越过会话隔离。 */
  isPrivateOutputPath(path: string): boolean {
    const roots = [resolve(this.outputRoot), ...(existsSync(this.outputRoot) ? [realpathSync.native(this.outputRoot)] : [])]
    const paths = [resolve(path), ...(existsSync(path) ? [realpathSync.native(path)] : [])]
    return roots.some(root => paths.some(candidate => {
      const delta = relative(root, candidate)
      return delta === '' || (delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta))
    }))
  }

  /** 仅接受成功作业逐文件登记的产物；知道 tmp 路径不等于获得跨会话读取权限。 */
  resolveSessionOutput(sessionId: string, path: string): OfficeInput | undefined {
    if (!existsSync(path)) return undefined
    const real = realpathSync.native(path)
    if (this.outputs.get(real)?.sessions.has(sessionId) !== true) return undefined
    return { path: real, outputSessionId: sessionId }
  }

  private async registerOutputs(result: OfficeJobResult, sessionId: string | undefined, signal?: AbortSignal): Promise<void> {
    const root = realpathSync.native(result.outputDir)
    const jobName = relative(realpathSync.native(this.outputRoot), root)
    if (!/^[a-f0-9-]{36}$/.test(jobName)) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公输出目录不属于当前运行时作业')
    const candidates = new Map<string, { sha256: string; sessions: Set<string> }>()
    for (const file of result.files) {
      const real = realpathSync.native(file.path)
      const delta = relative(root, real)
      if (delta === '' || delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公产物不在作业输出目录内')
      const { sha256, bytes } = await fileDigest(real, OFFICE_LIMITS.inputBytes, signal)
      if (bytes !== file.bytes) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公输出大小与回包不符')
      const previous = this.outputs.get(real)
      const record = { sha256, sessions: new Set(previous?.sha256 === sha256 ? previous.sessions : []) }
      if (sessionId !== undefined) record.sessions.add(sessionId)
      candidates.set(real, record)
    }
    // 整份回包校验成功后才授予会话权限，避免后一个坏路径导致部分成功登记。
    for (const [path, record] of candidates) this.outputs.set(path, record)
  }

  private killTree(child: ChildProcess): void {
    if (child.pid === undefined) return
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill())
    else { try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
  }

  private exec<T>(op: string, params: Record<string, unknown>, signal?: AbortSignal, priority: Waiter['priority'] = 'foreground'): Promise<T> {
    const timeout = new AbortController()
    const deadline = setTimeout(() => timeout.abort(new OfficeRuntimeError('OFFICE_TIMEOUT', '办公作业超时，进程树已终止')), this.options.defaultTimeoutMs ?? 180_000)
    const combined = AbortSignal.any([this.lifetime.signal, timeout.signal, ...(signal === undefined ? [] : [signal])])
    const job = (async (): Promise<T> => {
      await this.awaitIntegrity(combined)
      if (this.integrityError !== undefined) throw new OfficeRuntimeError('OFFICE_UNAVAILABLE', `托管办公工具链已降级：${this.integrityError}`)
      await (this.prepared ??= this.prepareInputs())
      const release = await this.acquire(priority, combined)
      let snapshotRoot: string | undefined
      try {
        combined.throwIfAborted()
        let cacheKey: string | undefined
        if (op !== 'capabilities') {
          const input = params.input as OfficeInput
          snapshotRoot = join(this.options.hostRoot, 'tmp', 'office-inputs', randomUUID())
          const source = await snapshotInput(input, snapshotRoot, combined)
          if (input.outputSessionId !== undefined) {
            const record = input.path === undefined ? undefined : this.outputs.get(realpathSync.native(input.path))
            if (record?.sessions.has(input.outputSessionId) !== true || record.sha256 !== source.sha256) {
              throw new OfficeRuntimeError('OFFICE_INVALID_INPUT', '办公产物已变化、已回收或不属于当前会话')
            }
          }
          cacheKey = createHash('sha256').update(source.sha256).update(JSON.stringify([op, params.targetFormat, params.options, basename(source.name)])).digest('hex')
          const cached = this.cache.get(cacheKey)
          let valid = cached !== undefined
          if (cached !== undefined) for (const file of cached.files) {
            try {
              const actual = await fileDigest(file.path, OFFICE_LIMITS.inputBytes, combined)
              if (actual.bytes !== file.bytes || this.outputs.get(realpathSync.native(file.path))?.sha256 !== actual.sha256) valid = false
            } catch { combined.throwIfAborted(); valid = false }
          }
          if (cached !== undefined && valid) {
            const outputDir = params.outputDir as string
            rmSync(outputDir, { recursive: true, force: true })
            utimesSync(cached.outputDir, new Date(), new Date())
            return cached as T
          }
          params = { ...params, input: { path: source.path } }
        }
        const result = await new Promise<T>((resolve, reject) => {
          const id = randomUUID()
          combined.throwIfAborted()
          const child = spawn(this.options.nodeBin ?? process.execPath, ['--max-old-space-size=512', this.options.workerPath], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: { ...subprocessEnvironment(process.env), ...(this.options.kitRoot !== undefined && { COGENT_LIBREOFFICE_KIT_ROOT: this.options.kitRoot }) } })
          let output = '', stderr = '', result: T | undefined, received = false, failure: Error | undefined
          const fail = (error: Error): void => { failure ??= error; this.killTree(child) }
          const onAbort = (): void => fail(combined.reason instanceof OfficeRuntimeError ? combined.reason : new DOMException('Aborted', 'AbortError'))
          combined.addEventListener('abort', onAbort, { once: true })
          if (combined.aborted) onAbort()
          child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000) })
          child.stdin.on('error', error => fail(error))
          child.stdout.on('data', (chunk: Buffer) => {
            output += chunk.toString('utf8')
            if (output.length > 2_000_000) { fail(new OfficeRuntimeError('OFFICE_LIMIT', '办公 worker 回包超限')); return }
            const index = output.indexOf('\n')
            if (index < 0) return
            try {
              const frame = JSON.parse(output.slice(0, index)) as { id?: string; ok?: boolean; result?: T; error?: { code: string; message: string } }
              output = output.slice(index + 1)
              if (frame.id !== id || received) return
              received = true
              if (frame.ok === true) result = frame.result
              else failure = new OfficeRuntimeError(frame.error?.code ?? 'OFFICE_FAILED', frame.error?.message ?? '办公作业失败')
              child.stdin.end()
            } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
          })
          child.once('error', error => { failure = error })
          child.once('close', code => {
            combined.removeEventListener('abort', onAbort)
            if (failure !== undefined) reject(failure)
            else if (!received || code !== 0) reject(new OfficeRuntimeError('OFFICE_WORKER_EXIT', `办公 worker 异常退出 (${code})：${stderr}`))
            else resolve(result as T)
          })
          child.stdin.write(`${JSON.stringify({ id, op, params })}\n`)
        })
        if (cacheKey !== undefined) {
          this.cache.delete(cacheKey); this.cache.set(cacheKey, result as OfficeJobResult)
          if (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value!)
        }
        return result
      } finally { try { if (snapshotRoot !== undefined) await rm(snapshotRoot, { recursive: true, force: true }) } finally { release() } }
    })()
    this.jobs.add(job)
    void job.finally(() => { clearTimeout(deadline); this.jobs.delete(job) }).catch(() => {})
    return job
  }

  async capabilities(signal?: AbortSignal): Promise<Capabilities> { return this.capabilitiesCache ??= await this.exec<Capabilities>('capabilities', {}, signal) }
  private async documentJob(op: string, input: OfficeInput, params: Record<string, unknown>, signal?: AbortSignal, priority?: Waiter['priority'], sessionId?: string): Promise<OfficeJobResult> {
    const deadline = AbortSignal.timeout(this.options.defaultTimeoutMs ?? 180_000)
    const combined = AbortSignal.any([this.lifetime.signal, deadline, ...(signal === undefined ? [] : [signal])])
    combined.throwIfAborted()
    const outputDir = this.newOutputDir(); this.activeOutputs.add(outputDir)
    const job = (async () => {
      try {
        const result = await this.exec<OfficeJobResult>(op, { input, outputDir, ...params }, combined, priority)
        await this.registerOutputs(result, sessionId, combined)
        combined.throwIfAborted()
        return result
      }
      catch (error) {
        await rm(outputDir, { recursive: true, force: true })
        if (deadline.aborted) throw new OfficeRuntimeError('OFFICE_TIMEOUT', '办公作业超时，进程树已终止')
        throw error
      }
      finally { this.activeOutputs.delete(outputDir); this.cleanup() }
    })()
    this.jobs.add(job)
    try { return await job } finally { this.jobs.delete(job) }
  }
  convert(input: OfficeInput, targetFormat: string, signal?: AbortSignal, priority?: Waiter['priority'], sessionId?: string): Promise<OfficeJobResult> { return this.documentJob('convert', input, { targetFormat }, signal, priority, sessionId) }
  render(input: OfficeInput, options: { pages?: number[]; scale?: number }, signal?: AbortSignal, sessionId?: string): Promise<OfficeJobResult> {
    if ((options.pages?.length ?? 0) > OFFICE_LIMITS.renderPages || options.pages?.some(page => !Number.isSafeInteger(page) || page < 1)) return Promise.reject(new Error('渲染页码非法或超过页数上限'))
    return this.documentJob('render', input, { options }, signal, undefined, sessionId)
  }
  recalculate(input: OfficeInput, signal?: AbortSignal, sessionId?: string): Promise<OfficeJobResult> { return this.documentJob('recalculate', input, {}, signal, undefined, sessionId) }
  async dispose(): Promise<void> { this.lifetime.abort(); await Promise.allSettled([...this.jobs]); this.cache.clear(); this.outputs.clear(); if (existsSync(this.outputRoot)) rmSync(this.outputRoot, { recursive: true, force: true }) }
}
