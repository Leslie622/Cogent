/** 真构建 Host→archive-worker→staging→技能/插件提交，协议响应只在发布完成后返回。 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { PluginInstallResult, PluginListResult, SkillImportResult, SkillReadResult } from '../../src/protocol'
import { makeTempDir, removeDir, startEngine, type EngineHandle } from './_support/harness'

let home: string, engine: EngineHandle
beforeAll(async () => {
  home = makeTempDir('cogent-archive-imports-it-')
  engine = startEngine(home)
  expect((await engine.send('initialize', { client: 'archive-import-it', protocolVersion: 3 })).error).toBeUndefined()
})
afterAll(async () => { await engine.stop(); removeDir(home) })

it('真 Worker 导入技能及插件 ZIP，响应时查询已见完整资源且随后请求可继续', async () => {
  const skills = join(home, 'skills.zip'), plugins = join(home, 'plugin.zip')
  writeFileSync(skills, zipSync({
    'safe-skill/SKILL.md': strToU8('---\nname: safe-skill\ndescription: import integration\n---\nComplete skill body'),
    'safe-skill/scripts/helper.txt': strToU8('resource body')
  }))
  const imported = await engine.send<SkillImportResult>('skills.import', { scope: 'user', sourcePath: skills })
  expect(imported.error).toBeUndefined(); expect(imported.result?.imported).toEqual(['safe-skill'])
  const detail = await engine.send<SkillReadResult>('skills.read', { scope: 'user', name: 'safe-skill' })
  expect(detail.result?.body).toContain('Complete skill body')
  expect(detail.result?.resourceFiles).toContain('scripts/helper.txt')
  writeFileSync(plugins, zipSync({
    'wrapped/plugin.json': strToU8(JSON.stringify({ $schema: 'test', name: 'zip-plugin', version: '1.0.0' })),
    'wrapped/skills/plugin-skill/SKILL.md': strToU8('---\nname: plugin-skill\ndescription: plugin integration\n---\nBody')
  }))
  const installed = await engine.send<PluginInstallResult>('plugins.install', { sourcePath: plugins })
  expect(installed.error).toBeUndefined(); expect(installed.result?.pluginId).toBe('local:zip-plugin')
  const listed = await engine.send<PluginListResult>('plugins.list')
  expect(listed.result?.plugins.some(plugin => plugin.pluginId === installed.result!.pluginId)).toBe(true)
  expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
  expect(readdirSync(join(home, 'skills'))).toEqual(['safe-skill'])
  expect((await engine.send('session.list')).error).toBeUndefined()
})

it('ZIP 穿越/真实膨胀失败不切旧技能或索引，失败后暂存被回收且 Host 正常应答', async () => {
  const oldSkill = readFileSync(join(home, 'skills', 'safe-skill', 'SKILL.md'), 'utf8')
  const oldIndex = readFileSync(join(home, 'plugins', 'installed.json'), 'utf8')
  const bad = join(home, 'bad.zip')
  writeFileSync(bad, zipSync({ '../outside.txt': strToU8('escape') }))
  expect((await engine.send('plugins.install', { sourcePath: bad })).error?.message).toContain('非法路径')
  expect(existsSync(join(home, 'outside.txt'))).toBe(false)
  const bomb = Buffer.from(zipSync({ 'safe-skill/SKILL.md': strToU8('x'.repeat(11 * 1024 * 1024)) }))
  const central = bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  bomb.writeUInt32LE(1, 22); bomb.writeUInt32LE(1, central + 24)
  writeFileSync(bad, bomb)
  expect((await engine.send('skills.import', { scope: 'user', sourcePath: bad, overwrite: true })).error?.message).toContain('展开量')
  expect(readFileSync(join(home, 'skills', 'safe-skill', 'SKILL.md'), 'utf8')).toBe(oldSkill)
  expect(readFileSync(join(home, 'plugins', 'installed.json'), 'utf8')).toBe(oldIndex)
  expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
  expect(readdirSync(join(home, 'skills'))).toEqual(['safe-skill'])
  expect((await engine.send('session.list')).error).toBeUndefined()
})

it('并发卸载、原生安装与启停跨 RPC 共用写序列，同内容重装保留新版本', async () => {
  const sourcePath = join(home, 'plugin.zip'), pluginId = 'local:zip-plugin'
  const data = join(home, 'plugins', 'data', 'local-zip-plugin')
  mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'old.txt'), 'old')
  const [removed, installed, disabled] = await Promise.all([
    engine.send('plugins.uninstall', { pluginId, deleteData: true }),
    engine.send<PluginInstallResult>('plugins.install', { sourcePath }),
    engine.send('plugins.setEnabled', { pluginId, scope: 'user', value: 'disabled' })
  ])
  for (const result of [removed, installed, disabled]) expect(result.error).toBeUndefined()
  const listed = (await engine.send<PluginListResult>('plugins.list')).result!.plugins.find(plugin => plugin.pluginId === pluginId)!
  expect(listed.enabled).toBe(false)
  expect(listed.storageKey).toBe(installed.result!.storageKey)
  expect(existsSync(join(home, 'plugins', 'cache', 'local-zip-plugin', listed.storageKey!, 'plugin.json'))).toBe(true)
  expect(existsSync(data)).toBe(false)
  mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'new.txt'), 'new')
  expect((await engine.send('session.list')).error).toBeUndefined()
  expect(readFileSync(join(data, 'new.txt'), 'utf8')).toBe('new')
})
