/** 目录能力由 Host 持久登记；路径仅作展示，草稿/回合归属不扩大工作区或写信任。 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertLocalPath, localRealpathSync } from '../../../node/local-path'
import { isDirectoryOwner, isDirectoryRef, type DirectoryOwner, type DirectoryRef } from '../../../shared/attachments'
import { directoryReference } from './directory-references'
import type { FileSourceRoot } from '../files/sources'

interface Grant {
  version: 1
  id: string
  path: string
  name: string
  realPath?: string
  owners: DirectoryOwner[]
  pendingDrafts: string[]
}
const sameOwner = (a: DirectoryOwner, b: DirectoryOwner): boolean => a.kind === 'draft' ?
  b.kind === 'draft' && a.draftId === b.draftId : b.kind === 'session' && a.sessionId === b.sessionId && a.turnId === b.turnId
const canonical = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path

export class DirectoryGrants {
  private readonly root: string
  private readonly claims: string
  constructor(root: string, private readonly sessionExists?: (id: string) => boolean,
    private readonly submitted?: (sessionId: string, turnId: string) => readonly string[] | undefined) {
    this.root = join(root, 'attachments', 'v1', 'directory-grants')
    this.claims = join(this.root, 'claims')
    mkdirSync(this.claims, { recursive: true })
  }

  private path(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('文件夹引用 id 不合法')
    return join(this.root, `${id}.json`)
  }
  private read(id: string): Grant {
    const raw: unknown = JSON.parse(readFileSync(this.path(id), 'utf8'))
    const p = raw as Partial<Grant> | null
    if (!p || p.version !== 1 || p.id !== id || typeof p.path !== 'string' || typeof p.name !== 'string' ||
        (p.realPath !== undefined && typeof p.realPath !== 'string') || !Array.isArray(p.owners) || !p.owners.every(isDirectoryOwner) ||
        !Array.isArray(p.pendingDrafts) || !p.pendingDrafts.every(value => typeof value === 'string')) throw new Error('文件夹授权记录损坏')
    assertLocalPath(p.path)
    if (p.realPath !== undefined) assertLocalPath(p.realPath)
    return p as Grant
  }
  private all(): Grant[] { return readdirSync(this.root).filter(name => name.endsWith('.json')).map(name => this.read(name.slice(0, -5))) }
  private write(grant: Grant): void {
    this.atomic(this.path(grant.id), grant)
  }
  private atomic(path: string, value: unknown): void {
    const temp = `${path}.${randomUUID()}.tmp`
    try { writeFileSync(temp, JSON.stringify(value)); renameSync(temp, path) }
    finally { rmSync(temp, { force: true }) }
  }
  private claimPath(owner: Extract<DirectoryOwner, { kind: 'session' }>): string {
    if (!isDirectoryOwner(owner)) throw new Error('目录回合身份不合法')
    return join(this.claims, `${owner.sessionId}.${owner.turnId}.json`)
  }
  private claimIds(owner: Extract<DirectoryOwner, { kind: 'session' }>): string[] {
    const path = this.claimPath(owner)
    if (!existsSync(path)) return [...(this.submitted?.(owner.sessionId, owner.turnId) ?? [])]
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const p = raw as { version?: unknown; owner?: unknown; ids?: unknown } | null
    if (!p || p.version !== 1 || !isDirectoryOwner(p.owner) || !sameOwner(p.owner, owner) ||
        !Array.isArray(p.ids) || !p.ids.every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id))) throw new Error('目录回合认领记录损坏')
    return p.ids as string[]
  }
  private ref(grant: Grant, owner: DirectoryOwner): DirectoryRef {
    return { kind: 'directory', id: grant.id, owner, name: grant.name, path: grant.path }
  }
  private removeOwner(grant: Grant, owner: DirectoryOwner): void {
    const owners = grant.owners.filter(candidate => !sameOwner(candidate, owner))
    if (owners.length === grant.owners.length) return
    if (owners.length === 0) { rmSync(this.path(grant.id), { force: true }); return }
    this.write({ ...grant, owners, pendingDrafts: owner.kind === 'draft' ? grant.pendingDrafts.filter(id => id !== owner.draftId) : grant.pendingDrafts })
  }
  private owned(id: string, owner: DirectoryOwner): Grant {
    if (!isDirectoryOwner(owner)) throw new Error('文件夹引用归属不合法')
    if (owner.kind === 'session' && this.sessionExists !== undefined && !this.sessionExists(owner.sessionId)) throw new Error('目录引用的会话已删除或不存在')
    const grant = this.read(id)
    if (!grant.owners.some(candidate => sameOwner(candidate, owner))) throw new Error('文件夹引用不属于该草稿或回合')
    if (owner.kind === 'session' && !this.claimIds(owner).includes(id)) throw new Error('目录回合认领尚未提交')
    return grant
  }
  /** 只接 main 原生选择；先落能力记录再回包，导航/重启前的已选目录可恢复。 */
  register(draftId: string, path: string, expectedRealPath?: string): DirectoryRef {
    const owner: DirectoryOwner = { kind: 'draft', draftId }
    if (!isDirectoryOwner(owner)) throw new Error('草稿 id 不合法')
    const ref = directoryReference(path), realPath = localRealpathSync(path)
    if (expectedRealPath !== undefined && canonical(realPath) !== canonical(expectedRealPath)) throw new Error('文件夹在选择后已变化，请重新选择')
    const grant: Grant = { version: 1, id: randomUUID(), path: ref.path, name: ref.name, realPath, owners: [owner], pendingDrafts: [draftId] }
    this.write(grant)
    return this.ref(grant, owner)
  }
  /** 只由 Host 读取的旧 manifest / 真实转录迁移；renderer 载荷不得调用此入口。 */
  restore(owner: DirectoryOwner, refs: DirectoryRef[]): DirectoryRef[] {
    if (!isDirectoryOwner(owner)) throw new Error('文件夹引用归属不合法')
    const restored = refs.map(ref => {
      if (ref.id !== undefined) return { ...ref, owner }
      // 旧资料中的远程/设备路径继续可见，但不生成任何可用能力或触及该路径。
      try { assertLocalPath(ref.path) } catch { return ref }
      const path = resolve(ref.path)
      const existing = this.all().find(grant => grant.path === path && grant.owners.some(candidate => sameOwner(candidate, owner)))
      if (existing) return this.ref(existing, owner)
      // 旧记录没有真实位置快照。仅按磁盘真源登记，首次受控复查时固定真实位置。
      const grant: Grant = { version: 1, id: randomUUID(), path, name: ref.name, owners: [owner], pendingDrafts: [] }
      this.write(grant)
      return this.ref(grant, owner)
    })
    if (owner.kind === 'session') {
      // 只接受真转录恢复的、实际具有此 owner 的记录；不会把仅改展示 owner 的 id 转授。
      const ids = restored.filter(ref => {
        if (ref.id === undefined) return false
        try { return this.read(ref.id).owners.some(candidate => sameOwner(candidate, owner)) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
      }).map(ref => ref.id!)
      const previous = this.claimIds(owner)
      if (ids.some(id => !previous.includes(id))) this.atomic(this.claimPath(owner), { version: 1, owner, ids: [...new Set([...previous, ...ids])] })
    }
    return restored
  }
  pending(draftId: string): DirectoryRef[] {
    const owner: DirectoryOwner = { kind: 'draft', draftId }
    return this.all().filter(grant => grant.pendingDrafts.includes(draftId) && grant.owners.some(candidate => sameOwner(candidate, owner))).map(grant => this.ref(grant, owner))
  }
  /** 不读目录；缺失/移动时仍可保存错误卡，元数据从登记表重建。 */
  prepare(draftId: string, refs: DirectoryRef[]): DirectoryRef[] {
    const owner: DirectoryOwner = { kind: 'draft', draftId }
    return refs.map(ref => {
      if (!isDirectoryRef(ref) || ref.id === undefined || !ref.owner || !sameOwner(ref.owner, owner)) throw new Error('文件夹引用没有该草稿的选择授权')
      return this.ref(this.owned(ref.id, owner), owner)
    })
  }
  acknowledge(draftId: string, refs: DirectoryRef[]): void {
    for (const ref of refs) {
      const grant = this.owned(ref.id!, { kind: 'draft', draftId })
      if (!grant.pendingDrafts.includes(draftId)) continue
      grant.pendingDrafts = grant.pendingDrafts.filter(id => id !== draftId); this.write(grant)
    }
  }
  resolve(id: string, owner: DirectoryOwner): DirectoryRef {
    const grant = this.owned(id, owner), real = localRealpathSync(grant.path)
    if (grant.realPath !== undefined && canonical(real) !== canonical(grant.realPath)) throw new Error('文件夹的真实位置已变化，请重新选择')
    if (!statSync(real).isDirectory()) throw new Error('路径已不是文件夹')
    if (grant.realPath === undefined) { grant.realPath = real; this.write(grant) }
    return this.ref(grant, owner)
  }
  target(id: string, owner: DirectoryOwner): string {
    this.resolve(id, owner)
    return this.owned(id, owner).realPath!
  }
  /** 只按登记表提供预览根；损坏/已撤销的单个引用不妨碍同会话其它合法来源。 */
  fileRoots(refs: DirectoryRef[]): FileSourceRoot[] {
    return refs.flatMap(ref => {
      if (ref.id === undefined || ref.owner === undefined) return []
      try {
        const grant = this.owned(ref.id, ref.owner), id = ref.id, owner = ref.owner
        return [{ path: grant.path, kind: 'directory' as const, target: () => this.target(id, owner) }]
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error instanceof Error && /不属于|认领尚未提交|已删除或不存在/.test(error.message))) return []
        throw error
      }
    })
  }
  /** 所有同步业务校验通过后认领；忽略 renderer 的 path/name，只使用登记记录。 */
  claim(draftId: string, refs: DirectoryRef[], sessionId: string, turnId: string): DirectoryRef[] {
    const owner: Extract<DirectoryOwner, { kind: 'session' }> = { kind: 'session', sessionId, turnId }
    const claimed = this.stageClaim(draftId, refs, sessionId, turnId)
    // 前面的 owner 记录只在确认点发布后可用。
    this.atomic(this.claimPath(owner), { version: 1, owner, ids: claimed.map(ref => ref.id!) })
    return claimed
  }
  stageClaim(draftId: string, refs: DirectoryRef[], sessionId: string, turnId: string): DirectoryRef[] {
    const prepared = this.prepare(draftId, refs)
    prepared.forEach(ref => this.resolve(ref.id!, { kind: 'draft', draftId }))
    const owner: DirectoryOwner = { kind: 'session', sessionId, turnId }
    if (!isDirectoryOwner(owner)) throw new Error('目录回合身份不合法')
    if (this.claimIds(owner).length > 0) throw new Error('该回合目录认领已提交，不能复用 inputId')
    return prepared.map(ref => {
      const grant = this.owned(ref.id!, { kind: 'draft', draftId })
      if (!grant.owners.some(candidate => sameOwner(candidate, owner))) { grant.owners.push(owner); this.write(grant) }
      return this.ref(grant, owner)
    })
  }
  discardStagedClaim(refs: DirectoryRef[], sessionId: string, turnId: string): void {
    const owner = { kind: 'session' as const, sessionId, turnId }
    const committed = this.claimIds(owner)
    for (const ref of refs) if (ref.id !== undefined && !committed.includes(ref.id)) this.removeOwner(this.read(ref.id), owner)
  }
  pruneUncommitted(): void {
    for (const name of readdirSync(this.root)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue
      try {
        const grant = this.read(name.slice(0, -5))
        const owners = grant.owners.filter(owner => owner.kind === 'draft' || this.claimIds(owner).includes(grant.id))
        if (owners.length === grant.owners.length) continue
        if (owners.length === 0) rmSync(this.path(grant.id), { force: true })
        else this.write({ ...grant, owners })
      } catch (error) { process.stderr.write(`[host] 目录认领保留待核对（${name}）：${error instanceof Error ? error.message : String(error)}\n`) }
    }
  }

  restoreToDraft<T>(refs: DirectoryRef[], source: Extract<DirectoryOwner, { kind: 'session' }>, draftId: string,
    commit: (restored: DirectoryRef[]) => T): T {
    const owner = { kind: 'draft' as const, draftId }
    if (!isDirectoryOwner(owner)) throw new Error('草稿 id 不合法')
    const added = new Set<string>()
    try {
      const restored = this.restore(source, refs).map(ref => {
        if (ref.id === undefined) return ref
        const grant = this.owned(ref.id, source)
        if (!grant.owners.some(candidate => sameOwner(candidate, owner))) {
          this.write({ ...grant, owners: [...grant.owners, owner], pendingDrafts: [...grant.pendingDrafts, draftId] })
          added.add(grant.id)
        }
        return this.ref(grant, owner)
      })
      return commit(restored)
    } catch (error) {
      for (const id of added) {
        try { this.release(id, draftId) }
        catch (cleanupError) { process.stderr.write(`[host] 回退目录登记清理失败：${String(cleanupError)}\n`) }
      }
      throw error
    }
  }
  release(id: string, draftId: string): void {
    const owner: DirectoryOwner = { kind: 'draft', draftId }
    if (!isDirectoryOwner(owner)) throw new Error('草稿 id 不合法')
    let grant: Grant
    try { grant = this.read(id) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    this.removeOwner(grant, owner)
  }
  releaseSession(sessionId: string): void {
    const owner: DirectoryOwner = { kind: 'session', sessionId, turnId: 'validation' }
    if (!isDirectoryOwner(owner)) throw new Error('会话身份不合法')
    for (const name of readdirSync(this.claims)) if (name.startsWith(`${sessionId}.`) && name.endsWith('.json')) rmSync(join(this.claims, name))
    for (const grant of this.all()) {
      const owners = grant.owners.filter(owner => owner.kind !== 'session' || owner.sessionId !== sessionId)
      if (owners.length === grant.owners.length) continue
      grant.owners = owners
      if (owners.length === 0) rmSync(this.path(grant.id)); else this.write(grant)
    }
  }
}
