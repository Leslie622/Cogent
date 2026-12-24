/** 主子会话共用的实读凭据必须随正文、技能启用、根和 pi 代次变化失效。 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { OfficeSkillGuard } from '../../../../src/host/runtime/office/skills/guard'
import { SkillStore } from '../../../../src/host/runtime/skills/store'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
it('真实实读后有效；同长度改写、禁用、换根与新 pi 均需重新实读', () => {
  const root = mkdtempSync(join(tmpdir(), 'office-skill-guard-')); roots.push(root)
  const directory = join(root, 'skills', 'xlsx'); mkdirSync(directory, { recursive: true })
  const path = join(directory, 'SKILL.md')
  writeFileSync(path, '---\nname: xlsx\ndescription: 工作簿生产技能\n---\n正文A')
  const store = new SkillStore(root, join(root, 'agents'))
  let workspace = [root], generation = {}
  const guard = new OfficeSkillGuard(store, () => workspace, () => generation)
  expect(guard.active()).toBe(false)
  const load = () => guard.record(store.loadForExecution('xlsx', { cwdOrRoots: workspace, requireModelInvocable: true }))
  load(); expect(guard.active()).toBe(true)
  store.setEnabled('user', undefined, 'xlsx', 'disabled'); expect(guard.active()).toBe(false)
  store.setEnabled('user', undefined, 'xlsx', 'enabled'); expect(guard.active()).toBe(false)
  load()
  writeFileSync(path, readFileSync(path, 'utf8').replace('正文A', '正文B'))
  expect(guard.active()).toBe(false)
  load(); expect(guard.active()).toBe(true)
  workspace = [join(root, 'other')]; expect(guard.active()).toBe(false)
  load(); generation = {}; expect(guard.active()).toBe(false)
  guard.record({ name: 'xlsx' }); expect(guard.active()).toBe(false)
  load(); rmSync(path); expect(guard.active()).toBe(false)
})
