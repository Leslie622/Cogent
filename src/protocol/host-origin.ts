/**
 * 宿主内部消息的结构化持久化来源契约（单一真源，零运行时依赖）。
 * 随 pi 转录中的 `role: 'user'` 消息正文原子落盘，用于区分真实用户输入与宿主注入消息
 * （续写、子会话通知、后台 Shell 通知），全链路不再凭文本前缀或 `<system-reminder>` 猜测。
 */
import type { SubagentStatus, SubagentUsageSummary } from './agents'
import { isSubagentUsage } from './agents'
import { readInlineShellOrigin, type ShellTerminalStatus } from './shells'

export type InlineHostOrigin =
  | { version: 1; kind: 'continue' }
  | {
      version: 1
      kind: 'subagent'
      names: string[]
      turn?: true
      status?: SubagentStatus
      summary?: string
      usage?: SubagentUsageSummary
    }
  | {
      version: 1
      kind: 'shell'
      jobIds: string[]
      turn?: true
      status?: ShellTerminalStatus
      summary?: string
    }

export function stampInlineHostOrigin(message: object, origin: InlineHostOrigin): void {
  ;(message as { cogentHostOrigin?: InlineHostOrigin }).cogentHostOrigin = origin
}

export function readInlineHostOrigin(message: unknown): InlineHostOrigin | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  if ('cogentHostOrigin' in message) {
    const data = (message as { cogentHostOrigin?: unknown }).cogentHostOrigin
    if (typeof data !== 'object' || data === null) return undefined
    const record = data as Record<string, unknown>
    if (record.version !== 1) return undefined
    if (record.kind === 'continue') {
      return { version: 1, kind: 'continue' }
    }
    if (record.kind === 'subagent') {
      const usage = record.usage as { calls?: unknown } | undefined
      if (
        !Array.isArray(record.names) ||
        !record.names.every((name) => typeof name === 'string') ||
        (record.turn !== undefined && record.turn !== true) ||
        (record.status !== undefined && typeof record.status !== 'string') ||
        (record.summary !== undefined && typeof record.summary !== 'string') ||
        (usage !== undefined && (!isSubagentUsage(usage) || typeof usage.calls !== 'number'))
      ) {
        return undefined
      }
      return record as unknown as Extract<InlineHostOrigin, { kind: 'subagent' }>
    }
    if (record.kind === 'shell') {
      if (
        !Array.isArray(record.jobIds) ||
        !record.jobIds.every((id) => typeof id === 'string') ||
        (record.turn !== undefined && record.turn !== true) ||
        (record.status !== undefined && typeof record.status !== 'string') ||
        (record.summary !== undefined && typeof record.summary !== 'string')
      ) {
        return undefined
      }
      return record as unknown as Extract<InlineHostOrigin, { kind: 'shell' }>
    }
    return undefined
  }
  const legacyShell = readInlineShellOrigin(message)
  if (legacyShell !== undefined) {
    return {
      version: 1,
      kind: 'shell',
      jobIds: legacyShell.jobIds,
      ...(legacyShell.turn === true && { turn: true as const }),
      ...(legacyShell.status !== undefined && { status: legacyShell.status }),
      ...(legacyShell.summary !== undefined && { summary: legacyShell.summary })
    }
  }
  return undefined
}

/** 判断一条消息是否带结构化宿主内部来源（不凭文本前缀或 `<system-reminder>` 猜测）。 */
export function isStructuredHostMessage(message: unknown): boolean {
  return readInlineHostOrigin(message) !== undefined
}

/** 解析转录镜像自定义条目（`cogent.shell-origin.v1` / `cogent.subagent-origin.v1`）为统一 `InlineHostOrigin`。 */
export function parseCustomHostOriginEntry(
  customType: string,
  data: unknown
): { userEntryId: string; origin: InlineHostOrigin } | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  if (record.version !== 1 || typeof record.userEntryId !== 'string') return undefined
  if (record.turn !== undefined && record.turn !== true) return undefined
  if (record.status !== undefined && typeof record.status !== 'string') return undefined
  if (record.summary !== undefined && typeof record.summary !== 'string') return undefined
  if (customType === 'cogent.shell-origin.v1') {
    if (!Array.isArray(record.jobIds) || !record.jobIds.every((id) => typeof id === 'string')) return undefined
    return {
      userEntryId: record.userEntryId,
      origin: {
        version: 1,
        kind: 'shell',
        jobIds: record.jobIds,
        ...(record.turn === true && { turn: true as const }),
        ...(record.status !== undefined && { status: record.status as ShellTerminalStatus }),
        ...(record.summary !== undefined && { summary: record.summary })
      }
    }
  }
  if (customType === 'cogent.subagent-origin.v1') {
    const usage = record.usage as { calls?: unknown } | undefined
    if (
      !Array.isArray(record.names) ||
      !record.names.every((name) => typeof name === 'string') ||
      (usage !== undefined && (!isSubagentUsage(usage) || typeof usage.calls !== 'number'))
    ) {
      return undefined
    }
    return {
      userEntryId: record.userEntryId,
      origin: {
        version: 1,
        kind: 'subagent',
        names: record.names,
        ...(record.turn === true && { turn: true as const }),
        ...(record.status !== undefined && { status: record.status as SubagentStatus }),
        ...(record.summary !== undefined && { summary: record.summary }),
        ...(usage !== undefined && { usage: usage as SubagentUsageSummary })
      }
    }
  }
  return undefined
}
