/** main 是文件选择授权的单写者；renderer 布局只能存 grant ID，不能用路径自签权限。 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { storageRoot, writeFileAtomic } from '../storage-root'
import { desktopInstance, instanceDisposer } from '../application/context'
import type { FileViewRoot } from '../../../shared/file-views'
import { assertLocalPath, localRealpath } from '../../../node/local-path'
interface Grant { id: string; path: string; realPath: string; kind: 'file' | 'directory' }
export class FileViewGrants {
  private loaded = false
  private grants = new Map<string, Grant>()
  constructor(private root: string) {}
  private load(): void {
    if (this.loaded) return
    const path = join(this.root, 'file-view-grants.json')
    const next = new Map<string, Grant>()
    if (existsSync(path)) {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (raw === null || typeof raw !== 'object' || (raw as { version?: unknown }).version !== 1 || !Array.isArray((raw as { grants?: unknown }).grants)) throw new Error('文件授权存储损坏，未自动重置')
      for (const value of (raw as { grants: unknown[] }).grants) {
        if (value === null || typeof value !== 'object') throw new Error('文件授权记录损坏')
        const grant = value as Grant
        if (typeof grant.id !== 'string' || grant.id.length === 0 || typeof grant.path !== 'string' || !isAbsolute(grant.path) || typeof grant.realPath !== 'string' || !isAbsolute(grant.realPath) || !['file', 'directory'].includes(grant.kind) || next.has(grant.id)) throw new Error('文件授权记录损坏')
        next.set(grant.id, grant)
      }
    }
    this.grants = next; this.loaded = true
  }
  async add(path: string, assertActive: () => void = () => {}): Promise<string> {
    assertLocalPath(path)
    this.load()
    const full = resolve(path); const realPath = await localRealpath(full); const info = await stat(realPath)
    assertActive()
    if (!info.isDirectory() && !info.isFile()) throw new Error('只能选择普通文件或目录')
    const existing = [...this.grants.values()].find((grant) => grant.path === full && grant.realPath === realPath)
    if (existing !== undefined) return existing.id
    const grant: Grant = { id: randomUUID(), path: full, realPath, kind: info.isDirectory() ? 'directory' : 'file' }
    const next = new Map(this.grants); next.set(grant.id, grant)
    mkdirSync(this.root, { recursive: true })
    writeFileAtomic(join(this.root, 'file-view-grants.json'), JSON.stringify({ version: 1, grants: [...next.values()] }, null, 2))
    this.grants = next
    return grant.id
  }
  private async resolveGrantRoot(id: string): Promise<FileViewRoot> {
    const grant = this.grants.get(id)
    if (grant === undefined) throw new Error('文件授权不存在，请重新选择')
    if (await localRealpath(grant.path) !== grant.realPath) throw new Error('文件授权目标已变化，请重新选择')
    const info = await stat(grant.realPath)
    if (!(grant.kind === 'directory' ? info.isDirectory() : info.isFile())) throw new Error('文件授权类型已变化，请重新选择')
    return { id: grant.id, grantId: grant.id, path: grant.path, name: basename(grant.path) || grant.path, kind: grant.kind }
  }

  async roots(ids: string[], options?: { omitUnavailable: boolean }): Promise<FileViewRoot[]> {
    this.load()
    const pending = [...new Set(ids)].map(id => this.resolveGrantRoot(id))
    if (!options?.omitUnavailable) return Promise.all(pending)
    // 原生重选可以建立可用的上下文。失效的旧授权留在存储中，只有通过复核的根进入 Host。
    return (await Promise.allSettled(pending)).flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
  }

  /** 判断候选文件路径是否命中已存在的有效文件/目录授权（符号链接解析后做真实边界检查）。 */
  async containsPath(candidatePath: string): Promise<boolean> {
    if (!isAbsolute(candidatePath)) return false
    this.load()
    let targetReal: string
    try { targetReal = await localRealpath(resolve(candidatePath)) }
    catch { return false }
    const normalize = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p
    const normTarget = normalize(targetReal)
    const valid = await this.roots([...this.grants.keys()], { omitUnavailable: true })
    for (const root of valid) {
      const grant = this.grants.get(root.id)
      if (!grant) continue
      const normRoot = normalize(grant.realPath)
      if (grant.kind === 'file') {
        if (normTarget === normRoot) return true
      } else {
        const rel = relative(normRoot, normTarget)
        if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return true
      }
    }
    return false
  }
}

const sharedByRoot = new Map<string, FileViewGrants>()

/** 按存储根共享授权表，保证文件视图授权变更对浏览器上传鉴权即时可见，并在插件实例销毁时释放。 */
export function sharedFileViewGrants(root = storageRoot()): FileViewGrants {
  let instance = sharedByRoot.get(root)
  if (!instance) {
    instance = new FileViewGrants(root)
    sharedByRoot.set(root, instance)
    if (desktopInstance() !== undefined) {
      const created = instance
      instanceDisposer(() => { if (sharedByRoot.get(root) === created) sharedByRoot.delete(root) })
    }
  }
  return instance
}
