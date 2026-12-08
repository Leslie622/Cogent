/** 文件预览的私有域底线先于来源授权：宽工作区根和路径别名均不能覆盖 Host/桌面私有资料。 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { isSensitiveFilePath } from '../../../shared/files'
import { assertLocalPath, localRealpath } from '../../../node/local-path'
import type { FileSourceRoot } from './sources'

const canonical = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const within = (root: string, path: string): boolean => {
  const delta = relative(canonical(root), canonical(path))
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`))
}
export class FileAccessPolicy {
  private readonly privateRoots = new Set<string>()
  private readonly aliases: string[]
  constructor(privateRoots: readonly string[]) {
    this.aliases = privateRoots.map(root => resolve(root))
    this.aliases.forEach(root => this.privateRoots.add(canonical(root)))
  }
  assertAllowed = (path: string, managedRoots: readonly string[] = []): void => {
    assertLocalPath(path)
    // 例外只豁免包含该受管根的私有祖先（Host数据根），不能盖过受管根内部另一个私有域。
    const privatePath = [...this.privateRoots].some(root => within(root, path) &&
      !managedRoots.some(managed => canonical(root) !== canonical(managed) && within(root, managed) && within(managed, path)))
    if (isSensitiveFilePath(path) || privatePath) {
      throw new Error('文件位于应用私有目录或敏感位置，不能通过文件预览读取')
    }
  }
  async realPath(path: string, managedRoots: readonly FileSourceRoot[] = []): Promise<string> {
    // 明文私有/敏感路径在任何 I/O 前拒绝。真实私有根只由可信装配传入。
    managedRoots = managedRoots.filter(root => within(root.path, path))
    const paths = managedRoots.map(root => root.path)
    this.assertAllowed(path, paths)
    for (const root of this.aliases) {
      try { this.privateRoots.add(canonical(await localRealpath(root))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    // 受管例外先复核持久身份，再覆盖其真实位置；其他草稿、索引和敏感名称仍受私有域保护。
    const allowed = [...paths, ...await Promise.all(managedRoots.map(root => Promise.resolve(root.target())))]
    // 同时检查每次 readlink 的目标，在跟随指向私有域的链接前拒绝。
    return localRealpath(path, target => this.assertAllowed(target, allowed))
  }
}
