/** 真实目录/持久记录验证来源能力；展示路径不能替代草稿与回合归属。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
const fault = vi.hoisted(() => ({ claim: false }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: (source: string, target: string) => {
    if (fault.claim && /[/\\]claims[/\\]/.test(target)) throw new Error('回合认领提交失败')
    fs.renameSync(source, target)
  } }
})
import { DirectoryGrants } from '../../../src/host/runtime/attachments/directory-grants'
import { AttachmentConfig } from '../../../src/host/runtime/attachments/config'

const roots: string[] = []
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cogent-directory-grants-')); roots.push(root)
  const path = join(root, '目录.png'); mkdirSync(path)
  const grants = new DirectoryGrants(root)
  return { root, path, grants, config: new AttachmentConfig(root, grants) }
}
afterEach(() => { fault.claim = false; roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })) })

it('原生目录登记在回包前持久化，未落草稿的窗口也能恢复，普通文字保存不撤销新选择', () => {
  const { root, path, grants, config } = setup()
  const ref = grants.register('draft-a', path)
  expect(new AttachmentConfig(root).readDraft('draft-a').directories).toEqual([ref])
  config.saveDraft({ id: 'draft-a', text: '在途编辑', attachmentIds: [] })
  expect(new AttachmentConfig(root).readDraft('draft-a').directories).toEqual([ref])
  expect(grants.resolve(ref.id!, ref.owner!)).toEqual(ref)
})

it('保存和提交按登记记录重建路径，拒绝裸路径、来源不符和另一个回合', () => {
  const { path, grants, config } = setup(), ref = grants.register('draft-a', path)
  expect(() => config.saveDraft({ id: 'draft-b', text: '', attachmentIds: [], directories: [ref] })).toThrow('选择授权')
  expect(() => config.saveDraft({ id: 'draft-a', text: '', attachmentIds: [], directories: [{ kind: 'directory', path, name: 'fake' }] })).toThrow('选择授权')
  const forged = { ...ref, path: '\\\\attacker\\share', name: 'fake' }
  config.saveDraft({ id: 'draft-a', text: '', attachmentIds: [], directories: [forged] })
  expect(config.readDraft('draft-a').directories).toEqual([ref])
  expect(() => grants.claim('draft-b', [ref], 'session-a', 'turn-a')).toThrow('选择授权')
  const [claimed] = grants.claim('draft-a', [forged], 'session-a', 'turn-a')
  expect(claimed.path).toBe(path)
  expect(() => grants.resolve(ref.id!, { kind: 'session', sessionId: 'session-a', turnId: 'turn-b' })).toThrow('不属于')
  grants.release(ref.id!, 'draft-a')
  expect(() => grants.resolve(ref.id!, ref.owner!)).toThrow('不属于')
  expect(grants.resolve(claimed.id!, claimed.owner!)).toEqual(claimed)
})

it('移除已保存草稿撤销目录能力，认领的历史回合保留；删除会话后立即失效', () => {
  const { root, path, config } = setup()
  let alive = true
  const grants = new DirectoryGrants(root, () => alive), ref = grants.register('draft-a', path)
  config.saveDraft({ id: 'draft-a', text: '', attachmentIds: [], directories: [ref] })
  const [claimed] = grants.claim('draft-a', [ref], 'session-a', 'turn-a')
  config.saveDraft({ id: 'draft-a', text: '', attachmentIds: [] })
  expect(() => grants.resolve(ref.id!, ref.owner!)).toThrow('不属于')
  expect(grants.resolve(claimed.id!, claimed.owner!)).toEqual(claimed)
  alive = false
  expect(() => grants.resolve(claimed.id!, claimed.owner!)).toThrow('已删除')
  grants.releaseSession('session-a')
  expect(() => grants.resolve(claimed.id!, claimed.owner!)).toThrow()
})

it('旧磁盘草稿可迁移且保持稳定 ID；原目录缺失时仍保留可见引用', () => {
  const { root, path, config } = setup()
  const legacy = { kind: 'directory' as const, name: '目录.png', path }
  writeFileSync(join(root, 'attachments/v1/drafts/legacy.json'), JSON.stringify({ version: 1, id: 'legacy', text: '旧正文', attachmentIds: [], directories: [legacy] }))
  rmSync(path, { recursive: true })
  const first = config.readDraft('legacy').directories![0]
  expect(first).toMatchObject({ ...legacy, owner: { kind: 'draft', draftId: 'legacy' } })
  expect(first.id).toMatch(/^[a-f0-9-]{36}$/)
  expect(new AttachmentConfig(root).readDraft('legacy').directories).toEqual([first])
  config.saveDraft({ id: 'legacy', text: '仍可保存', attachmentIds: [], directories: [first] })
  expect(() => config.directories.resolve(first.id!, first.owner!)).toThrow('ENOENT')
  mkdirSync(path)
  expect(config.directories.resolve(first.id!, first.owner!)).toEqual(first)
})

it('选择后的 Junction/软链换到另一目录会拒绝，不随路径转授权限', () => {
  const { root, path, grants } = setup(), other = join(root, '其他'); mkdirSync(other)
  const alias = join(root, '别名'); symlinkSync(path, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const ref = grants.register('draft-a', alias)
  rmSync(alias); symlinkSync(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => grants.resolve(ref.id!, ref.owner!)).toThrow('真实位置已变化')
  expect(() => grants.claim('draft-a', [ref], 'session-a', 'turn-a')).toThrow('真实位置已变化')
  expect(() => grants.resolve(ref.id!, { kind: 'session', sessionId: 'session-a', turnId: 'turn-a' })).toThrow('不属于')
})

it('真实转录的旧目录按 session/turn 迁移，展示元数据不能为新回合创建能力', () => {
  const { path, grants } = setup(), owner = { kind: 'session' as const, sessionId: 'session-a', turnId: 'turn-a' }
  const [ref] = grants.restore(owner, [{ kind: 'directory', path, name: '目录.png' }])
  expect(grants.resolve(ref.id!, owner)).toEqual(ref)
  const [forged] = grants.restore({ ...owner, turnId: 'turn-b' }, [ref])
  expect(() => grants.resolve(forged.id!, forged.owner!)).toThrow('不属于')
})

it('部分写成的 session owner 没有原子认领记录时不可使用，inputId 也不能重复扩权', () => {
  const { root, path, grants } = setup(), ref = grants.register('draft-a', path)
  const record = join(root, 'attachments/v1/directory-grants', `${ref.id}.json`)
  const raw = JSON.parse(readFileSync(record, 'utf8')) as { owners: unknown[] }
  const owner = { kind: 'session' as const, sessionId: 'session-a', turnId: 'turn-a' }
  raw.owners.push(owner); writeFileSync(record, JSON.stringify(raw))
  expect(() => grants.resolve(ref.id!, owner)).toThrow('尚未提交')
  grants.claim('draft-a', [ref], owner.sessionId, owner.turnId)
  expect(() => grants.claim('draft-a', [ref], owner.sessionId, owner.turnId)).toThrow('不能复用 inputId')
})

it('真实 rename 提交失败时，整批目录均不能给会话使用；原草稿可重试', () => {
  const { root, path, grants } = setup(), second = join(root, '第二目录'); mkdirSync(second)
  const refs = [grants.register('draft-a', path), grants.register('draft-a', second)]
  const owner = { kind: 'session' as const, sessionId: 'session-a', turnId: 'turn-a' }
  fault.claim = true
  expect(() => grants.claim('draft-a', refs, owner.sessionId, owner.turnId)).toThrow('认领提交失败')
  for (const ref of refs) {
    expect(() => grants.resolve(ref.id!, owner)).toThrow('尚未提交')
    expect(grants.resolve(ref.id!, ref.owner!)).toEqual(ref)
  }
  fault.claim = false
  const claimed = grants.claim('draft-a', refs, owner.sessionId, owner.turnId)
  claimed.forEach(ref => expect(grants.resolve(ref.id!, owner)).toEqual(ref))
})
