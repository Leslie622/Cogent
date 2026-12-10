/** Host 办公作业单一 owner：有界常驻 worker 守护池、同会话缓存、队列与取消强杀整棵进程树。 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { OFFICE_LIMITS, readInput, snapshotInput, type OfficeInput } from './input'
import type { OfficeEngine, OfficeJobResult } from './engine'
import type { CandidateInspection } from './candidate-checks'
import { fileDigest } from '../../../node/file-digest'
import { subprocessEnvironment } from '../../../node/subprocess-environment'
import { officeCacheIdentity, resolveOfficeCacheMeta } from './cache/identity'

type Capabilities = ReturnType<OfficeEngine['capabilities']>
export interface OfficeRuntimeOwnerOptions { hostRoot: string; workerPath: string; nodeBin?: string; concurrency?: number; defaultTimeoutMs?: number; idleTtlMs?: number }
export class OfficeRuntimeError extends Error { constructor(readonly code: string, message: string) { super(message) } }
interface Waiter { priority: 'foreground' | 'background'; start: () => void; reject: (error: Error) => void }
export interface OfficeOutputPin { readonly path: string; readonly sha256: string; readonly bytes: number; release(): void }
interface OutputRecord { sha256: string; bytes: number; outputDir: string; sessions: Set<string>; lineage: string }

interface ActiveFrame {
  id: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}
interface WorkerSlot {
  id: string
  child: ChildProcess
  envKey: string
  workerStamp: string
  busy: boolean
  closing: boolean
  stderr: string
  stdoutBuffer: string
  active?: ActiveFrame
  idleTimer?: ReturnType<typeof setTimeout>
  closePromise: Promise<void>
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof DOMException && reason.name === 'AbortError' && reason.message === 'This operation was aborted') {
    return new DOMException('Aborted', 'AbortError')
  }
  return reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError')
}

export class OfficeRuntimeOwner {
  private running = 0
  private readonly queue: Waiter[] = []
  private readonly lifetime = new AbortController()
  private readonly jobs = new Set<Promise<unknown>>()
  private readonly slots: WorkerSlot[] = []
  private readonly activeOutputs = new Set<string>()
  private readonly outputReferences = new Map<string, number>()
  private readonly outputRoot: string
  private capabilitiesCache?: Capabilities
  private prepared?: Promise<void>
  private readonly cache = new Map<string, OfficeJobResult>()
  private readonly outputs = new Map<string, OutputRecord>()
  private integrityError?: string
  private integrityCheck?: Promise<void>
  constructor(private readonly options: OfficeRuntimeOwnerOptions) { this.outputRoot = join(options.hostRoot, 'tmp', 'office') }

  /** 全量校验在后台进行时先登记 Promise；办公作业会等待它，避免在未核验工具链上执行。 */
  trackIntegrityCheck(check: Promise<void>): void { this.integrityCheck = check }

  /** 随包工具链全量校验失败后由 Host 调用：办公作业明确拒绝，普通会话继续可用。 */
  markIntegrityDegraded(reason: string): void {
    this.integrityError = reason
    this.capabilitiesCache = undefined
    this.cache.clear()
    void this.retireAllSlots()
  }

  /** 等待后台完整性校验，但必须让取消/超时/Host 退出信号立即生效，不能把作业卡到全量校验结束。 */
  private async awaitIntegrity(signal: AbortSignal): Promise<void> {
    const check = this.integrityCheck
    if (check === undefined) return
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        reject(abortError(signal))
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
      const abort = (): void => { const index = this.queue.indexOf(waiter); if (index >= 0) this.queue.splice(index, 1); reject(abortError(signal)) }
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
      if (this.activeOutputs.has(dir) || this.outputReferences.has(resolve(dir)) || !/^[a-f0-9-]{36}$/.test(name)) continue
      try {
        if (Date.now() - statSync(dir).mtimeMs > maxAgeMs) {
          const real = realpathSync.native(dir)
          rmSync(dir, { recursive: true, force: true })
          for (const path of this.outputs.keys()) if (path.startsWith(real + sep)) this.outputs.delete(path)
          for (const [key, result] of this.cache) if (result.outputDir === dir) this.cache.delete(key)
          removed.push(name)
        }
      } catch { /* 被占用时留待下一轮 */ }
    }
    return removed
  }
  status(): { busy: number; queued: number; poolSize: number; nativeKitAvailable: boolean; capabilities?: Capabilities } {
    return { busy: this.running, queued: this.queue.length, poolSize: this.slots.length, nativeKitAvailable: this.capabilitiesCache?.recalculate.includes('xlsx') === true, ...(this.capabilitiesCache !== undefined && { capabilities: this.capabilitiesCache }) }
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

  /** 只有已登记且当前会话获权的成功产物能声明生成链；普通工作区路径不能自报链身份。 */
  previewLineage(sessionId: string, path: string): string | undefined {
    const input = this.resolveSessionOutput(sessionId, path)
    return input?.path === undefined ? undefined : this.outputs.get(input.path)?.lineage
  }

  private retainOutput(outputDir: string): () => void {
    this.outputReferences.set(outputDir, (this.outputReferences.get(outputDir) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const references = this.outputReferences.get(outputDir)
      if (references === 1) this.outputReferences.delete(outputDir)
      else if (references !== undefined) this.outputReferences.set(outputDir, references - 1)
    }
  }

  /** 审阅仅持有已授权产物引用，不占 worker/队列；取消和显式释放均幂等撤销持有。 */
  pinOutput(sessionId: string, path: string, signal?: AbortSignal): Promise<OfficeOutputPin> {
    const combined = AbortSignal.any([this.lifetime.signal, ...(signal === undefined ? [] : [signal])])
    const job = (async (): Promise<OfficeOutputPin> => {
      combined.throwIfAborted()
      const input = this.resolveSessionOutput(sessionId, path)
      const record = input?.path === undefined ? undefined : this.outputs.get(input.path)
      if (record === undefined || input?.path === undefined) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公产物已回收或不属于当前会话')
      const releaseReference = this.retainOutput(record.outputDir)
      const release = (): void => { combined.removeEventListener('abort', release); releaseReference() }
      combined.addEventListener('abort', release, { once: true })
      try {
        const actual = await fileDigest(input.path, OFFICE_LIMITS.inputBytes, combined)
        combined.throwIfAborted()
        if (this.outputs.get(input.path) !== record || record.sha256 !== actual.sha256 || record.bytes !== actual.bytes) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公产物内容已变化，不能作为候选证据持有')
        return { path: input.path, sha256: actual.sha256, bytes: actual.bytes, release }
      } catch (error) { release(); throw error }
    })()
    this.jobs.add(job)
    void job.finally(() => this.jobs.delete(job)).catch(() => {})
    return job
  }

  private async registerOutputs(result: OfficeJobResult, sessionId: string | undefined, signal?: AbortSignal, lineage: string = randomUUID()): Promise<void> {
    const root = realpathSync.native(result.outputDir)
    const jobName = relative(realpathSync.native(this.outputRoot), root)
    if (!/^[a-f0-9-]{36}$/.test(jobName)) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公输出目录不属于当前运行时作业')
    const candidates = new Map<string, OutputRecord>()
    for (const file of result.files) {
      const real = realpathSync.native(file.path)
      const delta = relative(root, real)
      if (delta === '' || delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公产物不在作业输出目录内')
      const { sha256, bytes } = await fileDigest(real, OFFICE_LIMITS.inputBytes, signal)
      if (bytes !== file.bytes) throw new OfficeRuntimeError('OFFICE_INVALID_OUTPUT', '办公输出大小与回包不符')
      const previous = this.outputs.get(real)
      const record = { sha256, bytes, outputDir: resolve(result.outputDir), sessions: new Set(previous?.sha256 === sha256 ? previous.sessions : []), lineage: previous?.sha256 === sha256 ? previous.lineage : lineage }
      if (sessionId !== undefined) record.sessions.add(sessionId)
      candidates.set(real, record)
    }
    for (const [path, record] of candidates) this.outputs.set(path, record)
  }

  private killTree(child: ChildProcess): void {
    if (child.pid === undefined) return
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => { try { child.kill() } catch { /* ignore */ } })
    else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* ignore */ } } }
  }

  private workerStatStamp(): string {
    try {
      const s = statSync(this.options.workerPath, { bigint: true })
      return `${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch {
      return 'missing'
    }
  }

  private envIdentityKey(environment: Record<string, string>): string {
    return createHash('sha256').update(JSON.stringify(Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')
  }

  private removeSlot(slot: WorkerSlot): void {
    if (slot.idleTimer !== undefined) { clearTimeout(slot.idleTimer); slot.idleTimer = undefined }
    const idx = this.slots.indexOf(slot)
    if (idx >= 0) this.slots.splice(idx, 1)
  }

  private async killSlotAndWait(slot: WorkerSlot, reason?: Error): Promise<void> {
    slot.closing = true
    this.removeSlot(slot)
    if (slot.active !== undefined && reason !== undefined) {
      const pending = slot.active
      slot.active = undefined
      pending.reject(reason)
    }
    if (slot.child.exitCode === null) {
      this.killTree(slot.child)
    }
    await slot.closePromise
  }

  private retireGracefully(slot: WorkerSlot): Promise<void> {
    if (slot.closing || slot.busy) return Promise.resolve()
    slot.closing = true
    this.removeSlot(slot)
    if (slot.child.exitCode === null) {
      try { slot.child.stdin?.end() } catch { /* ignore */ }
      const force = setTimeout(() => { if (slot.child.exitCode === null) this.killTree(slot.child) }, 2500)
      force.unref()
      return slot.closePromise.finally(() => clearTimeout(force))
    }
    return slot.closePromise
  }

  private async retireAllSlots(): Promise<void> {
    const current = [...this.slots]
    await Promise.allSettled(current.map(slot => this.killSlotAndWait(slot, new OfficeRuntimeError('OFFICE_ABORTED', '办公运行时已关闭'))))
  }

  private acquireSlot(environment: Record<string, string>): WorkerSlot {
    const envKey = this.envIdentityKey(environment)
    const workerStamp = this.workerStatStamp()
    // 淘汰环境或 worker 代码已变更的空闲槽位，确保后续作业不误复用旧代码或旧配置。
    for (const idle of [...this.slots]) {
      if (!idle.busy && !idle.closing && (idle.child.exitCode !== null || idle.envKey !== envKey || idle.workerStamp !== workerStamp)) {
        void this.retireGracefully(idle)
      }
    }
    const existing = this.slots.find(slot => !slot.busy && !slot.closing && slot.child.exitCode === null && slot.envKey === envKey && slot.workerStamp === workerStamp)
    if (existing !== undefined) {
      if (existing.idleTimer !== undefined) { clearTimeout(existing.idleTimer); existing.idleTimer = undefined }
      existing.busy = true
      return existing
    }
    const child = spawn(this.options.nodeBin ?? process.execPath, ['--max-old-space-size=512', this.options.workerPath], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: environment
    })
    let markClosed!: () => void
    const closePromise = new Promise<void>(resolve => { markClosed = resolve })
    const slot: WorkerSlot = { id: randomUUID(), child, envKey, workerStamp, busy: true, closing: false, stderr: '', stdoutBuffer: '', closePromise }
    this.slots.push(slot)

    child.stderr.on('data', (chunk: Buffer) => { slot.stderr = (slot.stderr + chunk.toString()).slice(-4000) })
    child.stdin.on('error', error => {
      if (slot.active !== undefined) void this.killSlotAndWait(slot, error instanceof Error ? error : new Error(String(error)))
      else void this.killSlotAndWait(slot)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      slot.stdoutBuffer += chunk.toString('utf8')
      if (slot.stdoutBuffer.length > 2_000_000) {
        void this.killSlotAndWait(slot, new OfficeRuntimeError('OFFICE_LIMIT', '办公 worker 回包超限'))
        return
      }
      for (;;) {
        const index = slot.stdoutBuffer.indexOf('\n')
        if (index < 0) break
        const line = slot.stdoutBuffer.slice(0, index)
        slot.stdoutBuffer = slot.stdoutBuffer.slice(index + 1)
        if (!line.trim()) continue
        let frame: { id?: string; ok?: boolean; result?: unknown; error?: { code: string; message: string } }
        try { frame = JSON.parse(line) as typeof frame }
        catch (error) {
          void this.killSlotAndWait(slot, error instanceof Error ? error : new Error(String(error)))
          return
        }
        const active = slot.active
        if (active === undefined || frame.id !== active.id) continue
        slot.active = undefined
        if (frame.ok === true) active.resolve(frame.result)
        else active.reject(new OfficeRuntimeError(frame.error?.code ?? 'OFFICE_FAILED', frame.error?.message ?? '办公作业失败'))
      }
    })
    child.once('error', error => {
      void this.killSlotAndWait(slot, error instanceof Error ? error : new Error(String(error)))
    })
    child.once('close', code => {
      this.removeSlot(slot)
      if (slot.active !== undefined) {
        const pending = slot.active
        slot.active = undefined
        pending.reject(new OfficeRuntimeError('OFFICE_WORKER_EXIT', `办公 worker 异常退出 (${code})：${slot.stderr}`))
      }
      markClosed()
    })
    return slot
  }

  private runOnSlot<T>(environment: Record<string, string>, op: string, params: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    const slot = this.acquireSlot(environment)
    const id = randomUUID()
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = (): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        const error = abortError(signal)
        void this.killSlotAndWait(slot, error).finally(() => reject(error))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) { onAbort(); return }
      slot.active = {
        id,
        resolve: value => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          slot.busy = false
          if (!slot.closing && slot.child.exitCode === null) {
            slot.idleTimer = setTimeout(() => { void this.retireGracefully(slot) }, this.options.idleTtlMs ?? 180_000)
            slot.idleTimer.unref()
          }
          resolve(value as T)
        },
        reject: error => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          slot.busy = false
          if (!slot.closing && slot.child.exitCode === null) {
            slot.idleTimer = setTimeout(() => { void this.retireGracefully(slot) }, this.options.idleTtlMs ?? 180_000)
            slot.idleTimer.unref()
          }
          reject(error)
        }
      }
      try {
        slot.child.stdin?.write(`${JSON.stringify({ id, op, params })}\n`)
      } catch (err) {
        settled = true
        signal.removeEventListener('abort', onAbort)
        void this.killSlotAndWait(slot).finally(() => reject(err instanceof Error ? err : new Error(String(err))))
      }
    })
  }

  private exec<T>(op: string, params: Record<string, unknown>, signal?: AbortSignal, priority: Waiter['priority'] = 'foreground', sessionId?: string): Promise<T> {
    const timeout = new AbortController()
    const deadline = setTimeout(() => timeout.abort(new OfficeRuntimeError('OFFICE_TIMEOUT', '办公作业超时，进程树已终止')), this.options.defaultTimeoutMs ?? 180_000)
    const combined = AbortSignal.any([this.lifetime.signal, timeout.signal, ...(signal === undefined ? [] : [signal])])
    const job = (async (): Promise<T> => {
      await this.awaitIntegrity(combined)
      if (this.integrityError !== undefined) throw new OfficeRuntimeError('OFFICE_UNAVAILABLE', `托管办公工具链已降级：${this.integrityError}`)
      await (this.prepared ??= this.prepareInputs())
      const release = await this.acquire(priority, combined)
      let snapshotRoot: string | undefined
      let releaseCachedOutput: (() => void) | undefined
      try {
        combined.throwIfAborted()
        const environment = subprocessEnvironment(process.env)
        let cacheKey: string | undefined
        let cacheIdentity: Awaited<ReturnType<typeof officeCacheIdentity>>
        let inputLineage: string | undefined
        const skipCacheForRawColdXlsx = op === 'inspect' && params.skipColdCalc === true && process.env.COGENT_OFFICE_COLD_CALC === '1'
        if (op !== 'capabilities') {
          const input = params.input as OfficeInput
          snapshotRoot = join(this.options.hostRoot, 'tmp', 'office-inputs', randomUUID())
          const source = await snapshotInput(input, snapshotRoot, combined)
          if (input.outputSessionId !== undefined) {
            const record = input.path === undefined ? undefined : this.outputs.get(realpathSync.native(input.path))
            if (record?.sessions.has(input.outputSessionId) !== true || record.sha256 !== source.sha256) {
              throw new OfficeRuntimeError('OFFICE_INVALID_INPUT', '办公产物已变化、已回收或不属于当前会话')
            }
            if (input.outputSessionId === sessionId) inputLineage = record.lineage
          }
          cacheIdentity = await officeCacheIdentity(this.options, environment, combined)
          if (cacheIdentity !== undefined) cacheKey = createHash('sha256').update(source.sha256).update(JSON.stringify([cacheIdentity.key, op, params.targetFormat, params.options, basename(source.name), sessionId])).digest('hex')
          const cached = cacheKey === undefined || skipCacheForRawColdXlsx ? undefined : this.cache.get(cacheKey)
          if (cached !== undefined) releaseCachedOutput = this.retainOutput(resolve(cached.outputDir))
          let valid = cached !== undefined
          if (cached !== undefined) for (const file of cached.files) {
            try {
              const actual = await fileDigest(file.path, OFFICE_LIMITS.inputBytes, combined)
              const record = this.outputs.get(realpathSync.native(file.path))
              if (actual.bytes !== file.bytes || record?.sha256 !== actual.sha256 || (sessionId !== undefined && !record.sessions.has(sessionId))) valid = false
            } catch { combined.throwIfAborted(); valid = false }
          }
          if (cached !== undefined && valid) {
            const outputDir = params.outputDir as string
            rmSync(outputDir, { recursive: true, force: true })
            utimesSync(cached.outputDir, new Date(), new Date())
            return cached as T
          }
          releaseCachedOutput?.(); releaseCachedOutput = undefined
          if (cacheKey !== undefined) this.cache.delete(cacheKey)
          params = { ...params, input: { path: source.path } }
        }
        const result = await this.runOnSlot<T>(environment, op, params, combined)
        if (op !== 'capabilities') {
          const documentResult = result as OfficeJobResult
          const finalIdentity = await officeCacheIdentity(this.options, environment, combined)
          const stable = finalIdentity !== undefined && cacheIdentity !== undefined && finalIdentity.key === cacheIdentity.key
          const meta = resolveOfficeCacheMeta(op, documentResult, finalIdentity?.bundledFontsIdentity)
          documentResult.executionIdentity = { engineId: documentResult.backend, engineVersion: stable ? finalIdentity.key : 'unverified', ...(meta.fontIdentity !== undefined && { fontIdentity: meta.fontIdentity }), cacheable: stable && meta.cacheable }
          await this.registerOutputs(documentResult, sessionId, combined, inputLineage)
        }
        combined.throwIfAborted()
        if (!skipCacheForRawColdXlsx && cacheKey !== undefined && (result as OfficeJobResult).executionIdentity?.cacheable === true) {
          this.cache.delete(cacheKey); this.cache.set(cacheKey, result as OfficeJobResult)
          if (this.cache.size > 16) this.cache.delete(this.cache.keys().next().value!)
        }
        return result
      } finally { try { if (snapshotRoot !== undefined) await rm(snapshotRoot, { recursive: true, force: true }) } finally { releaseCachedOutput?.(); release() } }
    })()
    this.jobs.add(job)
    void job.finally(() => { clearTimeout(deadline); this.jobs.delete(job) }).catch(() => {})
    return job
  }

  async capabilities(signal?: AbortSignal): Promise<Capabilities> { return this.capabilitiesCache ??= await this.exec<Capabilities>('capabilities', {}, signal) }
  /** 桌面静态打印仍复用本 owner 的逐文件摘要登记与会话回流权限。 */
  async registerPrintedOutput(result: OfficeJobResult, sessionId: string, signal: AbortSignal): Promise<void> { await this.registerOutputs(result, sessionId, signal) }
  private async documentJob(op: string, input: OfficeInput, params: Record<string, unknown>, signal?: AbortSignal, priority?: Waiter['priority'], sessionId?: string): Promise<OfficeJobResult> {
    const deadline = AbortSignal.timeout(this.options.defaultTimeoutMs ?? 180_000)
    const combined = AbortSignal.any([this.lifetime.signal, deadline, ...(signal === undefined ? [] : [signal])])
    combined.throwIfAborted()
    const outputDir = this.newOutputDir(); this.activeOutputs.add(outputDir)
    const job = (async () => {
      try {
        const result = await this.exec<OfficeJobResult>(op, { input, outputDir, ...params }, combined, priority, sessionId)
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
    return this.documentJob('render', input, { options: { ...options, scale: options.scale ?? OFFICE_LIMITS.defaultRenderScale } }, signal, undefined, sessionId)
  }
  recalculate(input: OfficeInput, signal?: AbortSignal, sessionId?: string): Promise<OfficeJobResult> { return this.documentJob('recalculate', input, {}, signal, undefined, sessionId) }
  updateFields(input: OfficeInput, signal?: AbortSignal, sessionId?: string): Promise<OfficeJobResult> { return this.documentJob('update_fields', input, {}, signal, undefined, sessionId) }

  /** inspect 阶段对需要冷重算的 XLSX 经由本 owner 队列执行 recalculate（不旁路并发控制或复用身份）。 */
  async inspect(input: OfficeInput, signal?: AbortSignal, sessionId?: string): Promise<OfficeJobResult> {
    const initial = await this.documentJob('inspect', input, { skipColdCalc: true }, signal, undefined, sessionId)
    const inspection = initial.details?.inspection as (CandidateInspection & { calculationEvidence?: Record<string, unknown> }) | undefined
    const isXlsxUnverified = process.env.COGENT_OFFICE_COLD_CALC === '1' &&
      inspection?.format === 'xlsx' &&
      inspection.checks.some(check => check.name === 'calculation' && check.status === 'unverified')
    if (!isXlsxUnverified) return initial

    const combined = AbortSignal.any([this.lifetime.signal, ...(signal === undefined ? [] : [signal])])
    let calculationEvidence: Record<string, unknown>
    const updatedChecks = inspection.checks.map(c => ({ ...c }))
    try {
      const recalc = await this.recalculate(input, combined, sessionId)
      const source = await readInput(input, combined)
      const recalcDoc = await readInput({ path: recalc.files[0].path }, combined)
      const { compareCalculation } = await import('./engines/calculation-check')
      const comparison = await compareCalculation(source.bytes, recalcDoc.bytes)
      const calcIndex = updatedChecks.findIndex(check => check.name === 'calculation')
      if (calcIndex >= 0) updatedChecks[calcIndex] = comparison.check
      calculationEvidence = { ...comparison.evidence, backend: recalc.backend, execution: recalc.details }
    } catch (error) {
      combined.throwIfAborted()
      calculationEvidence = { status: 'unverified', error: error instanceof Error ? error.message : String(error) }
    }
    const finalInspection = { ...inspection, checks: updatedChecks, calculationEvidence }
    const outputDir = this.newOutputDir()
    this.activeOutputs.add(outputDir)
    try {
      const jsonPath = join(outputDir, 'inspection.json')
      const text = JSON.stringify(finalInspection)
      writeFileSync(jsonPath, text)
      const lineage = initial.files[0]?.path ? this.previewLineage(sessionId ?? '', initial.files[0].path) : undefined
      const enriched: OfficeJobResult = {
        outputDir,
        files: [{ path: jsonPath, relPath: 'inspection.json', mime: 'application/json', bytes: Buffer.byteLength(text) }],
        backend: 'javascript',
        warnings: [],
        details: { inspection: finalInspection },
        executionIdentity: {
          engineId: initial.executionIdentity?.engineId ?? 'javascript',
          engineVersion: initial.executionIdentity?.engineVersion ?? 'unverified',
          ...(initial.executionIdentity?.fontIdentity !== undefined && { fontIdentity: initial.executionIdentity.fontIdentity }),
          cacheable: false
        }
      }
      await this.registerOutputs(enriched, sessionId, combined, lineage)
      return enriched
    } catch (error) {
      await rm(outputDir, { recursive: true, force: true })
      throw error
    } finally {
      this.activeOutputs.delete(outputDir)
      this.cleanup()
    }
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.retireAllSlots()
    await Promise.allSettled([...this.jobs])
    this.cache.clear()
    this.outputs.clear()
    this.outputReferences.clear()
    if (existsSync(this.outputRoot)) rmSync(this.outputRoot, { recursive: true, force: true })
  }
}
