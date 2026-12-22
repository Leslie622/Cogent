/**
 * 通用凭据请求的 Host 侧存储（docs/计划/通用凭据请求.md）：
 * - delivery=ref：只保存在 Host 进程内存，绑定会话与项目，一次性 consume 即删除，Host 重启即失效；
 * - delivery=file：仅在用户知情确认后写入宿主私有目录 `<hostRoot>/secrets/files/`，供当前会话的命令读取；
 *   Host 私有目录沿用当前用户 Profile 权限（Windows 上 mode 0o600 不替代 NTFS ACL），24h 到期清扫。
 * 任何错误与日志都不携带凭据值。
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretDelivery } from '../../../protocol'
import { SECRET_REF_PREFIX, SECRET_REF_PATTERN } from '../../../shared/secrets'

export const SECRET_TTL_MS = 24 * 60 * 60 * 1000
export const SECRET_SWEEP_INTERVAL_MS = 60 * 60 * 1000
const SECRET_FILE_NAME_PATTERN = /^[0-9a-f]{32}(?:\.partial)?$/

export type SecretRequestErrorReason = 'invalid_ref' | 'duplicate_ref' | 'unavailable' | 'expired' | 'store_failed'
const SECRET_ERROR_MESSAGES: Record<SecretRequestErrorReason, string> = {
  invalid_ref: 'secretRef 格式无效，请重新调用 request_secret',
  duplicate_ref: '同一批操作不能重复使用同一个 secretRef',
  unavailable: 'secretRef 不可用或已使用，请重新调用 request_secret',
  expired: 'secretRef 已过期，请重新调用 request_secret',
  store_failed: '凭据无法安全保存，请重试'
}

export class SecretRequestError extends Error {
  constructor(readonly reason: SecretRequestErrorReason, message?: string) {
    super(message ?? SECRET_ERROR_MESSAGES[reason])
    this.name = 'SecretRequestError'
  }
}

export interface SecretSaveEntry {
  field?: string
  value: string
}

export type SavedSecret =
  | { field?: string; delivery: 'ref'; ref: string }
  | { field?: string; delivery: 'file'; file: string }

interface RefEntry {
  sessionId: string
  projectId?: string
  value: string
  savedAt: number
}

export interface SecretRequestsOptions {
  hostRoot: string
  /** 可注入时钟（测试 TTL / 清扫）；缺省 Date.now。 */
  now?: () => number
  ttlMs?: number
  /** 0 关闭周期清扫（测试直接调用 sweepExpired）。 */
  sweepIntervalMs?: number
}

export class SecretRequests {
  private readonly refs = new Map<string, RefEntry>()
  private readonly files = new Map<string, { sessionId: string; savedAt: number }>()
  private readonly filesDir: string
  private readonly now: () => number
  private readonly ttlMs: number
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false
  private dirReady = false

  constructor(options: SecretRequestsOptions) {
    this.filesDir = join(options.hostRoot, 'secrets', 'files')
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? SECRET_TTL_MS
    const interval = options.sweepIntervalMs ?? SECRET_SWEEP_INTERVAL_MS
    this.sweepExpired()
    if (interval > 0) {
      this.timer = setInterval(() => this.sweepExpired(), interval)
      this.timer.unref()
    }
  }

  /**
   * 保存用户确认的凭据：ref 全部写入内存（原子发布），file 逐个原子写到私有目录；
   * 任一文件写入失败会回收已写文件并保持异常，且不留下半批句柄。
   */
  save(input: {
    sessionId: string
    projectId: string | undefined
    delivery: SecretDelivery
    entries: readonly SecretSaveEntry[]
  }): SavedSecret[] {
    this.assertAvailable()
    const now = this.now()
    if (input.delivery === 'ref') {
      const saved: SavedSecret[] = []
      for (const entry of input.entries) {
        let ref: string
        do ref = SECRET_REF_PREFIX + randomBytes(16).toString('hex')
        while (this.refs.has(ref))
        this.refs.set(ref, {
          sessionId: input.sessionId,
          ...(input.projectId !== undefined && { projectId: input.projectId }),
          value: entry.value,
          savedAt: now
        })
        saved.push({ ...(entry.field !== undefined && { field: entry.field }), delivery: 'ref', ref })
      }
      return saved
    }
    this.ensureFilesDir()
    const saved: SavedSecret[] = []
    const created: string[] = []
    try {
      for (const entry of input.entries) {
        const file = this.writeSecretFile(entry.value)
        created.push(file)
        saved.push({ ...(entry.field !== undefined && { field: entry.field }), delivery: 'file', file })
      }
    } catch {
      for (const file of created) this.removeFile(file)
      throw new SecretRequestError('store_failed')
    }
    for (const item of saved) {
      if (item.delivery === 'file') this.files.set(item.file, { sessionId: input.sessionId, savedAt: now })
    }
    return saved
  }

