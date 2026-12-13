/** main只按当前原件和原生选择求值授权；每个资源仍需Host在登记与读取时复核真实路径。 */
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { app } from 'electron'
import { fileViewPreviewSensitivePath, type FileViewPreviewPolicy } from '../../../shared/file-views'
import { storageRoot } from '../storage-root'
import { desktopInstance } from '../application/context'
function within(root: string, target: string): boolean {
  const part = relative(root, target)
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep))
}

export async function createPreviewPolicy(htmlPath: string, selectedRoot?: string, managedRoot?: FileViewPreviewPolicy['managedRoot']): Promise<{ path: string; entryPath: string; policy: FileViewPreviewPolicy }> {
  const path = await realpath(htmlPath)
  const rootPath = selectedRoot === undefined ? dirname(path) : resolve(selectedRoot)
  const realPath = await realpath(rootPath)
  if (!(await stat(realPath)).isDirectory() || realPath === parse(realPath).root) throw new Error('网页资源目录必须是普通目录，不能选择文件系统根目录')
  const [hostRoot, userData] = await Promise.all([storageRoot(), desktopInstance()?.desktopUserData ?? app.getPath('userData')].map(root => realpath(root)))
  // 只豁免 Host 从父 lease 签入的精确根；根内隐藏/敏感段与其他私有根仍拒绝，所选目录不能向父级扩大。
  if (managedRoot !== undefined && (await realpath(managedRoot.path) !== managedRoot.realPath ||
    !within(hostRoot, managedRoot.realPath) || !within(managedRoot.realPath, path) || !within(managedRoot.realPath, realPath))) {
    throw new Error('网页受管目录身份已变化或所选目录越界')
  }
  const blockedRoots = managedRoot === undefined ? [hostRoot, userData] : [userData]
  if (blockedRoots.some(root => within(root, realPath) || within(root, path))) throw new Error('应用数据目录不能作为网页资源目录')
  const sensitive = (path: string): boolean => fileViewPreviewSensitivePath(managedRoot === undefined ? path : relative(managedRoot.realPath, path))
  // 显式选择的别名不能利用受管根抹去另一条隐藏祖先路径。
  const rootBase = managedRoot === undefined ? undefined : [managedRoot.path, managedRoot.realPath].find(base => within(base, rootPath))
  const rootSensitive = fileViewPreviewSensitivePath(rootBase === undefined ? rootPath : relative(rootBase, rootPath))
  if (sensitive(realPath) || sensitive(path) || rootSensitive) throw new Error('敏感目录不能作为网页资源目录')
  if (!within(realPath, path)) throw new Error('所选资源目录必须包含当前HTML文件')
  const policy: FileViewPreviewPolicy = { root: { path: rootPath, realPath }, blockedRoots, ...(managedRoot === undefined ? {} : { managedRoot }) }
  const entryPath = relative(realPath, path).split(sep).join('/')
  await checkPreviewResource(policy, entryPath)
  return { path, entryPath, policy }
}

export async function checkPreviewResource(policy: FileViewPreviewPolicy, relativePath: string): Promise<string> {
  const target = resolve(policy.root.realPath, relativePath)
  const managed = policy.managedRoot
  if (managed !== undefined && (await realpath(managed.path) !== managed.realPath || !within(managed.realPath, policy.root.realPath))) throw new Error('网页受管目录身份已变化或所选目录越界')
  if (await realpath(policy.root.path) !== policy.root.realPath || !within(policy.root.realPath, target)) throw new Error('网页资源根已变化或路径越界')
  const actual = await realpath(target)
  const sensitive = (path: string): boolean => fileViewPreviewSensitivePath(managed === undefined ? path : relative(managed.realPath, path))
  if (!within(policy.root.realPath, actual) || policy.blockedRoots.some(root => within(root, actual)) || sensitive(actual) || sensitive(target)) throw new Error('网页资源位于受保护目录或敏感文件')
  return actual
}
