/**
 * renderer→main 的 IPC 错误剥壳（R10）：ipcRenderer.invoke 对 main 侧拒绝统一
 * 包一层 "Error invoking remote method 'engine:request': Error: " 前缀（Electron
 * 行为，非协议内容），协议帧的 message 才是给人读的文案 —— 直出渲染前剥掉，
 * 否则用户看到的是裸 IPC 报文（验收实测）。
 */
export function unwrapIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

import type { ZodError, ZodIssue } from 'zod'
import { commonFieldLabel, formatZodError, type FieldLabel } from '@shared/zod-message'

function isZodIssue(value: unknown): value is ZodIssue {
  return typeof value === 'object' && value !== null && typeof (value as { code?: unknown }).code === 'string' && Array.isArray((value as { path?: unknown }).path)
}

/** 报错文案整理（toast 用）：连接失败类错误常带一大段报文 —— zod / SDK 的 issues JSON 数组、
 *  多行 stderr、堆栈。规则：剥 IPC 前缀 → JSON 数组/对象取里面的 message（去重、「；」连接）→
 *  去 "Error: " 前缀、折叠空白 → 超过 200 字截断。普通短文案原样返回。 */
export function humanizeError(error: unknown, label: FieldLabel = commonFieldLabel): string {
  let text = unwrapIpcError(error).trim()
  if (/^[\[{]/.test(text)) {
    try {
      const parsed: unknown = JSON.parse(text)
      // zod issues 数组（Host 未重启时旧版仍直出）→ 按 code / path 翻成中文
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isZodIssue)) text = formatZodError({ issues: parsed } as ZodError, label)
      else {
        const messages = collectMessages(parsed)
        if (messages !== null) text = messages.join('；')
      }
    } catch { /* 不是 JSON，按原文处理 */ }
  }
  text = text.replace(/^(?:Error|TypeError|ProtocolError):\s*/i, '').replace(/\s+/g, ' ')
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

function collectMessages(value: unknown): string[] | null {
  const list = Array.isArray(value) ? value : [value]
  const out: string[] = []
  for (const item of list) {
    if (typeof item === 'string') out.push(item)
    else if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>
      if (typeof record.message === 'string') out.push(record.message)
      else if (record.error !== undefined) { const nested = collectMessages(record.error); if (nested === null) return null; out.push(...nested) }
      else return null
    } else return null
  }
  return [...new Set(out)]
}
