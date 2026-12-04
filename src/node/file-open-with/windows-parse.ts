/** Windows Shell handler 查询结果的解析与默认标记；原生脚本只负责枚举，判定在可测的纯函数里。 */
import { sanitizeApplications, type NativeFileApplication } from './contract'

export interface WindowsDefaultAssociation {
  progId?: string | null
  appId?: string | null
  executable?: string | null
}

export interface WindowsFileApplication extends NativeFileApplication {
  progId?: string | null
  appId?: string | null
}

const identifier = (value: unknown): string => typeof value === 'string' ? value.trim().toLowerCase() : ''
const executable = (value: unknown): string => {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed) ? trimmed.replaceAll('/', '\\').toLowerCase() : ''
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
}

/**
 * 默认标记只认 Shell 的 AL_EFFECTIVE 结果：先按 ProgID、再按 AppID、最后按可执行路径逐级收窄。
 * 越往后优先级越低；某一级命中多个候选时用下一级继续，仍不唯一就不标默认，
 * 不能退回"列表第一项"或原始 UserChoice。
 */
export function applyWindowsDefaultAssociation(
  applications: readonly WindowsFileApplication[],
  association?: WindowsDefaultAssociation | null
): NativeFileApplication[] {
  let matching = [...applications]
  let selectedKey = ''
  if (association !== undefined && association !== null) {
    const comparisons: { expected: string; actual: (application: WindowsFileApplication) => string }[] = [
      { expected: identifier(association.progId), actual: application => identifier(application.progId) },
      { expected: identifier(association.appId), actual: application => identifier(application.appId) },
      { expected: executable(association.executable), actual: application => executable(application.key) }
    ]
    for (const comparison of comparisons) {
      if (comparison.expected === '') continue
      const hit = matching.filter(application => comparison.actual(application) === comparison.expected)
      if (hit.length === 0) continue
      matching = hit
      const distinct = new Set(matching.map(application => executable(application.key) || identifier(application.key)))
      // 只有收窄到唯一应用才算默认；命中多个仍不唯一时不选"第一个"。
      if (distinct.size === 1) { selectedKey = [...distinct][0]!; break }
    }
  }
  return applications.map((application) => ({
    ...application,
    isDefault: selectedKey !== '' && (executable(application.key) || identifier(application.key)) === selectedKey
  }))
}

/** 原生脚本输出可能被截断或混入日志：非 JSON、非对象一律按"没有应用"。 */
export function parseWindowsApplications(text: string): NativeFileApplication[] {
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return []
  const payload = value as { applications?: unknown; defaultAssociation?: unknown }
  const association = payload.defaultAssociation !== null && typeof payload.defaultAssociation === 'object'
    ? payload.defaultAssociation as WindowsDefaultAssociation
    : null
  const candidates: WindowsFileApplication[] = records(payload.applications).map((record) => ({
    key: typeof record.key === 'string' ? record.key : '',
    name: typeof record.name === 'string' ? record.name : '',
    identity: typeof record.identity === 'string' ? record.identity : undefined,
    version: typeof record.version === 'string' ? record.version : undefined,
    iconDataUrl: typeof record.iconDataUrl === 'string' ? record.iconDataUrl : undefined,
    isDefault: false,
    progId: typeof record.progId === 'string' ? record.progId : null,
    appId: typeof record.appId === 'string' ? record.appId : null
  }))
  // 先做一次形状校验，再判默认，避免坏记录参与身份匹配。
  const valid = new Set(sanitizeApplications(candidates).map(application => application.key))
  return applyWindowsDefaultAssociation(candidates.filter(candidate => valid.has(candidate.key)), association)
}
