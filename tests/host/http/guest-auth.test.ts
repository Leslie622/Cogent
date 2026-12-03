/** Guest HMAC 载荷与可撤销主体代次：保留既有 scope 凭证，文档更新使旧票据/token 失效。 */
import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import { createCapabilityStore, createRootSecret, signPrincipalToken, signToken, verifyPrincipalToken, verifyToken } from '../../../src/host/http/auth'

it('Guest 票据消费得到签名主体；篡改主体与非法已签载荷不能变成合法身份', () => {
  const secret = createRootSecret(), store = createCapabilityStore()
  const issued = store.issue('write', { kind: 'guest', subjectId: 'doc-a' })
  const principal = store.consumePrincipal(issued.ticket)!
  expect(principal).toEqual({ scope: 'write', guest: { kind: 'guest', subjectId: 'doc-a', generation: 1 } })
  const token = signPrincipalToken(secret, principal)
  expect(verifyPrincipalToken(secret, token)).toEqual(principal)
  expect(verifyToken(secret, token)).toBe('write')
  const [, payload, signature] = token.split('.')
  const tampered = Buffer.from(Buffer.from(payload, 'base64url').toString().replace('doc-a', 'doc-b')).toString('base64url')
  expect(verifyPrincipalToken(secret, `v1.${tampered}.${signature}`)).toBeNull()
  for (const g of [null, [], { kind: 'guest', subjectId: '', generation: 1 }, { kind: 'guest', subjectId: 'a', generation: 0 }, { kind: 'guest', subjectId: 'a', generation: 1.5 }, { kind: 'admin', subjectId: 'a', generation: 1 }]) {
    const invalid = Buffer.from(JSON.stringify({ s: 'write', g })).toString('base64url')
    expect(verifyPrincipalToken(secret, `v1.${invalid}.${createHmac('sha256', secret).update(invalid).digest('base64url')}`)).toBeNull()
  }
  expect(verifyPrincipalToken(secret, signToken(secret, 'admin'))).toEqual({ scope: 'admin' })
  expect(() => store.issue('admin', { kind: 'guest', subjectId: 'a' })).toThrow('admin')
})

it('撤销同时废除待兑票据与已兑 token 的活跃代次，其他文档不受影响', () => {
  const store = createCapabilityStore()
  const a = store.consumePrincipal(store.issue('write', { kind: 'guest', subjectId: 'a' }).ticket)!
  const pending = store.issue('write', { kind: 'guest', subjectId: 'a' })
  const b = store.consumePrincipal(store.issue('readonly', { kind: 'guest', subjectId: 'b' }).ticket)!
  const observed: string[] = [], unsubscribe = store.onRevoked(id => observed.push(id))
  expect(store.isActive(a)).toBe(false)
  expect(store.revoke('a')).toBe(true)
  expect(store.consumePrincipal(pending.ticket)).toBeNull()
  expect(store.isActive(a)).toBe(false)
  expect(store.isActive(b)).toBe(true)
  expect(store.isActive({ scope: 'admin' })).toBe(true)
  expect(store.revoke('a')).toBe(false)
  expect(store.revoke('unknown')).toBe(false)
  expect(observed).toEqual(['a'])
  unsubscribe()
  store.revoke('b')
  expect(observed).toEqual(['a'])
})

it('同一文档重签递增代次且通知已有连接，旧待兑票据无法重放', () => {
  const store = createCapabilityStore(), observed: string[] = []
  store.onRevoked(id => observed.push(id))
  const first = store.issue('write', { kind: 'guest', subjectId: 'doc' })
  const second = store.issue('write', { kind: 'guest', subjectId: 'doc' })
  expect(store.consumePrincipal(first.ticket)).toBeNull()
  expect(store.consumePrincipal(second.ticket)).toMatchObject({ guest: { generation: 2 } })
  expect(store.consumePrincipal(second.ticket)).toBeNull()
  expect(observed).toEqual(['doc'])
})
