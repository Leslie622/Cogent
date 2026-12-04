/**
 * HTTP 门鉴权域（阶段 2b，决定 23 票据生命周期）：三件套纯逻辑，无 HTTP 依赖 ——
 *
 * 1. rootSecret：Host 启动生成、不持久化、**不出进程**（长期 token 的 HMAC
 *    材料；重启即重生成 = 全部 token 随 Host 进程生命周期失效）；
 * 2. capability store：一次性短 TTL 票据（zcode hostCapability 同构 + scope），
 *    消费即焚防重放 —— 无状态 HMAC 验签做不到这一点，票据必须带 store；
 * 3. 长期 token：HMAC 签名携带 scope，可选 Guest 主体及代次；签名恒时比较，
 *    Guest 另核对 store 活跃代次，文档撤销后 HTTP 与已有 WS 均失效。
 *
 * 信任边界（约定.md §1.1「外部世界」行）：ticket / token 都是外部输入，
 * verify 失败统一返回 null 不细分原因（不给探测者信息），诊断走 stderr。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { CapabilityConstraints, TokenScope } from '../../protocol'

export interface GuestPrincipal { kind: 'guest'; subjectId: string; generation: number }
export interface DelegatedPrincipal { kind: 'external-mcp'; subjectId: string; generation: number; allowWrites: boolean }
export interface AuthorizationPrincipal { scope: TokenScope; guest?: GuestPrincipal; delegation?: DelegatedPrincipal }

export function principalSubject(principal: AuthorizationPrincipal): GuestPrincipal | DelegatedPrincipal | undefined {
  return principal.guest ?? principal.delegation
}

/** scope 层级：readonly ⊂ write ⊂ admin（数值比较即权限判定） */
export const SCOPE_RANK: Record<TokenScope, number> = { readonly: 0, write: 1, admin: 2 }

export function createRootSecret(): string {
  return randomBytes(32).toString('base64url')
}

// ———— 一次性票据 store（TTL + 消费即焚） ————

export const DEFAULT_TICKET_TTL_MS = 30_000

export interface IssuedTicket {
  ticket: string
  scope: TokenScope
  expiresAt: number
}

export interface CapabilityStoreOptions {
  ttlMs?: number
  now?: () => number
  /** 测试注入：默认 randomBytes(32) base64url */
  createTicket?: () => string
}

/** 兑换入口按 Host 计量，不采信可伪造的 Origin/转发IP；常量内存，已有 token 的 RPC 不受影响。 */
export class ExchangeBudget {
  private tokens = 60
  private updated: number
  constructor(private readonly now: () => number = Date.now) { this.updated = now() }
  /** 可受理返回0；否则返回 Retry-After 秒数。初始60次，此后每秒补1次。 */
  take(): number {
    const at = this.now()
    this.tokens = Math.min(60, this.tokens + Math.max(0, at - this.updated) / 1000)
    this.updated = Math.max(this.updated, at)
    if (this.tokens < 1) return Math.ceil(1 - this.tokens)
    this.tokens--
    return 0
  }
}

export interface CapabilityStore {
  issue(scope: TokenScope, constraints?: CapabilityConstraints): IssuedTicket
  /** 命中且未过期 → 返回 scope 并即焚；过期/已用/伪造 → null（同样即焚） */
  consume(ticket: string | undefined): TokenScope | null
  consumePrincipal(ticket: string | undefined): AuthorizationPrincipal | null
  isActive(principal: AuthorizationPrincipal): boolean
  revoke(subjectId: string): boolean
  onRevoked(listener: (subjectId: string) => void): () => void
}

