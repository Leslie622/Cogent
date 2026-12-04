/** 系统文件关联应用的平台无关合同：不透明 id、去重排序与图标校验，供各平台适配器复用。 */
import { createHash } from 'node:crypto'
import { normalize, win32 } from 'node:path'
import type { FileApplicationInfo } from '../../shared/file-view-methods'

/**
 * 平台原生查询出的一条候选。`key` 是该平台真正的启动身份：
 * Windows 是 handler 名（exe 或 ProgID），Linux 是 desktop entry 文件路径，macOS 是 .app 路径。
 * 它只留在 main，renderer 只拿 `applicationId(key)` 的摘要。
 */
export interface NativeFileApplication {
  key: string
  name: string
  isDefault: boolean
  /** Windows 在原生查询里批量提取；其他平台由 main 用系统图标能力补齐。 */
  iconDataUrl?: string | null
  /** Linux/macOS 的图标路径（文件或 bundle）；Windows 在原生查询里直接返回 data URL。 */
  iconPath?: string | null
  /** 应用安装身份（bundle id / desktop id / 可执行文件规范路径），用于同应用多副本去重。 */
  identity?: string
  /** 同身份多副本时优先较新版本。 */
  version?: string
  /** Linux 缺少 GIO 时的降级标记：只能交给系统默认启动器。 */
  launchKind?: 'system-default'
}

export interface FileApplicationAdapter {
  /** 查询失败应抛错，由服务层降级为空列表；不要把系统错误翻译成"没有应用"。 */
  query(path: string, options?: { includeIcons?: boolean }): Promise<NativeFileApplication[]>
  open(application: NativeFileApplication, path: string): Promise<void>
}

export const FILE_APPLICATION_LIMIT = 32
const MAX_ICON_DATA_URL = 90_000
const MAX_ICON_BYTES = 64 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ICON_PREFIX = 'data:image/png;base64,'
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** Windows 盘符/UNC 按 win32 规范化并忽略大小写；其余平台按 POSIX 规范化。 */
export function normalizeApplicationKey(key: string): string {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(key) ? win32.normalize(key).toLowerCase() : normalize(key)
}

/** 公开 id 只含摘要：应用被卸载或关联变化时，打开会重新枚举而匹配不到同一 id。 */
export function applicationId(key: string): string {
  return `file-app:${createHash('sha256').update(normalizeApplicationKey(key)).digest('hex')}`
}

export function isApplicationId(value: unknown): value is string {
  return typeof value === 'string' && /^file-app:[0-9a-f]{64}$/.test(value)
}

/** 只接受完整 PNG data URL：长度、base64 字符集、PNG 头逐项检查后才交给 renderer。 */
export function validIconDataUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ICON_DATA_URL) return null
  if (!value.startsWith(ICON_PREFIX)) return null
  const payload = value.slice(ICON_PREFIX.length)
  if (!BASE64.test(payload)) return null
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return null
  return bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ? value : null
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 || trimmed.length > max || trimmed.includes('\0') ? null : trimmed
}

/** 子进程输出不可信：逐字段校验后再参与去重与排序。 */
export function sanitizeApplications(raw: unknown): NativeFileApplication[] {
  if (!Array.isArray(raw)) return []
  const result: NativeFileApplication[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    const key = text(value.key, 32768)
    const name = text(value.name, 512)
    if (key === null || name === null) continue
    const application: NativeFileApplication = { key, name, isDefault: value.isDefault === true }
    const identity = text(value.identity, 1024)
    if (identity !== null) application.identity = identity
    const version = text(value.version, 128)
    if (version !== null) application.version = version
    const iconPath = text(value.iconPath, 32768)
    if (iconPath !== null) application.iconPath = iconPath
    const icon = validIconDataUrl(value.iconDataUrl)
    if (icon !== null) application.iconDataUrl = icon
    if (value.launchKind === 'system-default') application.launchKind = 'system-default'
    result.push(application)
  }
  return result
}

function applicationIdentity(application: NativeFileApplication): string {
  return application.identity?.trim() || `path:${normalizeApplicationKey(application.key)}`
}

/** 标准安装位置优先，避免同一应用的用户级安装副本排在系统安装之前。 */
function installationRank(key: string): number {
  const path = key.replaceAll('\\', '/').toLowerCase()
  if (/^\/(?:applications|system\/applications|system\/library\/coreservices)\//.test(path) || /^[a-z]:\/program files(?: \(x86\))?\//.test(path)) return 0
  if (/^\/users\/[^/]+\/applications\//.test(path) || path.includes('/appdata/local/programs/') || path.includes('/.local/share/applications/')) return 1
  return 2
}

function prefer(left: NativeFileApplication, right: NativeFileApplication): number {
  return Number(right.isDefault) - Number(left.isDefault)
    || installationRank(left.key) - installationRank(right.key)
    || (right.version ?? '').localeCompare(left.version ?? '', 'en', { numeric: true })
    || normalizeApplicationKey(left.key).localeCompare(normalizeApplicationKey(right.key), 'en')
}

/**
 * 同一应用可能被系统注册多份（Chromium 系、多用户安装）。按稳定身份合并，
 * 每次用同一排序选出同一个可启动实例，保证「菜单 id ↔ 打开时匹配」稳定。
 * 不同身份仍同名时用身份尾段区分，不显示无法区分的两行。
 */
export function deduplicateApplications(applications: readonly NativeFileApplication[]): NativeFileApplication[] {
  const unique = new Map<string, NativeFileApplication>()
  for (const application of applications) {
    const identity = applicationIdentity(application)
    const previous = unique.get(identity)
    if (previous === undefined || prefer(application, previous) < 0) unique.set(identity, application)
  }
  const names = new Map<string, number>()
  for (const application of unique.values()) {
    const name = application.name.trim().toLocaleLowerCase()
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return [...unique.values()]
    .map(application => (names.get(application.name.trim().toLocaleLowerCase()) ?? 0) > 1
      ? { ...application, name: `${application.name} (${applicationIdentity(application).replace(/^[^:]+:/, '')})` }
      : application)
    .sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
    .slice(0, FILE_APPLICATION_LIMIT)
}

/** 公开投影：id 由 key 派生，其余字段只保留 renderer 需要的部分。 */
export function toFileApplicationInfo(application: NativeFileApplication, iconDataUrl?: string | null): FileApplicationInfo {
  const icon = validIconDataUrl(iconDataUrl ?? application.iconDataUrl)
  return {
    id: applicationId(application.key),
    name: application.name,
    isDefault: application.isDefault,
    ...(icon === null ? {} : { iconDataUrl: icon })
  }
}
