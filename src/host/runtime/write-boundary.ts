/**
 * 写类工具的工作区根内判定。pi 内置 write/edit 不限路径，本判定不决定放拦
 *（auto/autonomous 完全放行、ask 越界弹面板可手许 —— 人是最终裁决者），
 * 只决定 ask 是否可吃「始终允许」规则：**规则 = 根内信任记忆，永不覆盖
 * 越界写**（审批面板对越界请求隐藏「始终允许此工作区」）。
 *
 * 相对路径按工具工作目录解析，目录比较使用 Node 的平台路径语义。
 */
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { resolveToolFilePathForOperation } from './files/paths'

/** 规则位置的词法口径；旧盘路径只按此比较，绝不在加载时跟随后来被替换的链接。 */
export function normalizeApprovalPath(input: string): string | undefined {
  if (input.includes('\0') || !isAbsolute(input)) return undefined
  let path = input
  if (process.platform === 'win32') {
    path = path.replaceAll('/', '\\')
    // 仅接受扩展命名空间中的本地盘符路径；设备与网络命名空间不属于持久工作区许可。
    if (/^\\\\\?\\[a-z]:\\/i.test(path)) path = path.slice(4)
    if (!/^[a-z]:\\/i.test(path)) return undefined
    if (path.slice(3).split('\\').some(part => part !== '' && part !== '.' && part !== '..' &&
      (/[. ]$|[<>:"|?*\x00-\x1f]/.test(part) || /^(?:con|prn|aux|nul|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))) return undefined
  }
  const normalized = normalize(path)
  const withoutTrailing = dirname(normalized) === normalized || !normalized.endsWith(sep) ? normalized : normalized.slice(0, -1)
  return process.platform === 'win32' ? withoutTrailing.toLowerCase() : withoutTrailing
}

/** 已存在的真实根；与目标使用同一 Windows/真实路径口径，错误表示不能记忆授权。 */
export function approvalRootIdentity(root: string): string | undefined {
  const path = normalizeApprovalPath(root)
  if (path === undefined) return undefined
  try {
    const real = realpathSync.native(path)
    return statSync(real).isDirectory() ? normalizeApprovalPath(real) : undefined
  } catch { return undefined }
}

/** 新文件逐级向上寻找真实祖先；悬空链接、非目录祖先或不可访问节点都不能当作新目录。 */
export function approvalTargetIdentity(input: string, cwd: string, toolName = 'write'): string | undefined {
  try {
    let path = normalizeApprovalPath(resolveToolFilePathForOperation(toolName, input, { cwd, platform: process.platform }))
    if (path === undefined) return undefined
    const missing: string[] = []
    for (;;) {
      let info
      try { info = lstatSync(path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
        const parent = dirname(path)
        if (parent === path) return undefined
        missing.unshift(basename(path)); path = parent
        continue
      }
      const real = realpathSync.native(path)
      if (missing.length > 0 && !statSync(real).isDirectory()) return undefined
      // lstat 先发现悬空链接，再由 realpath 报错；不把它当成尚未创建的目录向上跳过。
      if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) return undefined
      return normalizeApprovalPath(join(real, ...missing))
    }
  } catch { return undefined }
}

/**
 * 返回实际包含目标的工作区原根字符串，供会话合同使用；持久许可另存真实位置。
 */
export function matchingWriteRoots(input: string, cwd: string, roots: string[], toolName = 'write'): string[] {
  const absolute = approvalTargetIdentity(input, cwd, toolName)
  if (absolute === undefined) return []
  return roots.filter((root) => {
    const realRoot = approvalRootIdentity(root)
    if (realRoot === undefined) return false
    const inside = relative(realRoot, absolute)
    return !isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)
  })
}
