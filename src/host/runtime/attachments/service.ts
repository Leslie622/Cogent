/**
 * 本地附件内容座：导入时保存原字节，发送时认领，读取时验证完整性。
 * 名称只作元数据，磁盘路径由随机 id / 内容摘要决定。服务器出口只接受注入。
 * owner: 壳草稿 -> import -> 原子发布 -> prepareForSend -> 会话引用。
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { imageSize } from 'image-size'
import { ATTACHMENT_LIMITS, attachmentMime, formatAttachmentBytes, type AttachmentPathInfo, type AttachmentRef } from '../../../shared/attachments'
import { directoryReference } from './directory-references'
import { localRealpath } from '../../../node/local-path'
import { isSensitiveFilePath } from '../../../shared/files'
import { isWorkspaceId } from '../../../protocol'
import { AttachmentSubmissions } from './submissions'

export interface AttachmentUploader {
  upload(metadata: AttachmentRef, openStream: () => Readable, signal: AbortSignal,
    onProgress: (bytes: number) => void): Promise<{ locator: string }>
}
interface RecordFile { version: 1; ref: AttachmentRef; extension: string; sessions: string[]; draftId?: string }
interface PendingImport { name: string; mime: string; size: number; bytes: number; path: string; writing: boolean; draftId?: string }
export function validateAttachmentId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('附件 id 不合法')
}
function validateSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > ATTACHMENT_LIMITS.fileBytes) {
    throw new Error('单个文件不能超过 100 MiB')
  }
}

/** 与文件预览同一条私有域底线：附件导入是另一条入口，不能绕开它读 Host 自己的凭据、会话与运行时。 */
const withinRoot = (root: string, path: string): boolean => { const delta = relative(resolve(root), resolve(path)); return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`)) }
const canonical = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export class AttachmentService {
  readonly submissions: AttachmentSubmissions
  private root: string
  private readonly privateRoots: string[]
  private pending = new Map<string, PendingImport>()
  private pathImports = new Map<string, AbortController>()
  constructor(hostRoot: string, private uploader?: AttachmentUploader) {
    this.submissions = new AttachmentSubmissions(hostRoot)
    this.root = join(hostRoot, 'attachments', 'v1')
    mkdirSync(join(this.root, 'objects'), { recursive: true })
    mkdirSync(join(this.root, 'records'), { recursive: true })
    mkdirSync(join(this.root, 'staging'), { recursive: true })
    // 用真实根做前缀：Windows runner 的 TEMP 可能是 8.3 短名（RUNNER~1），与 localRealpath 的长路径不能按字面比较。
    // 整个存储根（含 mcp.json/approvals.json/credentials.json.*.bak 等顶层文件）与 Electron userData 都必须封锁；
    // 只列子目录会让“根下敏感文件”成为附件导入旁路。
    const real = (path: string): string => existsSync(path) ? realpathSync.native(path) : resolve(path)
    const realHost = real(hostRoot)
    const userData = process.env.COGENT_DESKTOP_USER_DATA?.trim()
    this.privateRoots = [realHost, ...(userData === undefined || userData === '' ? [] : [real(userData)]),
      ...['attachments', 'sessions', 'pi', 'inspect', 'search', 'runtime-overlay', 'tmp', 'plugins', 'skills', 'mcp-oauth'].map(name => join(realHost, name))].map(canonical)
    // 新owner尚未受理任何导入；上代UUID纯临时文件不携带持久引用，不按年龄猜在途状态。
    for (const item of readdirSync(join(this.root, 'staging'), { withFileTypes: true })) {
      if (item.isFile() && /^[a-f0-9-]{36}$/.test(item.name)) rmSync(join(this.root, 'staging', item.name), { force: true })
    }
  }

  private recordPath(id: string): string { validateAttachmentId(id); return join(this.root, 'records', `${id}.json`) }
  private record(id: string): RecordFile {
    const value: unknown = JSON.parse(readFileSync(this.recordPath(id), 'utf8'))
    const r = value as Partial<RecordFile>
    if (r.version !== 1 || !r.ref || r.ref.id !== id || typeof r.ref.name !== 'string' ||
      typeof r.ref.mime !== 'string' || !Number.isSafeInteger(r.ref.size) || r.ref.size < 0 ||
      !/^[a-f0-9]{64}$/.test(r.ref.sha256) || typeof r.extension !== 'string' ||
      !/^\.[a-z0-9]{1,12}$|^$/.test(r.extension) || !Array.isArray(r.sessions) ||
      !r.sessions.every((s) => typeof s === 'string') || (r.draftId !== undefined && !isWorkspaceId(r.draftId))) throw new Error(`附件元数据损坏：${id}`)
    return r as RecordFile
  }
  private save(record: RecordFile): void {
    const path = this.recordPath(record.ref.id)
    const temp = `${path}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(record))
    renameSync(temp, path)
  }
  get(id: string): AttachmentRef { return this.record(id).ref }
  async resolve(id: string): Promise<{ ref: AttachmentRef; path: string }> {
    const ref = this.get(id); const path = this.path(id)
    const info = await stat(path)
    if (!info.isFile() || info.size !== ref.size) throw new Error(`附件原件缺失或大小不符：${ref.name}`)
    return { ref, path }
  }
  path(id: string): string {
    const r = this.record(id)
    return join(this.root, 'objects', r.ref.sha256 + r.extension)
  }
  /** 压缩后的资产索引用：记录与原件都在才返回路径，已释放或丢失返回 undefined。 */
  existingPath(id: string): string | undefined {
    try { const path = this.path(id); return existsSync(path) ? path : undefined }
    catch { return undefined }
  }
  forSession(id: string, sessionId: string): AttachmentRef {
    const r = this.record(id)
    if (!r.sessions.includes(sessionId) && !this.submissions.hasAttachment(id, sessionId)) throw new Error('附件不属于当前会话')
    return r.ref
  }
  private claimRecords(ids: string[]): RecordFile[] {
    const records = ids.map((id) => this.record(id))
    if (new Set(ids).size !== ids.length) throw new Error('附件包含重复引用')
    if (records.filter((r) => r.ref.mime.startsWith('image/')).length > ATTACHMENT_LIMITS.imagesPerMessage) throw new Error('每条消息最多添加20张图片')
    if (records.reduce((n, r) => n + r.ref.size, 0) > ATTACHMENT_LIMITS.messageBytes) throw new Error(`附件合计超过 ${formatAttachmentBytes(ATTACHMENT_LIMITS.messageBytes)}`)
    return records
  }
  claim(ids: string[], sessionId: string): AttachmentRef[] {
    const records = this.claimRecords(ids)
    for (const r of records) {
      if (!r.sessions.includes(sessionId)) { r.sessions.push(sessionId); this.save(r) }
    }
    return records.map((r) => r.ref)
  }
  prepareReferenceClaim(ids: string[], sessionId: string, draftId: string, legacyIds: readonly string[]): AttachmentRef[] {
    return this.claimRecords(ids).map(record => {
      this.assertDraftRecord(record, draftId, sessionId, legacyIds)
      const original = statSync(this.path(record.ref.id))
      if (!original.isFile() || original.size !== record.ref.size) throw new Error('附件原件缺失或大小不符')
      return record.ref
    })
  }

  private assertDraftRecord(record: RecordFile, draftId: string, sessionId: string | undefined, legacyIds: readonly string[]): void {
    if (record.draftId === draftId) return
    if (sessionId !== undefined && (record.sessions.includes(sessionId) || this.submissions.hasAttachment(record.ref.id, sessionId))) return
    if (record.draftId === undefined && legacyIds.includes(record.ref.id) && record.sessions.length === 0 &&
        !this.submissions.hasAttachment(record.ref.id)) return
    throw new Error('附件不属于本次草稿或当前会话')
  }

  registerDraftRecords(ids: string[], draftId: string, sessionId: string | undefined, legacyIds: readonly string[]): void {
    const records = ids.map(id => this.record(id))
    for (const record of records) this.assertDraftRecord(record, draftId, sessionId, legacyIds)
    for (const record of records) {
      if (record.draftId === undefined && legacyIds.includes(record.ref.id)) this.save({ ...record, draftId })
    }
  }

  copyToDraft(id: string, sessionId: string, draftId: string): AttachmentRef {
    this.forSession(id, sessionId)
    const record = this.record(id)
    const stats = statSync(this.path(id))
    if (!stats.isFile() || stats.size !== record.ref.size) throw new Error('配图原件不可用')
    const ref = { ...record.ref, id: randomUUID() }
    this.save({ ...record, ref, sessions: [], draftId })
    return ref
  }
  release(id: string, isDraftReferenced: (id: string) => boolean): void {
    const path = this.recordPath(id)
    if (!existsSync(path)) return
    const record = this.record(id)
    if (record.sessions.length > 0 || this.submissions.hasAttachment(id) || isDraftReferenced(id)) return
    const records = readdirSync(join(this.root, 'records')).filter((name) => name.endsWith('.json') && name !== `${id}.json`)
      .map((name) => this.record(name.slice(0, -5)))
    // 去重对象可被多个独立引用共享；最后一个元数据引用释放后才删原件。
    if (!records.some((other) => other.ref.sha256 === record.ref.sha256 && other.extension === record.extension)) rmSync(this.path(id), { force: true })
    rmSync(path)
  }
  releaseSession(sessionId: string, isDraftReferenced: (id: string) => boolean): void {
    const submitted = this.submissions.attachmentsForSession(sessionId)
    const ids = readdirSync(join(this.root, 'records')).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5))
    const records: RecordFile[] = [], references = new Map<string, number>()
    let uncertain = false
    for (const id of ids) {
      try {
        const record = this.record(id), key = record.ref.sha256 + record.extension
        records.push(record); references.set(key, (references.get(key) ?? 0) + 1)
      } catch (error) { uncertain = true; process.stderr.write(`[host] 附件损坏元数据保留，继续释放其他引用：${error instanceof Error ? error.message : String(error)}\n`) }
    }
    const failures: unknown[] = []
    for (const record of records) {
      if (record.sessions.includes(sessionId) || submitted.has(record.ref.id)) {
        try {
          const sessions = record.sessions.filter(session => session !== sessionId)
          if (sessions.length > 0 || this.submissions.hasOtherOwner(record.ref.id, sessionId) || isDraftReferenced(record.ref.id)) {
            if (sessions.length !== record.sessions.length) this.save({ ...record, sessions })
            continue
          }
          const key = record.ref.sha256 + record.extension, remaining = references.get(key)! - 1
          // 其他坏元数据可能仍指向同一对象：身份不明时保留原字节，不能误删。
          if (remaining === 0 && !uncertain) rmSync(join(this.root, 'objects', key), { force: true })
          rmSync(this.recordPath(record.ref.id), { force: true })
          references.set(key, remaining)
        } catch (error) { failures.push(error) }
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, '部分附件引用清理失败')
    this.submissions.removeSession(sessionId, submitted)
  }
  async verify(id: string, signal?: AbortSignal): Promise<void> {
    const r = this.record(id)
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(this.path(id), { signal }) as AsyncIterable<Buffer>) { hash.update(chunk); size += chunk.length }
    if (size !== r.ref.size || hash.digest('hex') !== r.ref.sha256) throw new Error(`附件原件损坏：${r.ref.name}`)
  }
  /** 敏感名称先于 I/O 拒绝；真实路径再核私有根，软链指向 Host 目录同样拒。 */
  private async safeRealPath(path: string): Promise<string> {
    if (isSensitiveFilePath(path)) throw new Error('该文件位于敏感位置，不能作为附件')
    const real = await localRealpath(path)
    if (isSensitiveFilePath(real) || this.privateRoots.some(root => withinRoot(root, canonical(real)))) throw new Error('该文件属于应用私有目录，不能作为附件')
    return real
  }
  async importPath(path: string, signal?: AbortSignal, draftId?: string): Promise<AttachmentRef> {
    const real = await this.safeRealPath(path)
    const info = await stat(real)
    if (!info.isFile()) throw new Error('不能添加文件夹，请选择文件')
    validateSize(info.size)
    return this.publish(createReadStream(real, { signal }), basename(path), '', signal, draftId)
  }
  async describePath(path: string): Promise<AttachmentPathInfo> {
    const info = await stat(await this.safeRealPath(path))
    if (info.isDirectory()) return directoryReference(path)
    if (!info.isFile()) throw new Error('不能添加文件夹，请选择文件')
    const name = basename(path)
    return { name, size: info.size, mime: attachmentMime(name) }
  }
  async importPathOperation(id: string, path: string, draftId?: string): Promise<AttachmentRef> {
    validateAttachmentId(id)
    if (this.pathImports.has(id)) throw new Error('路径导入身份重复')
    if (this.pathImports.size + this.pending.size >= ATTACHMENT_LIMITS.importConcurrency) throw new Error('已有2项导入任务，请等待或重试')
    const controller = new AbortController(); this.pathImports.set(id, controller)
    try { return await this.importPath(path, controller.signal, draftId) }
    finally { this.pathImports.delete(id) }
  }
  begin(name: string, size: number, mime: string, draftId?: string): string {
    validateSize(size)
    if (this.pathImports.size + this.pending.size >= ATTACHMENT_LIMITS.importConcurrency) throw new Error('已有2项导入任务，请等待或重试')
    const id = randomUUID()
    const path = join(this.root, 'staging', id)
    writeFileSync(path, '')
    this.pending.set(id, { name, size, mime, bytes: 0, path, writing: false, draftId })
    return id
  }
  async chunk(id: string, bytes: Buffer): Promise<void> {
    const p = this.requirePending(id)
    if (p.writing) throw new Error('上一附件分片尚未写完')
    if (bytes.length > ATTACHMENT_LIMITS.chunkBytes || p.bytes + bytes.length > p.size) throw new Error('附件分片超过声明大小')
    // 每次请求必须等待写完再送下一片；字节不经过事件广播。
    p.writing = true
    try {
      const file = await open(p.path, 'a')
      try { await file.writeFile(bytes); p.bytes += bytes.length } finally { await file.close() }
    } finally { p.writing = false }
  }
  cancel(id: string): void {
    validateAttachmentId(id)
    const importing = this.pathImports.get(id)
    if (importing !== undefined) { importing.abort(); return }
    const p = this.pending.get(id)
    // 完成/失败后的取消与移除可能交错；清理是幂等操作，不把原错误改成“找不到导入”。
    if (p === undefined) return
    if (p.writing) throw new Error('附件分片仍在写入')
    this.pending.delete(id)
    rmSync(p.path, { force: true })
  }
  async finish(id: string): Promise<AttachmentRef> {
    const p = this.requirePending(id)
    if (p.writing) throw new Error('附件分片仍在写入')
    if (p.bytes !== p.size) throw new Error('附件分片尚未收齐')
    // 发布期间仍占导入名额，避免分片收齐到内容发布之间提前释放并发槽。
    p.writing = true
    try { return await this.publish(createReadStream(p.path), p.name, p.mime, undefined, p.draftId) }
    finally { this.pending.delete(id); await unlink(p.path) }
  }
  private requirePending(id: string): PendingImport {
    validateAttachmentId(id)
    const p = this.pending.get(id)
    if (!p) throw new Error('附件导入已结束或取消')
    return p
  }
  private async publish(source: Readable, name: string, mime: string, signal?: AbortSignal, draftId?: string): Promise<AttachmentRef> {
    const temp = join(this.root, 'staging', randomUUID())
    const hash = createHash('sha256')
    let size = 0
    const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > ATTACHMENT_LIMITS.fileBytes) return done(new Error('文件在导入时超过 100 MiB'))
      hash.update(chunk); done(null, chunk)
    } })
    try {
      await pipeline(source, meter, createWriteStream(temp, { flags: 'wx' }), { signal })
      const extension = /^\.[a-z0-9]{1,12}$/.test(extname(name).toLowerCase()) ? extname(name).toLowerCase() : ''
      const ref: AttachmentRef = { id: randomUUID(), name, size, mime: attachmentMime(name, mime), sha256: hash.digest('hex') }
      if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mime)) {
        if (size > ATTACHMENT_LIMITS.imageBytes) throw new Error('图片不能超过 20 MiB')
        const dimensions = imageSize(readFileSync(temp))
        const types: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
        if (dimensions.type === undefined || types[dimensions.type] !== ref.mime) throw new Error('图片格式与文件声明不一致')
        if (dimensions.width * dimensions.height > ATTACHMENT_LIMITS.imagePixels) throw new Error('图片不能超过 4000 万像素')
      }
      const destination = join(this.root, 'objects', ref.sha256 + extension)
      if (existsSync(destination)) rmSync(temp)
      else renameSync(temp, destination)
      this.save({ version: 1, ref, extension, sessions: [], draftId })
      return ref
    } finally { rmSync(temp, { force: true }) }
  }
  async prepareForSend(target: 'local' | 'server', refs: AttachmentRef[], signal: AbortSignal,
    onProgress: (id: string, bytes: number) => void = () => {}): Promise<Array<{ id: string; locator: string }>> {
    if (target === 'server' && !this.uploader) throw new Error('服务器附件上传器尚未配置')
    const prepared: Array<{ id: string; locator: string }> = []
    for (const supplied of refs) {
      const ref = this.get(supplied.id)
      await this.verify(ref.id, signal)
      const locator = target === 'local' ? this.path(ref.id) :
        (await this.uploader!.upload(ref, () => createReadStream(this.path(ref.id)), signal, (bytes) => onProgress(ref.id, bytes))).locator
      signal.throwIfAborted()
      prepared.push({ id: ref.id, locator })
    }
    return prepared
  }
}
