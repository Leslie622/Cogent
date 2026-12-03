/** 文件域的纯合同；路径来源属于用户回合，fileId 只在本次 Host 服务内有效。 */
export type {
  FileAction,
  FileActionRequest,
  FileContext,
  FileDescriptor,
  FileHandle,
  FileInternalMethods,
  FileKind,
  FileLocation,
  FileMethods,
  FileRead,
  FileReference,
  ParsedFile
} from '../protocol/domains'

export const SHELL_FILE_METHODS = [
  'files.resolve',
  'files.readText',
  'files.readChunk',
  'files.parseDocument',
  'files.cancel'
] as const

export const FILE_LIMITS = {
  chunk: 256 * 1024,
  text: 20 * 1024 * 1024,
  image: 20 * 1024 * 1024,
  pixels: 40_000_000,
  binary: 100 * 1024 * 1024
} as const

/** 文件预览的敏感名称底线；工作区、正文或工具引用不能覆盖。不是内容扫描器。 */
export const SENSITIVE_FILE_PART = /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env(?:\..*)?|(?:credentials|mcp-credentials|mcp-access|auth|tokens|secrets)\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)$|\.(?:pem|key|p12|pfx|ppk)$/i
export function isSensitiveFilePath(path: string): boolean {
  return path.split(/[\\/]/).some(part => SENSITIVE_FILE_PART.test(part))
}
