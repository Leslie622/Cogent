/** 文件来源授权：词法来源先于 I/O，真实根随后复核；句柄不替代仍有效的消息/目录来源。 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { localRealpath } from '../../../node/local-path'
import type { FileSource, FileSourceRoot } from './sources'

export const canonicalFilePath = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export const sameFilePath = (a: string, b: string): boolean => canonicalFilePath(a) === canonicalFilePath(b)
export function withinFileRoot(root: string, path: string): boolean {
  const part = relative(canonicalFilePath(root), canonicalFilePath(path))
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`))
}
export interface FileAuthorization { check: (real: string) => Promise<void> }

export class FileAuthority {
  private readonly snapshots = new Map<string, Promise<string>>()
  constructor(private readonly origin: (owner: string, turnId?: string) => FileSource) {}
  private snapshot(owner: string, path: string): Promise<string> {
    const key = owner + '/' + canonicalFilePath(path)
    let pending = this.snapshots.get(key)
    if (pending === undefined) {
      pending = localRealpath(path).catch(error => { this.snapshots.delete(key); throw error })
      this.snapshots.set(key, pending)
    }
    return pending
  }
  private evidence(owner: string, path: string, turnId?: string): { exact: boolean; roots: FileSourceRoot[]; reference?: FileSource['reference'] } {
    const source = this.origin(owner, turnId)
    const exact = source.explicitTargets?.some(target => sameFilePath(target, path)) === true ||
      source.references?.some(ref => (turnId === undefined || ref.turnId === turnId) && sameFilePath(ref.path, path)) === true
    const roots = source.roots ?? source.context.roots.map(root => ({ path: root, kind: 'directory' as const, target: () => this.snapshot(owner, root) }))
    return { exact, roots: roots.filter(root => root.kind === 'file' ? sameFilePath(root.path, path) : withinFileRoot(root.path, path)), reference: source.reference }
  }
  async select(owner: string, path: string, turnId?: string): Promise<FileAuthorization | undefined> {
    const evidence = this.evidence(owner, path, turnId)
    if (!evidence.exact && evidence.roots.length === 0 && await evidence.reference?.(path) !== true) return undefined
    return { check: real => this.check(owner, path, real, turnId) }
  }
  private async check(owner: string, path: string, real: string, turnId?: string): Promise<void> {
    const evidence = this.evidence(owner, path, turnId)
    if (evidence.exact) return
    let failure: Error | undefined
    for (const root of evidence.roots) {
      try {
        const expected = await root.target(), current = await localRealpath(root.path)
        if (!sameFilePath(expected, current)) throw new Error('授权根的真实位置已变化，请重新选择')
        if (root.kind === 'file' ? !sameFilePath(expected, real) : !withinFileRoot(expected, real)) throw new Error('符号链接超出授权根')
        const latest = this.evidence(owner, path, turnId)
        if (!latest.exact && !latest.roots.some(candidate => sameFilePath(candidate.path, root.path))) throw new Error('文件来源授权已撤销')
        return
      } catch (error) { failure = error instanceof Error ? error : new Error(String(error)) }
    }
    if (await evidence.reference?.(path) === true) return
    if (failure !== undefined) throw failure
    throw new Error('文件不在已授权工作区、目录或真实消息引用中')
  }
  release(owner: string): void {
    for (const key of this.snapshots.keys()) if (key.startsWith(owner + '/')) this.snapshots.delete(key)
  }
}
