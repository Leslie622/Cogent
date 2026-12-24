/** SecretRequests 内存句柄与 file 交付的 TTL、会话/项目绑定、一次性消费与清理。 */
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SECRET_REF_PREFIX } from '../../../../src/shared/secrets'
import { SecretRequestError, SecretRequests, SECRET_TTL_MS } from '../../../../src/host/runtime/secrets/service'

const roots: string[] = []
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-secret-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const REF = /^secret-ref:[0-9a-f]{32}$/

describe('SecretRequests', () => {
  it('ref 只保存在内存，绑定会话与项目并一次性消费；跨会话/项目按不可用拒绝且不消耗', () => {
    const service = new SecretRequests({ hostRoot: makeRoot(), sweepIntervalMs: 0 })
    const [saved] = service.save({ sessionId: 's1', projectId: 'p1', delivery: 'ref', entries: [{ value: 'hunter2' }] })
    expect(saved.delivery).toBe('ref')
    if (saved.delivery !== 'ref') throw new Error('expected ref')
    expect(saved.ref).toMatch(REF)
    expect(() => service.consume({ ref: saved.ref, sessionId: 'other', projectId: 'p1' })).toThrow(SecretRequestError)
    expect(() => service.consume({ ref: saved.ref, sessionId: 's1', projectId: 'p2' })).toThrow(SecretRequestError)
    expect(service.consume({ ref: saved.ref, sessionId: 's1', projectId: 'p1' })).toBe('hunter2')
    expect(() => service.consume({ ref: saved.ref, sessionId: 's1', projectId: 'p1' })).toThrow(/不可用|已使用/)
    expect(() => service.consume({ ref: 'secret-ref:not-hex', sessionId: 's1', projectId: 'p1' })).toThrow(/格式无效/)
    service.dispose()
  })

  it('ref 超过 TTL 后拒绝消费并删除，sweepExpired 同步清理过期句柄', () => {
    let now = 1_000
    const service = new SecretRequests({ hostRoot: makeRoot(), now: () => now, sweepIntervalMs: 0 })
    const [first] = service.save({ sessionId: 's1', projectId: 'p1', delivery: 'ref', entries: [{ value: 'one' }] })
    const [second] = service.save({ sessionId: 's1', projectId: 'p1', delivery: 'ref', entries: [{ value: 'two' }] })
    if (first.delivery !== 'ref' || second.delivery !== 'ref') throw new Error('expected ref')
    now += SECRET_TTL_MS + 1
    expect(() => service.consume({ ref: first.ref, sessionId: 's1', projectId: 'p1' })).toThrow(/过期/)
    service.sweepExpired()
    expect(() => service.consume({ ref: second.ref, sessionId: 's1', projectId: 'p1' })).toThrow(/不可用|已使用|过期/)
    service.dispose()
  })

  it('file 交付写入私有目录并按字段返回路径；删除会话与到期清扫会移除文件', () => {
    const root = makeRoot()
    const service = new SecretRequests({ hostRoot: root, sweepIntervalMs: 0 })
    const saved = service.save({
      sessionId: 's1', projectId: 'p1', delivery: 'file',
      entries: [{ field: 'username', value: 'alice' }, { field: 'password', value: 'hunter2' }]
    })
    expect(saved).toHaveLength(2)
    const files = saved.map((item) => {
      if (item.delivery !== 'file') throw new Error('expected file')
      expect(item.file.startsWith(join(root, 'secrets', 'files'))).toBe(true)
      return item.file
    })
    expect(readFileSync(files[0], 'utf8')).toBe('alice')
    expect(readFileSync(files[1], 'utf8')).toBe('hunter2')
    service.deleteSession('other')
    expect(existsSync(files[0])).toBe(true)
    service.deleteSession('s1')
    expect(existsSync(files[0])).toBe(false)
    expect(existsSync(files[1])).toBe(false)

    const [kept] = service.save({ sessionId: 's2', projectId: 'p1', delivery: 'file', entries: [{ value: 'later' }] })
    if (kept.delivery !== 'file') throw new Error('expected file')
    const old = new Date(Date.now() - SECRET_TTL_MS - 60_000)
    utimesSync(kept.file, old, old)
    service.sweepExpired()
    expect(existsSync(kept.file)).toBe(false)
    service.dispose()
  })

  it('dispose 后拒绝保存与消费并清空内存句柄', () => {
    const service = new SecretRequests({ hostRoot: makeRoot(), sweepIntervalMs: 0 })
    const [saved] = service.save({ sessionId: 's1', projectId: 'p1', delivery: 'ref', entries: [{ value: 'x' }] })
    if (saved.delivery !== 'ref') throw new Error('expected ref')
    service.dispose()
    expect(() => service.consume({ ref: saved.ref, sessionId: 's1', projectId: 'p1' })).toThrow(/无法安全保存/)
    expect(() => service.save({ sessionId: 's1', projectId: 'p1', delivery: 'ref', entries: [{ value: 'y' }] })).toThrow(/无法安全保存/)
    expect(saved.ref.startsWith(SECRET_REF_PREFIX)).toBe(true)
  })

  it('consumeMany 原子校验：重复、失效或 validate 失败均不误烧同批有效句柄', () => {
    const service = new SecretRequests({ hostRoot: makeRoot(), sweepIntervalMs: 0 })
    const saved = service.save({
      sessionId: 's1', projectId: 'p1', delivery: 'ref',
      entries: [{ field: 'user', value: 'alice' }, { field: 'pass', value: 'pw-valid' }]
    })
    const [u, p] = saved
    if (u.delivery !== 'ref' || p.delivery !== 'ref') throw new Error('expected ref')
    expect(() => service.consumeMany({ refs: [u.ref, u.ref], sessionId: 's1', projectId: 'p1' })).toThrow(/重复/)
    expect(() => service.consumeMany({ refs: [u.ref, 'secret-ref:' + 'f'.repeat(32)], sessionId: 's1', projectId: 'p1' })).toThrow(/不可用/)
    expect(() => service.consumeMany({ refs: [u.ref, p.ref], sessionId: 's1', projectId: 'p1', validate: () => '值格式无效' })).toThrow(/值格式无效/)
    // 上述失败均不得消费 u.ref 或 p.ref
    expect(service.consumeMany({ refs: [u.ref, p.ref], sessionId: 's1', projectId: 'p1' })).toEqual(['alice', 'pw-valid'])
    expect(() => service.consume({ ref: u.ref, sessionId: 's1', projectId: 'p1' })).toThrow(/不可用|已使用/)
    service.dispose()
  })
})
