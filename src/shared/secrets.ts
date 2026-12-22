/** 通用凭据请求的纯校验与格式常量：Host 工具/存储、IPC/RPC 边界、浏览器直注与 renderer 卡片共用。 */
import type { SecretRespondParams } from '../protocol'

export const SECRET_REF_PREFIX = 'secret-ref:'
export const SECRET_REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/
export const SECRET_VALUE_MAX_CHARS = 4096
export const SECRET_FIELD_COUNT_MAX = 8
export const SECRET_FIELD_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/

export function isSecretRef(value: unknown): value is string {
  return typeof value === 'string' && SECRET_REF_PATTERN.test(value)
}

/** secret.respond / secret:respond 共用严格校验（不含凭据值回显）。 */
export function parseSecretRespondParams(raw: unknown): SecretRespondParams {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('需要对象载荷')
  }
  const payload = raw as Record<string, unknown>
  for (const key of Object.keys(payload)) {
    if (!['requestId', 'action', 'secret', 'values'].includes(key)) {
      throw new Error(`不支持的字段：${key}`)
    }
  }
  if (typeof payload.requestId !== 'string' || payload.requestId.length === 0) {
    throw new Error('需要非空 requestId')
  }
  if (payload.action === 'decline') {
    if (payload.secret !== undefined || payload.values !== undefined) {
      throw new Error('拒绝不能携带凭据值')
    }
    return { requestId: payload.requestId, action: 'decline' }
  }
  if (payload.action !== 'save') {
    throw new Error("action 只支持 'save' 或 'decline'")
  }
  if ((payload.secret !== undefined) === (payload.values !== undefined)) {
    throw new Error('secret 与 values 必须二选一')
  }
  if (payload.secret !== undefined) {
    if (typeof payload.secret !== 'string' || payload.secret.length === 0 || payload.secret.length > SECRET_VALUE_MAX_CHARS) {
      throw new Error(`secret 必须是 1-${SECRET_VALUE_MAX_CHARS} 字符的字符串`)
    }
    return { requestId: payload.requestId, action: 'save', secret: payload.secret }
  }
  if (typeof payload.values !== 'object' || payload.values === null || Array.isArray(payload.values)) {
    throw new Error('values 必须是字段对象')
  }
  const entries = Object.entries(payload.values as Record<string, unknown>)
  if (entries.length === 0 || entries.length > SECRET_FIELD_COUNT_MAX) {
    throw new Error(`values 字段数超出范围（1-${SECRET_FIELD_COUNT_MAX}）`)
  }
  const values: Record<string, string> = {}
  for (const [name, value] of entries) {
    if (!SECRET_FIELD_NAME_PATTERN.test(name) || typeof value !== 'string' || value.length > SECRET_VALUE_MAX_CHARS) {
      throw new Error('values 字段格式无效')
    }
    values[name] = value
  }
  return { requestId: payload.requestId, action: 'save', values }
}

/** 登录核对链接只接受无内嵌账密的 HTTP(S) 地址。 */
export function parseSecretRequestUrl(value: string): URL | null {
  try {
    const url = new URL(value)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '' || url.username !== '' || url.password !== '') return null
    return url
  } catch {
    return null
  }
}
