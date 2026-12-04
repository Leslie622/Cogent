/** 目标文件相对某个根的路径；只做词法计算，不碰文件系统。 */
export function relativePathWithin(root: string, target: string): string | null {
  if (root === '' || target === '') return null
  // Windows 盘符/UNC 忽略大小写；其余按 POSIX 逐段精确比较。
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(root) || /^[A-Za-z]:[\\/]|^\\\\/.test(target)
  const parts = (value: string): string[] => value.replaceAll('\\', '/').split('/').filter(part => part !== '')
  const same = (left: string, right: string): boolean => windows ? left.toLowerCase() === right.toLowerCase() : left === right
  const rootParts = parts(root)
  const targetParts = parts(target)
  if (rootParts.length === 0 || targetParts.length <= rootParts.length) return null
  for (let index = 0; index < rootParts.length; index += 1)
    if (!same(rootParts[index], targetParts[index])) return null
  return targetParts.slice(rootParts.length).join('/')
}