export function createCapabilityStore(options: CapabilityStoreOptions = {}): CapabilityStore {
  const ttlMs = options.ttlMs ?? DEFAULT_TICKET_TTL_MS
  const now = options.now ?? Date.now
  const createTicket = options.createTicket ?? (() => randomBytes(32).toString('base64url'))
  const entryByTicket = new Map<string, { principal: AuthorizationPrincipal; expiresAt: number }>()
  const subjects = new Map<string, { generation: number; active: boolean }>()
  const revoked = new Set<(subjectId: string) => void>()
  const isActive = (principal: AuthorizationPrincipal): boolean => {
    const subject = principalSubject(principal)
    if (subject === undefined) return true
    const current = subjects.get(subject.subjectId)
    return current?.active === true && current.generation === subject.generation
  }

  const purgeExpired = (at: number): void => {
    for (const [ticket, entry] of entryByTicket) {
      if (entry.expiresAt <= at) entryByTicket.delete(ticket)
    }
  }

  const consumePrincipal = (ticket: string | undefined): AuthorizationPrincipal | null => {
    if (!ticket) return null
    const consumedAt = now()
    const entry = entryByTicket.get(ticket)
    entryByTicket.delete(ticket)
    purgeExpired(consumedAt)
    return entry !== undefined && entry.expiresAt > consumedAt && isActive(entry.principal) ? entry.principal : null
  }
  return {
    issue(scope, constraints) {
      const issuedAt = now()
      purgeExpired(issuedAt)
      const ticket = createTicket()
      const expiresAt = issuedAt + ttlMs
      const principal: AuthorizationPrincipal = { scope }
      if (constraints !== undefined) {
        if (scope === 'admin') throw new Error('受限委托不能签发 admin 档位')
        const old = subjects.get(constraints.subjectId)
        const generation = (old?.generation ?? 0) + 1
        subjects.set(constraints.subjectId, { generation, active: true })
        if (constraints.kind === 'guest') principal.guest = { ...constraints, generation }
        else principal.delegation = { ...constraints, generation }
        if (old !== undefined) for (const listener of revoked) listener(constraints.subjectId)
      }
      entryByTicket.set(ticket, { principal, expiresAt })
      return { ticket, scope, expiresAt }
    },
    consume: ticket => consumePrincipal(ticket)?.scope ?? null,
    consumePrincipal,
    isActive,
    revoke(subjectId) {
      const current = subjects.get(subjectId)
      if (current === undefined || !current.active) return false
      current.active = false
      for (const [ticket, entry] of entryByTicket) if (principalSubject(entry.principal)?.subjectId === subjectId) entryByTicket.delete(ticket)
      for (const listener of revoked) listener(subjectId)
      return true
    },
    onRevoked(listener) { revoked.add(listener); return () => revoked.delete(listener) }
  }
}

// ———— 长期 token：无状态 HMAC ————

/** 签名策略随 Host 生命周期失效；Guest 的文档撤销另由 store 判定。 */
function sign(rootSecret: string, payload: string): string {
  return createHmac('sha256', rootSecret).update(payload).digest('base64url')
}

export function signToken(rootSecret: string, scope: TokenScope, now: number = Date.now()): string {
  return signPrincipalToken(rootSecret, { scope }, now)
}

export function signPrincipalToken(rootSecret: string, principal: AuthorizationPrincipal, now: number = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ s: principal.scope, i: now, ...(principal.guest !== undefined && { g: principal.guest }), ...(principal.delegation !== undefined && { d: principal.delegation }) }), 'utf8').toString('base64url')
  return `v1.${payload}.${sign(rootSecret, payload)}`
}

export function verifyToken(rootSecret: string, token: string | undefined): TokenScope | null {
  return verifyPrincipalToken(rootSecret, token)?.scope ?? null
}

export function verifyPrincipalToken(rootSecret: string, token: string | undefined): AuthorizationPrincipal | null {
  if (!token) return null
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  const [, payload, signature] = parts
  const expected = Buffer.from(sign(rootSecret, payload))
  const received = Buffer.from(signature)
  // 恒时比较前先比长度：timingSafeEqual 长度不等直接 throw
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    process.stderr.write('[host] token verify failed\n')
    return null
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { s?: unknown; g?: unknown; d?: unknown }
    if (parsed.s !== 'readonly' && parsed.s !== 'write' && parsed.s !== 'admin') return null
    if (parsed.d !== undefined) {
      if (parsed.g !== undefined || parsed.d === null || typeof parsed.d !== 'object' || parsed.s === 'admin') return null
      const value = parsed.d as Partial<DelegatedPrincipal>
      if (value.kind !== 'external-mcp' || typeof value.subjectId !== 'string' || !value.subjectId || value.subjectId.length > 128 || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 1 || typeof value.allowWrites !== 'boolean' || (value.allowWrites && parsed.s !== 'write')) return null
      return { scope: parsed.s, delegation: { kind: value.kind, subjectId: value.subjectId, generation: value.generation, allowWrites: value.allowWrites } }
    }
    if (parsed.g === undefined) return { scope: parsed.s }
    if (parsed.g === null || typeof parsed.g !== 'object') return null
    const guest = parsed.g as { kind?: unknown; subjectId?: unknown; generation?: unknown }
    if (guest.kind !== 'guest' || typeof guest.subjectId !== 'string' || guest.subjectId.length === 0 || guest.subjectId.length > 128 || typeof guest.generation !== 'number' || !Number.isSafeInteger(guest.generation) || guest.generation < 1 || parsed.s === 'admin') return null
    return { scope: parsed.s, guest: { kind: 'guest', subjectId: guest.subjectId, generation: guest.generation } }
  } catch { return null }
}
