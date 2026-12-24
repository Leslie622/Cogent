/** 持久原文是副本存活的依据；覆盖归档、旧分支、重启及新回合使扫描失效。 */
import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { artifactDirectory, SessionArtifactRetention } from '../../../../src/host/runtime/artifact-retention'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cogent-artifact-retention-')); roots.push(root)
  const add = (kind: Parameters<typeof artifactDirectory>[1], owner?: string) => {
    const path = join(artifactDirectory(root, kind, owner), randomUUID() + '.txt'); writeFileSync(path, '保留的原文'); return path
  }
  const source = (name: string, content: string) => { const path = join(root, name); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content) }
  return { root, add, source }
}
it('归档、旧分支和损坏原文引用跨重启保留，无引用孤儿才回收', async () => {
  const { root, add, source } = fixture()
  const archived = add('tool-output', 'archived'), branch = add('mcp-input'), corrupt = add('attachment-analysis', 'old')
  const orphan = add('tool-output', 'deleted')
  source('sessions/archive.json', JSON.stringify({ archivedAt: 1, content: archived }))
  source('pi/sessions/cwd/branch.jsonl', JSON.stringify({ id: 'old-branch', content: branch }))
  source('sessions/partial.json.corrupt.1', '损坏前缀 ' + corrupt)
  expect(await new SessionArtifactRetention(root, () => false).collect()).toBe(1)
  expect(existsSync(orphan)).toBe(false)
  for (const path of [archived, branch, corrupt]) expect(existsSync(path)).toBe(true)
  expect(await new SessionArtifactRetention(root, () => false).collect()).toBe(0)
  expect(readdirSync(join(root, 'tool-outputs/v1'))).not.toContain('owner-deleted')
})
it('在途预约使已有扫描失效，结束后的新扫描重新按持久引用决定', async () => {
  const { root, add, source } = fixture(), path = add('mcp-input', 'active')
  let active = false
  const collector = new SessionArtifactRetention(root, () => active)
  const pending = collector.collect(); collector.invalidate(); active = true
  source('sessions/active.json', JSON.stringify({ path }))
  await collector.drain(); expect(await pending).toBe(0); expect(existsSync(path)).toBe(true)
  expect(await collector.collect()).toBe(0)
  active = false; expect(await collector.collect()).toBe(0)
})
it('引用源无法完整遍历时保留现场，不能把链接背后的引用当作不存在', async () => {
  const { root, add } = fixture(), path = add('tool-output')
  mkdirSync(join(root, 'sessions')); mkdirSync(join(root, 'elsewhere'))
  symlinkSync(join(root, 'elsewhere'), join(root, 'sessions', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  expect(await new SessionArtifactRetention(root, () => false).collect()).toBe(0)
  expect(existsSync(path)).toBe(true)
})
