/** 导入等待后台完整校验，失败不动已安装版本；技能候选发布前复制与 rename 故障分别回滚。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import type { ZipStats } from '../../../../src/shared/safe-zip'
import type { ArchiveExtract, ArchiveExtractRequest } from '../../../../src/host/runtime/archive/types'
const failures = vi.hoisted(() => ({ copy: false, publish: false, removeData: false }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual,
    rmSync: ((path, options) => {
      if (failures.removeData && /[\\/]plugins[\\/]data[\\/]/.test(String(path))) throw new Error('data EBUSY')
      return actual.rmSync(path, options)
    }) as typeof actual.rmSync,
    cpSync: ((from, to, options) => {
      if (failures.copy && String(to).includes('candidate-')) {
        actual.mkdirSync(to, { recursive: true }); actual.writeFileSync(String(to) + '/partial', 'incomplete')
        throw new Error('candidate copy failed')
      }
      return actual.cpSync(from, to, options)
    }) as typeof actual.cpSync,
    renameSync: ((from, to) => {
      if (failures.publish && String(from).includes('candidate-')) throw new Error('candidate publish failed')
      return actual.renameSync(from, to)
    }) as typeof actual.renameSync
  }
})
import { SkillStore } from '../../../../src/host/runtime/skills/store'
import { PluginStore } from '../../../../src/host/runtime/plugins/store'
import { McpTrustStore } from '../../../../src/host/runtime/mcp/trust'

const roots: string[] = []
const root = () => { const dir = mkdtempSync(join(tmpdir(), 'cogent-archive-import-')); roots.push(dir); return dir }
afterEach(() => { failures.copy = false; failures.publish = false; failures.removeData = false; roots.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })) })
const skill = (dir: string, content: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'SKILL.md'), `---\nname: safe-skill\ndescription: import test\n---\n${content}`) }
const plugin = (dir: string, version: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ $schema: 'test', name: 'safe-plugin', version })) }
const stats: ZipStats = { entries: 1, totalBytes: 1, compressedBytesRead: 1 }
function delayed() {
  let request!: ArchiveExtractRequest, resolve!: (stats: ZipStats) => void, reject!: (error: Error) => void
  const extract: ArchiveExtract = (value) => { request = value; return new Promise((yes, no) => { resolve = yes; reject = no }) }
  return { extract, destination: () => request.destination, resolve: () => resolve(stats), reject: () => reject(new Error('worker failed after partial output')) }
}

it('技能不在 Worker 完成前扫描或发布，后台失败清理 staging 且旧技能保持', async () => {
  const home = root(), source = join(home, 'incoming.zip'), work = delayed()
  writeFileSync(source, 'worker fixture')
  const store = new SkillStore(home, join(home, 'agents'), { extract: work.extract })
  skill(join(home, 'skills', 'safe-skill'), 'old body')
  const pending = store.importFromPath('user', undefined, source, true)
  skill(work.destination(), 'partial new body')
  expect(store.read('user', undefined, 'safe-skill').body).toContain('old body')
  work.reject(); await expect(pending).rejects.toThrow('partial output')
  expect(store.read('user', undefined, 'safe-skill').body).toContain('old body')
  expect(readdirSync(join(home, 'skills'))).toEqual(['safe-skill'])
  const next = store.importFromPath('user', undefined, source, true)
  skill(work.destination(), 'complete new body')
  work.resolve(); expect(await next).toEqual({ imported: ['safe-skill'], skipped: [] })
  expect(store.read('user', undefined, 'safe-skill').body).toContain('complete new body')
  expect(readdirSync(join(home, 'skills'))).toEqual(['safe-skill'])
})

it.each(['copy', 'publish'] as const)('技能候选 %s 故障不暴露半目录并保留旧版本', async kind => {
  const home = root(), source = join(home, 'source'), store = new SkillStore(home, join(home, 'agents'))
  skill(source, 'incoming'); skill(join(home, 'skills', 'safe-skill'), 'installed')
  failures[kind] = true
  await expect(store.importFromPath('user', undefined, source, true)).rejects.toThrow('candidate')
  expect(readFileSync(join(home, 'skills', 'safe-skill', 'SKILL.md'), 'utf8')).toContain('installed')
  expect(readdirSync(join(home, 'skills'))).toEqual(['safe-skill'])
})

it('插件 ZIP 失败与取消都清私有目录，不切旧索引或发安装事件', async () => {
  const home = root(), source = join(home, 'plugin-src'), zip = join(home, 'plugin.zip'), work = delayed()
  plugin(source, '1.0.0'); writeFileSync(zip, 'worker fixture')
  const store = new PluginStore(join(home, 'plugins'), new McpTrustStore(home), { extract: work.extract })
  const original = await store.install(source), events: string[] = []
  store.subscribe(reason => events.push(reason))
  const before = readFileSync(join(home, 'plugins', 'installed.json'), 'utf8')
  const pending = store.install(zip)
  await Promise.resolve() // store 写序列在前一操作完成后才进入 extract。
  plugin(work.destination(), '2.0.0')
  expect(store.list().plugins[0].storageKey).toBe(original.storageKey)
  work.reject(); await expect(pending).rejects.toThrow('partial output')
  expect(readFileSync(join(home, 'plugins', 'installed.json'), 'utf8')).toBe(before)
  expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
  const cancel = new AbortController(), next = store.install(zip, cancel.signal)
  await Promise.resolve()
  plugin(work.destination(), '2.0.0'); cancel.abort(); work.resolve()
  await expect(next).rejects.toThrow()
  expect(existsSync(work.destination())).toBe(false)
  expect(store.list().plugins[0].storageKey).toBe(original.storageKey)
  expect(events).toEqual([])
})

it('插件卸载删除 data 失败只报告清理诊断，已提交索引有效且后续重装不被队列毒化', async () => {
  const home = root(), source = join(home, 'plugin-src')
  plugin(source, '1.0.0')
  const store = new PluginStore(join(home, 'plugins'), new McpTrustStore(home))
  const first = await store.install(source), data = store.dataDirFor(first.pluginId)
  mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'keep.txt'), 'keep')
  const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    failures.removeData = true
    await store.uninstall({ pluginId: first.pluginId, deleteData: true })
    expect(store.list().plugins).toEqual([])
    expect(readFileSync(join(data, 'keep.txt'), 'utf8')).toBe('keep')
    expect(log.mock.calls.some(([value]) => String(value).includes('数据目录清理失败'))).toBe(true)
    failures.removeData = false
    expect((await store.install(source)).pluginId).toBe(first.pluginId)
  } finally { log.mockRestore() }
})
