/** Office 领域的短期候选 owner：冻结字节、实际送图与模型审阅分离；交付仍由 OutputsService 单写。 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { resizeImage } from '@earendil-works/pi-coding-agent'
import type { ModelImageResizeOptions } from '@earendil-works/pi-ai'
import { join, resolve, sep } from 'node:path'
import type { OfficeOutputCandidate, OfficeOutputEvidence } from '../../outputs/service'
import { fileDigest } from '../../../../node/file-digest'
import { snapshotInput, type OfficeInput } from '../input'
import type { OfficeRuntimeOwner } from '../runtime-owner'
import type { OfficeJobResult } from '../engine'
import type { CandidateCheck, CandidateInspection } from '../candidate-checks'
import { OfficePreviewHistory, type OfficePreviewEvent } from './preview-history'

export interface CandidateRun { turnId: string; owner: object }
interface CandidateFile { path: string; snapshotPath: string; sha256: string; bytes: number; previewChain?: string }
interface Receipt { id: string; callId: string; file: CandidateFile; total: number; pages: number[]; images: OfficeOutputEvidence[]; toolSettled: boolean; modelDelivered: boolean }
export interface OfficeCandidateReceipt {
  receiptId: string; candidateId: string; callId: string; fileSha256: string; total: number; pages: number[]
  images: Array<{ page: number; sha256: string; base64Bytes: number }>
}
interface Candidate {
  id: string; directory: string; files: CandidateFile[]; checks: CandidateCheck[]; evidence: OfficeOutputEvidence[]
  receipts: Map<string, Receipt>; releases: Array<() => void>; reviewed: boolean
  identities: NonNullable<OfficeJobResult['executionIdentity']>[]
}
interface Scope {
  sessionId: string; run: CandidateRun; controller: AbortController; candidates: Map<string, Candidate>
  jobs: Set<Promise<unknown>>; reserved: number; bytes: number
  reclaimedUnverifiedPaths: Set<string>; prepareQueue: Promise<void>
  expiry?: ReturnType<typeof setTimeout>
}
interface ChildDelegation {
  parentSessionId: string; childId: string; run: CandidateRun; alive: () => boolean
  handles: Map<string, { sourcePath: string; snapshotPath: string; sha256: string; bytes: number }>
  releases: Array<() => void>
}
type Block = { type: string; data?: string; mimeType?: string }
type Pending = { scope: Scope; candidate: Candidate; receipt?: Receipt; checks?: CandidateCheck[]; note?: string }
const LIMITS = { perRun: 4, total: 16, perRunBytes: 512 * 1024 ** 2, totalBytes: 1024 ** 3, evidence: 64 * 1024 ** 2 }
const canonical = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)

export class OfficeCandidates {
  private readonly scopes = new Set<Scope>()
  private readonly previewHistory = new OfficePreviewHistory()
  private readonly workspaceChains = new Map<string, Map<string, string>>()
  private readonly children = new Map<object, ChildDelegation>()
  private readonly awaitingParent = new Map<string, Scope[]>()
  private readonly pending = new Map<string, Pending>()
  private readonly root: string
  private prepared?: Promise<void>
  private disposed = false
  constructor(hostRoot: string, private readonly office: OfficeRuntimeOwner, private readonly active: (sessionId: string, run: CandidateRun) => boolean) {
    this.root = join(hostRoot, 'tmp', 'office-candidates')
  }
  private assert(scope: Scope): void {
    scope.controller.signal.throwIfAborted()
    if (this.disposed || !this.scopes.has(scope) || !this.isActive(scope.sessionId, scope.run)) throw new Error('办公候选所属回合已失效')
  }
  private workspaceChain(sessionId: string, path: string): string {
    const key = canonical(path)
    let sessionChains = this.workspaceChains.get(sessionId)
    if (sessionChains === undefined) {
      sessionChains = new Map()
      this.workspaceChains.set(sessionId, sessionChains)
    }
    let chain = sessionChains.get(key)
    if (chain === undefined) {
      chain = randomUUID()
      sessionChains.set(key, chain)
    }
    return chain
  }
  private isActive(sessionId: string, run: CandidateRun): boolean {
    const child = this.children.get(run.owner)
    return child === undefined ? this.active(sessionId, run) : child.childId === sessionId && child.run.turnId === run.turnId && child.alive()
  }
  private scope(sessionId: string, run: CandidateRun): Scope {
    const found = [...this.scopes].find(item => item.sessionId === sessionId && item.run.owner === run.owner && item.run.turnId === run.turnId)
    if (found !== undefined) { this.assert(found); return found }
    if (this.disposed || !this.isActive(sessionId, run)) throw new Error('办公候选所属回合已失效')
    const scope: Scope = { sessionId, run, controller: new AbortController(), candidates: new Map(), jobs: new Set(), reserved: 0, bytes: 0, reclaimedUnverifiedPaths: new Set(), prepareQueue: Promise.resolve() }
    this.scopes.add(scope)
    return scope
  }
  private allScopes(): Scope[] { return [...this.scopes, ...[...this.awaitingParent.values()].flat()] }
  /** 只固定已由父工具入口复核的单文件；令牌与本次激活绑定，结束即撤销。 */
  async registerChild(parentSessionId: string, childId: string, run: CandidateRun, inputs: OfficeInput[], alive: () => boolean, signal: AbortSignal): Promise<Array<{ delegationHandle: string; name: string }>> {
    if (this.children.has(run.owner) || inputs.length > 4) throw new Error('办公转授激活重复或文件超限')
    const child: ChildDelegation = { parentSessionId, childId, run, alive, handles: new Map(), releases: [] }
    this.children.set(run.owner, child)
    try {
      await (this.prepared ??= this.prepareRoot())
      const scope = this.scope(childId, run)
      const receipts: Array<{ delegationHandle: string; name: string }> = []
      for (const input of inputs) {
        signal.throwIfAborted()
        if (input.path === undefined) throw new Error('转授只接受父会话已授权的本地文件')
        const pin = input.outputSessionId === undefined ? undefined : await this.office.pinOutput(parentSessionId, input.path, signal)
        try {
          const token = randomUUID(), snapshot = await snapshotInput({ ...input, ...(pin === undefined ? {} : { expectedSha256: pin.sha256 }) }, join(this.root, childId, token), signal)
          const actual = await fileDigest(snapshot.path, LIMITS.perRunBytes, signal)
          if (scope.bytes + actual.bytes > LIMITS.perRunBytes || this.allScopes().reduce((sum, item) => sum + item.bytes, 0) + actual.bytes > LIMITS.totalBytes) throw new Error('办公转授快照超过候选容量预算')
          this.assert(scope)
          scope.bytes += actual.bytes
          child.handles.set(token, { sourcePath: input.path, snapshotPath: snapshot.path, sha256: snapshot.sha256, bytes: actual.bytes })
          receipts.push({ delegationHandle: token, name: snapshot.name })
        } finally { pin?.release() }
      }
      return receipts
    } catch (error) { await this.releaseChild(childId, run, false); throw error }
  }
  transferredInput(childId: string, run: CandidateRun, handle: string): OfficeInput | undefined {
    const child = this.children.get(run.owner)
    if (child?.childId !== childId || child.run.turnId !== run.turnId || !child.alive()) return undefined
    const file = child.handles.get(handle)
    return file === undefined ? undefined : { path: file.snapshotPath, expectedSha256: file.sha256 }
  }
  /** 仅成功且完整审阅的子候选可转入父待认领区；这不是产物申报。 */
  async releaseChild(childId: string, run: CandidateRun, successful: boolean): Promise<string[]> {
    const child = this.children.get(run.owner)
    if (child?.childId !== childId) return []
    const scope = [...this.scopes].find(item => item.sessionId === childId && item.run.owner === run.owner)
    const accepted: string[] = []
    let transferred = false
    if (scope !== undefined && successful && child.alive()) {
      await Promise.allSettled([...scope.jobs])
      for (const [id, candidate] of scope.candidates) {
        if (!candidate.reviewed || candidate.checks.some(check => check.required && check.status !== 'pass')) continue
        try {
          for (const file of candidate.files) {
            const delegated = [...child.handles.values()].find(input => canonical(input.snapshotPath) === canonical(file.path) && input.sha256 === file.sha256)
            if (delegated !== undefined) file.path = delegated.sourcePath
          }
          for (const file of candidate.files) for (const path of new Set([file.path, file.snapshotPath])) {
            const actual = await fileDigest(path, file.bytes + 1, scope.controller.signal)
            if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) throw new Error('子候选已变化')
          }
          for (const evidence of candidate.evidence) {
            const actual = await fileDigest(evidence.path, evidence.bytes + 1, scope.controller.signal)
            if (actual.sha256 !== evidence.sha256 || actual.bytes !== evidence.bytes) throw new Error('子候选证据已变化')
          }
          accepted.push(...candidate.files.map(file => file.path))
        } catch { scope.candidates.delete(id); candidate.releases.forEach(release => release()); await rm(candidate.directory, { recursive: true, force: true }) }
      }
      for (const [id, candidate] of scope.candidates) if (!candidate.reviewed || candidate.checks.some(check => check.required && check.status !== 'pass')) {
        scope.candidates.delete(id); candidate.releases.forEach(release => release()); await rm(candidate.directory, { recursive: true, force: true })
      }
      if (scope.candidates.size > 0) {
        this.scopes.delete(scope)
        this.awaitingParent.set(child.parentSessionId, [...(this.awaitingParent.get(child.parentSessionId) ?? []), scope])
        scope.expiry = setTimeout(() => { void this.expireChild(child.parentSessionId, scope).catch(error => process.stderr.write(`[office] 待认领子候选回收失败: ${String(error)}\n`)) }, 30 * 60_000)
        scope.expiry.unref()
        transferred = true
      }
    }
    this.children.delete(run.owner)
    child.releases.forEach(release => release())
    await rm(join(this.root, childId), { recursive: true, force: true })
    if (scope !== undefined && !transferred) await this.releaseRun(childId, run.owner)
    return accepted
  }
  private async expireChild(parentSessionId: string, scope: Scope): Promise<void> {
    const waiting = this.awaitingParent.get(parentSessionId)
    if (waiting === undefined || !waiting.includes(scope)) return
    this.awaitingParent.set(parentSessionId, waiting.filter(item => item !== scope))
    this.scopes.add(scope)
    await this.releaseRun(scope.sessionId, scope.run.owner)
  }
  private claimChildren(sessionId: string, run: CandidateRun): void {
    const scopes = this.awaitingParent.get(sessionId)
    if (scopes === undefined || !this.active(sessionId, run)) return
    const parent = this.scope(sessionId, run)
    if (parent.bytes + scopes.reduce((sum, scope) => sum + scope.bytes, 0) > LIMITS.perRunBytes || parent.reserved + scopes.reduce((sum, scope) => sum + scope.reserved, 0) > LIMITS.perRun) throw new Error('父回合候选额度不足，不能认领子候选；请先完成当前候选或另起回合')
    for (const scope of scopes) {
      clearTimeout(scope.expiry)
      parent.bytes += scope.bytes; parent.reserved += scope.reserved
      for (const [id, candidate] of scope.candidates) parent.candidates.set(id, candidate)
    }
    this.awaitingParent.delete(sessionId)
  }
  private job<T>(scope: Scope, work: () => Promise<T>): Promise<T> {
    const promise = work(); scope.jobs.add(promise)
    void promise.finally(() => scope.jobs.delete(promise)).catch(() => {})
    return promise
  }
  private async prepareRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true })
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)) await rm(join(this.root, entry.name), { recursive: true, force: true })
    }
  }
  private lookup(sessionId: string, run: CandidateRun, candidateId: string): { scope: Scope; candidate: Candidate } {
    const scope = this.scope(sessionId, run), candidate = scope.candidates.get(candidateId)
    if (candidate === undefined) throw new Error('候选不存在、不属于当前回合或已回收')
    return { scope, candidate }
  }
  private isInFlight(candidate: Candidate): boolean {
    for (const item of this.pending.values()) if (item.candidate === candidate) return true
    return false
  }
  private async isReclaimableCandidate(candidate: Candidate, signal: AbortSignal): Promise<boolean> {
    if (this.isInFlight(candidate)) return false
    if (candidate.reviewed && candidate.checks.some(check => check.required && check.status !== 'pass')) return true
    for (const file of candidate.files) {
      try {
        const actual = await fileDigest(file.path, file.bytes + 1, signal)
        if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) return true
      } catch {
        return true
      }
    }
    return false
  }
  /** 回收已审阅未通过或源文件已被覆盖修改的失效候选，避免反复修改重制时触发回合额度死锁；previewHistory 独立保存，不受回收影响。 */
  private async reclaimSuperseded(scope: Scope, signal: AbortSignal): Promise<void> {
    for (const [candidateId, candidate] of [...scope.candidates.entries()]) {
      if (!(await this.isReclaimableCandidate(candidate, signal))) continue
      this.assert(scope)
      if (!candidate.reviewed || candidate.checks.some(check => check.required && check.status !== 'pass')) {
        for (const file of candidate.files) scope.reclaimedUnverifiedPaths.add(canonical(file.path))
      }
      const bytes = candidate.files.reduce((n, file) => n + file.bytes, 0) + candidate.evidence.reduce((n, file) => n + file.bytes, 0)
      candidate.releases.forEach(release => release())
      candidate.releases.length = 0
      scope.candidates.delete(candidateId)
      scope.reserved = Math.max(0, scope.reserved - 1)
      scope.bytes = Math.max(0, scope.bytes - bytes)
      await rm(candidate.directory, { recursive: true, force: true })
    }
  }
  private serializePrepare<T>(scope: Scope, work: () => Promise<T>): Promise<T> {
    const run = scope.prepareQueue.then(work, work)
    scope.prepareQueue = run.then(() => undefined, () => undefined)
    return run
  }
  async prepare(sessionId: string, run: CandidateRun, inputs: OfficeInput[], signal?: AbortSignal): Promise<{ candidateId: string; files: string[]; snapshots: string[]; checks: CandidateCheck[] }> {
    const scope = this.scope(sessionId, run)
    if (inputs.length < 1 || inputs.length > 4 || inputs.some(input => input.path === undefined)) throw new Error('候选需要 1–4 个授权本地办公文件；面板句柄请先显式导入副本')
    const seen = new Set<string>()
    for (const input of inputs) {
      if (seen.has(canonical(input.path!))) throw new Error('候选文件不能重复')
      seen.add(canonical(input.path!))
    }
    const combined = AbortSignal.any([scope.controller.signal, AbortSignal.timeout(180_000), ...(signal === undefined ? [] : [signal])])
    const { id, directory, candidate } = await this.serializePrepare(scope, async () => {
      this.assert(scope); combined.throwIfAborted()
      await this.reclaimSuperseded(scope, combined)
      if (this.allScopes().reduce((n, item) => n + item.reserved, 0) >= LIMITS.total) {
        for (const other of [...this.scopes]) {
          if (other !== scope && !other.controller.signal.aborted && this.isActive(other.sessionId, other.run)) {
            await this.reclaimSuperseded(other, AbortSignal.any([other.controller.signal, combined]))
          }
        }
      }
      this.assert(scope)
      if (scope.reserved >= LIMITS.perRun || this.allScopes().reduce((n, item) => n + item.reserved, 0) >= LIMITS.total) throw new Error('办公候选数量超限，请完成当前候选或开始新回合')
      scope.reserved++
      const nextId = randomUUID(), nextDirectory = join(this.root, nextId)
      const nextCandidate: Candidate = { id: nextId, directory: nextDirectory, files: [], checks: [], evidence: [], receipts: new Map(), releases: [], reviewed: false, identities: [] }
      scope.candidates.set(nextId, nextCandidate)
      return { id: nextId, directory: nextDirectory, candidate: nextCandidate }
    })
    return this.job(scope, async () => {
      let counted = 0
      let visualRequired = true
      try {
        await (this.prepared ??= this.prepareRoot())
        this.assert(scope); combined.throwIfAborted()
        for (const [index, input] of inputs.entries()) {
          const sourcePin = input.outputSessionId === undefined ? undefined : await this.office.pinOutput(sessionId, input.path!, combined)
          let source: Awaited<ReturnType<typeof snapshotInput>>
          try { source = await snapshotInput(sourcePin === undefined ? input : { ...input, expectedSha256: sourcePin.sha256 }, join(directory, String(index)), combined) }
          finally { sourcePin?.release() }
          const { bytes } = await fileDigest(source.path, LIMITS.perRunBytes, combined)
          this.assert(scope)
          if (scope.bytes + bytes > LIMITS.perRunBytes || this.allScopes().reduce((n, item) => n + item.bytes, 0) + bytes > LIMITS.totalBytes) throw new Error('办公候选累计字节超限')
          scope.bytes += bytes; counted += bytes
          // 仅 candidate prepare 路径建立可折叠链（Host 产物优先复用血缘，工作区自写稿件按会话+规范路径归链，不影响 read/参考图片）。
          const previewChain = this.office.previewLineage(sessionId, input.path!) ?? this.workspaceChain(sessionId, input.path!)
          const file = { path: input.path!, snapshotPath: source.path, sha256: source.sha256, bytes, previewChain }
          candidate.files.push(file)
          const result = await this.office.inspect({ path: source.path, expectedSha256: source.sha256 }, combined, sessionId)
          if (result.executionIdentity !== undefined) candidate.identities.push(result.executionIdentity)
          const inspection = result.details?.inspection as CandidateInspection | undefined
          if (inspection === undefined || !Array.isArray(inspection.checks)) throw new Error('检查器未返回候选检查结果')
          if (inspection.visualSupported === false) visualRequired = false
          candidate.checks.push(...inspection.checks.map(check => ({ ...check, name: `${index + 1}:${check.name}` })))
          for (const output of result.files) await this.addEvidence(scope, candidate, output.path, 'inspection', combined)
        }
        candidate.checks.push({ name: 'content-review', status: 'unverified', required: true, reason: '待模型对照用户需求核对内容与数值' },
          {
            name: 'visual-review',
            status: 'unverified',
            required: visualRequired,
            reason: visualRequired
              ? '待当前候选全部页图实际送达及模型审阅'
              : '当前平台无 LibreOffice 视觉渲染引擎，已降级为非视觉交付（仍须完成内容与结构检查）'
          })
        this.assert(scope)
        for (const file of candidate.files) scope.reclaimedUnverifiedPaths.delete(canonical(file.path))
        return { candidateId: id, files: candidate.files.map(file => file.path), snapshots: candidate.files.map(file => file.snapshotPath), checks: candidate.checks }
      } catch (error) {
        candidate.releases.forEach(release => release()); scope.candidates.delete(id); scope.reserved--; scope.bytes -= counted + candidate.evidence.reduce((n, file) => n + file.bytes, 0)
        await rm(directory, { recursive: true, force: true }); throw error
      }
    })
  }
  private async addEvidence(scope: Scope, candidate: Candidate, path: string, kind: string, signal?: AbortSignal): Promise<OfficeOutputEvidence> {
    const existing = candidate.evidence.find(file => canonical(file.path) === canonical(path))
    if (existing !== undefined) return existing
    const pin = await this.office.pinOutput(scope.sessionId, path, scope.controller.signal)
    try {
      signal?.throwIfAborted()
      this.assert(scope)
      if (candidate.evidence.length >= 127 || candidate.evidence.reduce((n, file) => n + file.bytes, 0) + pin.bytes > LIMITS.evidence || scope.bytes + pin.bytes > LIMITS.perRunBytes || this.allScopes().reduce((n, item) => n + item.bytes, 0) + pin.bytes > LIMITS.totalBytes) throw new Error('候选检查证据超出容量预算')
      const file = { path: pin.path, sha256: pin.sha256, bytes: pin.bytes, kind }
      candidate.evidence.push(file); candidate.releases.push(() => pin.release()); scope.bytes += pin.bytes
      return file
    } catch (error) { pin.release(); throw error }
  }
  input(sessionId: string, run: CandidateRun, path: string): OfficeInput | undefined {
    const scope = [...this.scopes].find(item => item.sessionId === sessionId && item.run.owner === run.owner)
    if (scope === undefined) return undefined
    this.assert(scope)
    for (const candidate of scope.candidates.values()) for (const file of candidate.files) {
      if (canonical(file.snapshotPath) === canonical(path)) return { path: file.snapshotPath, expectedSha256: file.sha256 }
    }
    return undefined
  }
  isPrivatePath(path: string): boolean {
    const roots = [canonical(this.root), ...(existsSync(this.root) ? [canonical(realpathSync.native(this.root))] : [])]
    const paths = [canonical(path), ...(existsSync(path) ? [canonical(realpathSync.native(path))] : [])]
    return roots.some(root => paths.some(input => input === root || input.startsWith(root + sep)))
  }
  /** 只为冻结副本建立送图凭据；最终扩展结果确认后才算实际送达。 */
  async renderReceipt(sessionId: string, run: CandidateRun, callId: string, path: string, result: OfficeJobResult, imagePaths: string[], signal?: AbortSignal): Promise<{ candidateId: string; renderReceiptId: string } | undefined> {
    const scope = [...this.scopes].find(item => item.sessionId === sessionId && item.run.owner === run.owner)
    if (scope === undefined) return undefined
    this.assert(scope)
    const candidate = [...scope.candidates.values()].find(item => item.files.some(file => canonical(file.snapshotPath) === canonical(path)))
    if (candidate === undefined) return undefined
    if (result.executionIdentity !== undefined) candidate.identities.push(result.executionIdentity)
    const file = candidate.files.find(item => canonical(item.snapshotPath) === canonical(path))!
    return this.job(scope, async () => {
      const total = result.details?.totalPages
      if (candidate.reviewed || candidate.receipts.size >= 200) throw new Error('候选已审阅或送图凭据数量超限，请建立新候选')
      const infos = result.details?.pages as Array<{ relPath: string; page: number }> | undefined
      if (!Number.isInteger(total) || Number(total) < 1 || infos === undefined) throw new Error('候选页图缺少可信总页数/页身份，不能用于终审')
      const pages: number[] = [], images: OfficeOutputEvidence[] = []
      for (const path of imagePaths) {
        const output = result.files.find(item => item.path === path)!, matching = infos.filter(info => info.relPath === output.relPath)
        if (matching.length !== 1 || !Number.isInteger(matching[0].page) || matching[0].page < 1 || matching[0].page > Number(total)) throw new Error('候选页图身份缺失或冲突')
        pages.push(matching[0].page); images.push(await this.addEvidence(scope, candidate, path, 'page-image', signal))
      }
      const receipt: Receipt = { id: randomUUID(), callId, file, total: Number(total), pages, images, toolSettled: false, modelDelivered: false }
      candidate.receipts.set(receipt.id, receipt)
      this.pending.set(`${sessionId}/${callId}`, { scope, candidate, receipt })
      return { candidateId: candidate.id, renderReceiptId: receipt.id }
    })
  }
  review(sessionId: string, run: CandidateRun, callId: string, candidateId: string, receiptIds: string[], content: 'pass' | 'fail' | 'unverified', visual: 'pass' | 'fail' | 'unverified', note: string): CandidateCheck[] {
    const { scope, candidate } = this.lookup(sessionId, run, candidateId)
    if (candidate.reviewed) throw new Error('候选已提交审阅结论；修改或重新审阅请建立新候选')
    if (note.trim().length < 1 || note.length > 2000 || receiptIds.length > 200) throw new Error('审阅需给出有界的内容/视觉依据和页图凭据')
    if (visual === 'pass') for (const file of candidate.files) {
      const receipts = receiptIds.map(id => candidate.receipts.get(id)).filter((item): item is Receipt => item !== undefined && item.file === file && item.toolSettled && item.modelDelivered)
      const totals = new Set(receipts.map(receipt => receipt.total)), pages = new Set(receipts.flatMap(receipt => receipt.pages))
      const total = receipts.at(0)?.total
      if (totals.size !== 1 || total === undefined || pages.size !== total || Array.from({ length: total }, (_, index) => index + 1).some(page => !pages.has(page))) throw new Error('视觉通过需要当前候选每个文件的全部页图已实际送达；缺页、旧凭据或文本省图不能通过')
    }
    const checks = candidate.checks.map(check => check.name === 'content-review' || check.name === 'visual-review'
      ? { ...check, status: check.name === 'content-review' ? content : visual, reason: `模型审阅声明：${note}` } : check)
    this.pending.set(`${sessionId}/${callId}`, { scope, candidate, checks, note })
    return checks
  }
  async settle(sessionId: string, callId: string, successful: boolean, content: readonly Block[], normalization?: { autoResizeImages: boolean; resizeOptions?: ModelImageResizeOptions }): Promise<OfficePreviewEvent[]> {
    const key = `${sessionId}/${callId}`, pending = this.pending.get(key)
    this.pending.delete(key)
    if (pending === undefined || !successful) return []
    const { scope, candidate, receipt } = pending
    const events: OfficePreviewEvent[] = []
    this.assert(scope)
    if (receipt !== undefined) {
      await this.job(scope, async () => {
        const blocks = content.filter(block => block.type === 'image' && block.data !== undefined)
        if (blocks.length !== receipt.images.length || blocks.length === 0) return
        const delivered: OfficeOutputEvidence[] = []
        for (const [index, image] of receipt.images.entries()) {
          const bytes = Buffer.from(blocks[index].data!, 'base64'), sha256 = createHash('sha256').update(bytes).digest('hex')
          if (sha256 === image.sha256) { delivered.push(image); continue }
          // pi 的最终结果会按模型限制缩图；只接受同一公开算法的确定性派生，不能放行扩展换入的任意图。
          if (normalization?.autoResizeImages === false) return
          const original = await readFile(image.path, { signal: scope.controller.signal })
          if (createHash('sha256').update(original).digest('hex') !== image.sha256) throw new Error('候选页图在最终送达前已变化')
          const expected = await resizeImage(original, 'image/png', normalization?.resizeOptions)
          this.assert(scope)
          if (expected === null || expected.mimeType !== blocks[index].mimeType || createHash('sha256').update(Buffer.from(expected.data, 'base64')).digest('hex') !== sha256) return
          if (candidate.evidence.length >= 127 || candidate.evidence.reduce((n, file) => n + file.bytes, 0) + bytes.length > LIMITS.evidence || scope.bytes + bytes.length > LIMITS.perRunBytes || this.allScopes().reduce((n, item) => n + item.bytes, 0) + bytes.length > LIMITS.totalBytes) throw new Error('实际送达页图证据超出容量预算')
          const path = join(candidate.directory, `delivered-${receipt.id}-${index}.${expected.mimeType === 'image/png' ? 'png' : 'jpg'}`)
          await writeFile(path, bytes, { flag: 'wx' }); this.assert(scope)
          const evidence = { path, sha256, bytes: bytes.length, kind: 'delivered-page-image' }
          candidate.evidence.push(evidence); scope.bytes += bytes.length; delivered.push(evidence)
        }
        receipt.images = delivered; receipt.toolSettled = true
        if (receipt.file.previewChain !== undefined) {
          const event: OfficePreviewEvent = { version: 1, kind: 'delivered', candidateId: candidate.id,
            chain: receipt.file.previewChain, fileSha256: receipt.file.sha256, callId: receipt.callId, receiptId: receipt.id, total: receipt.total,
            images: delivered.map((image, index) => ({ sha256: image.sha256, page: receipt.pages[index] })) }
          this.previewHistory.applyEvent(sessionId, event); events.push(event)
        }
      })
      return events
    }
    if (pending.checks === undefined) return []
    await this.job(scope, async () => {
      const path = join(candidate.directory, 'review.json'), tmp = `${path}.tmp`
      const data = JSON.stringify({ candidateId: candidate.id, source: 'model-review', note: pending.note, checks: pending.checks, executionIdentities: candidate.identities, receipts: [...candidate.receipts.values()].filter(item => item.toolSettled && item.modelDelivered).map(item => ({ id: item.id, pages: item.pages, fileSha256: item.file.sha256, total: item.total, images: item.images.map(image => ({ sha256: image.sha256, bytes: image.bytes })) })) })
      await writeFile(tmp, data, { flag: 'wx' }); this.assert(scope); await rename(tmp, path)
      const sha256 = createHash('sha256').update(data).digest('hex'), bytes = Buffer.byteLength(data)
      if (candidate.evidence.reduce((n, file) => n + file.bytes, 0) + bytes > LIMITS.evidence || scope.bytes + bytes > LIMITS.perRunBytes || this.allScopes().reduce((n, item) => n + item.bytes, 0) + bytes > LIMITS.totalBytes) throw new Error('审阅证据超出容量预算')
      candidate.evidence.push({ path, sha256, bytes, kind: 'model-review' }); scope.bytes += bytes
      candidate.checks = pending.checks!; candidate.reviewed = true
      if (candidate.checks.find(check => check.name === 'visual-review')?.status === 'pass') {
        const event: OfficePreviewEvent = { version: 1, kind: 'reviewed', candidateId: candidate.id, reviewCallId: callId }
        this.previewHistory.applyEvent(sessionId, event); events.push(event)
      }
    })
    return events
  }
  /** 只提供当前活跃候选的冻结回执；新且已送达的同稿页并集可替代旧的过大未送达回执。 */
  undeliveredReceipts(sessionId: string): OfficeCandidateReceipt[] {
    const output: OfficeCandidateReceipt[] = []
    for (const scope of this.scopes) {
      if (scope.sessionId !== sessionId || scope.controller.signal.aborted || !this.isActive(scope.sessionId, scope.run)) continue
      for (const candidate of scope.candidates.values()) {
        if (candidate.reviewed) continue
        const receipts = [...candidate.receipts.values()]
        for (const [index, receipt] of receipts.entries()) {
          if (!receipt.toolSettled || receipt.modelDelivered) continue
          const covered = new Set(receipts.slice(index + 1).filter(newer => newer.toolSettled && newer.modelDelivered && newer.file === receipt.file && newer.file.sha256 === receipt.file.sha256 && newer.total === receipt.total).flatMap(newer => newer.pages))
          if (receipt.pages.every(page => covered.has(page))) continue
          output.push({ receiptId: receipt.id, candidateId: candidate.id, callId: receipt.callId, fileSha256: receipt.file.sha256,
            total: receipt.total, pages: [...receipt.pages], images: receipt.images.map((image, imageIndex) => ({ page: receipt.pages[imageIndex], sha256: image.sha256, base64Bytes: Math.ceil(image.bytes / 3) * 4 })) })
        }
      }
    }
    return output
  }
  /** 最终载荷核验与成功 assistant 落盘后调用；同步发布状态，保证首轮 office_review 即可读取。 */
  confirmModelDelivered(sessionId: string, receiptIds: readonly string[], assistantEntryId: string): OfficePreviewEvent[] {
    const wanted = new Set(receiptIds), events: OfficePreviewEvent[] = []
    for (const scope of this.scopes) {
      if (scope.sessionId !== sessionId || scope.controller.signal.aborted || !this.isActive(scope.sessionId, scope.run)) continue
      for (const candidate of scope.candidates.values()) {
        if (candidate.reviewed) continue
        for (const receipt of candidate.receipts.values()) {
          if (!wanted.has(receipt.id) || !receipt.toolSettled || receipt.modelDelivered) continue
          receipt.modelDelivered = true
          const event: OfficePreviewEvent = { version: 1, kind: 'model_delivered', candidateId: candidate.id, callId: receipt.callId, receiptId: receipt.id, assistantEntryId }
          this.previewHistory.applyEvent(sessionId, event); events.push(event)
        }
      }
    }
    return events
  }
  async resolve(sessionId: string, turnId: string, owner: object, path: string, signal: AbortSignal): Promise<OfficeOutputCandidate | undefined> {
    this.claimChildren(sessionId, { turnId, owner })
    const scope = [...this.scopes].find(item => item.sessionId === sessionId && item.run.owner === owner && item.run.turnId === turnId)
    if (scope === undefined) {
      if (this.isPrivatePath(path)) throw new Error('私有办公候选不属于当前回合，不能回落普通申报')
      return undefined
    }
    this.assert(scope)
    const candidate = [...scope.candidates.values()].reverse().find(item => item.files.some(file => canonical(file.path) === canonical(path) || canonical(file.snapshotPath) === canonical(path)))
    if (candidate === undefined) {
      if (this.isPrivatePath(path)) throw new Error('私有办公候选不属于当前回合，不能回落普通申报')
      if (scope.reclaimedUnverifiedPaths.has(canonical(path))) throw new Error('办公候选仍有失败/未验证项，不能认证交付；请检查后重建候选')
      return undefined
    }
    if (!candidate.reviewed || candidate.checks.some(check => check.required && check.status !== 'pass')) throw new Error('办公候选仍有失败/未验证项，不能认证交付；请检查后重建候选')
    for (const file of candidate.files) for (const target of new Set([file.path, file.snapshotPath])) {
      const actual = await fileDigest(target, file.bytes + 1, signal)
      if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) throw new Error('候选或原文件已变化，请重新建立终审候选')
    }
    this.assert(scope)
    return { candidateId: candidate.id, files: candidate.files, evidence: candidate.evidence, checks: candidate.checks,
      engine: { id: 'office-candidate-v1', version: createHash('sha256').update(JSON.stringify(candidate.identities)).digest('hex'),
        ...(candidate.identities.every(identity => identity.fontIdentity !== undefined) ? { fontIdentity: createHash('sha256').update(JSON.stringify(candidate.identities.map(identity => identity.fontIdentity))).digest('hex') } : {}) } }
  }
  hasRun(sessionId: string, owner: object): boolean { return [...this.scopes].some(scope => scope.sessionId === sessionId && scope.run.owner === owner) }
  async releaseRun(sessionId: string, owner: object): Promise<void> {
    const scopes = [...this.scopes].filter(scope => scope.sessionId === sessionId && scope.run.owner === owner)
    for (const scope of scopes) scope.controller.abort()
    await Promise.all(scopes.map(async scope => {
      await Promise.allSettled([...scope.jobs])
      clearTimeout(scope.expiry)
      for (const candidate of scope.candidates.values()) {
        candidate.releases.forEach(release => release())
        await rm(candidate.directory, { recursive: true, force: true })
      }
      for (const [key, pending] of this.pending) if (pending.scope === scope) this.pending.delete(key)
      this.scopes.delete(scope)
    }))
  }
  previewReplacements(sessionId: string) { return this.previewHistory.replacements(sessionId) }
  async releaseWaiting(sessionId: string): Promise<void> {
    const waiting = this.awaitingParent.get(sessionId) ?? []
    this.awaitingParent.delete(sessionId)
    for (const scope of waiting) { this.scopes.add(scope); await this.releaseRun(scope.sessionId, scope.run.owner) }
  }
  async releaseSession(sessionId: string): Promise<void> {
    this.previewHistory.release(sessionId)
    this.workspaceChains.delete(sessionId)
    await this.releaseWaiting(sessionId)
    await Promise.all([...this.children.values()].filter(child => child.parentSessionId === sessionId).map(child => this.releaseChild(child.childId, child.run, false)))
    await Promise.all([...this.scopes].filter(scope => scope.sessionId === sessionId).map(scope => this.releaseRun(sessionId, scope.run.owner)))
  }
  async dispose(): Promise<void> { this.disposed = true; await Promise.all([...new Set([...this.awaitingParent.keys(), ...[...this.scopes].map(scope => scope.sessionId)])].map(id => this.releaseSession(id))) }
}