  /**
   * 原子批量消费：先完成去重、格式、归属、TTL 与调用方校验，全部通过才删除所有句柄。
   * 任一项失败都不会误烧同批中其他有效的 secretRef。
   */
  consumeMany(input: {
    refs: readonly string[]
    sessionId: string
    projectId?: string
    validate?: (values: readonly string[]) => string | null
  }): string[] {
    this.assertAvailable()
    const now = this.now()
    const seen = new Set<string>()
    const values: string[] = []
    for (const ref of input.refs) {
      if (!SECRET_REF_PATTERN.test(ref)) throw new SecretRequestError('invalid_ref')
      if (seen.has(ref)) throw new SecretRequestError('duplicate_ref')
      seen.add(ref)
      const entry = this.refs.get(ref)
      if (entry === undefined || entry.sessionId !== input.sessionId || entry.projectId !== input.projectId) {
        throw new SecretRequestError('unavailable')
      }
      if (now - entry.savedAt > this.ttlMs) {
        this.refs.delete(ref)
        throw new SecretRequestError('expired')
      }
      values.push(entry.value)
    }
    if (input.validate !== undefined) {
      const error = input.validate(values)
      if (error !== null) throw new SecretRequestError('unavailable', error)
    }
    for (const ref of seen) this.refs.delete(ref)
    return values
  }

  /** 一次性消费：复用 consumeMany，校验格式、会话与项目绑定及 TTL。 */
  consume(input: { ref: string; sessionId: string; projectId?: string }): string {
    return this.consumeMany({ refs: [input.ref], sessionId: input.sessionId, projectId: input.projectId })[0]
  }

  /** 会话删除：清掉该会话的全部内存句柄与已交付临时文件（写失败留给 TTL 清扫）。 */
  deleteSession(sessionId: string): void {
    for (const [ref, entry] of this.refs) if (entry.sessionId === sessionId) this.refs.delete(ref)
    for (const [file, meta] of this.files) {
      if (meta.sessionId !== sessionId) continue
      this.removeFile(file)
      this.files.delete(file)
    }
  }

  /** 清理超过 TTL 的句柄与临时文件；Host 启动与每小时执行，失败不抛出（下次继续）。 */
  sweepExpired(): void {
    if (this.disposed) return
    const now = this.now()
    for (const [ref, entry] of this.refs) if (now - entry.savedAt > this.ttlMs) this.refs.delete(ref)
    for (const [file, meta] of this.files) {
      if (now - meta.savedAt <= this.ttlMs) continue
      this.removeFile(file)
      this.files.delete(file)
    }
    if (!existsSync(this.filesDir)) return
    try {
      for (const name of readdirSync(this.filesDir)) {
        if (!SECRET_FILE_NAME_PATTERN.test(name)) continue
        const file = join(this.filesDir, name)
        try {
          // 半成品只在写盘中断时残留，永不完整，发现即清。
          if (name.endsWith('.partial')) { this.removeFile(file); continue }
          if (now - statSync(file).mtimeMs <= this.ttlMs) continue
          this.removeFile(file)
          this.files.delete(file)
        } catch { /* 单项清理失败不阻断其他条目；下次清扫继续 */ }
      }
    } catch { /* 目录读取失败下次清扫重试 */ }
  }

  /** 进程退出时释放计时器与内存明文；已交付临时文件保留到会话删除或 TTL 清扫。 */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.refs.clear()
    this.files.clear()
  }

  private assertAvailable(): void {
    if (this.disposed) throw new SecretRequestError('store_failed')
  }

  private ensureFilesDir(): void {
    if (this.dirReady) return
    mkdirSync(this.filesDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.filesDir, 0o700) } catch { /* Windows 上目录权限由用户 Profile 继承 */ }
    this.dirReady = true
  }

  private writeSecretFile(value: string): string {
    const file = join(this.filesDir, randomBytes(16).toString('hex'))
    const partial = `${file}.partial`
    try {
      writeFileSync(partial, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      renameSync(partial, file)
    } catch (error) {
      this.removeFile(partial)
      throw error
    }
    return file
  }

  private removeFile(file: string): void {
    try { rmSync(file, { force: true }) } catch { /* 清理失败不抛出且不记录路径外信息 */ }
  }
}
