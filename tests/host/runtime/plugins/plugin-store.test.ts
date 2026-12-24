/**
 * plugin-store.ts 单元测试（docs/计划/插件座实现.md §4.2–4.4；机制见 docs/模块/插件座.md）：安装身份与版本缓存键、事务安装
 * （目录 / ZIP / 单顶层目录 / 幂等复用 / 升级）、崩溃恢复对账（孤儿 staging / tx / 版本目录、
 * 索引损坏不误删）、两级启停、开发目录发现与同名先到先得、插件 MCP 投影与来源信任快照、
 * 技能根注入、子智能体定义目录注入、卸载排空与 data 保留。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginStore } from '../../../../src/host/runtime/plugins/store'
import { McpTrustStore } from '../../../../src/host/runtime/mcp/trust'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'
import { readPluginAgent } from '../../../../src/host/runtime/subagents/definitions'
import { resolveAgentType } from '../../../../src/host/runtime/subagents/policy'
import { extractZipFixture } from '../archive/archive-fixture'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })
/** 临时根直接返回原生真实路径：store 用 realpathSync.native 规范化，避免 Windows runner 8.3 短路径（RUNNER~1）与长路径失配。 */
const newRoot = (prefix: string): string => { const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-plugin-store-${prefix}-`))); roots.push(dir); return dir }
const writeJson = (path: string, value: unknown): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2)) }
const placeSkill = (root: string, name: string, description = '示例'): void => {
  mkdirSync(join(root, 'skills', name), { recursive: true })
  writeFileSync(join(root, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n正文\n`)
}
interface InstalledIndexFile { version: 1; plugins: Array<{ pluginId: string; name: string; storageKey: string; version?: string; manifestFormat: string }> }
const readIndex = (home: string): InstalledIndexFile => JSON.parse(readFileSync(join(home, 'plugins', 'installed.json'), 'utf8')) as InstalledIndexFile

/** 造一个标准 Agent Plugins 1.0.0 包：1 技能 + 1 stdio MCP */
function makePlugin(dir: string, name: string, version: string, options: { skill?: boolean; mcp?: boolean } = {}): void {
  mkdirSync(dir, { recursive: true })
  writeJson(join(dir, 'plugin.json'), { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name, version, description: `${name} 插件` })
  if (options.skill !== false) placeSkill(dir, `${name}-skill`)
  if (options.mcp !== false) writeJson(join(dir, 'mcp.json'), { $schema: 'm', mcpServers: { [name]: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'], cwd: '${PLUGIN_DATA}/work' } } })
  writeFileSync(join(dir, 'server.mjs'), `// ${name} ${version}\n`)
}

function fixture(): { root: string; home: string; trust: McpTrustStore; store: PluginStore; drains: Array<{ pluginId: string; oldStorageKey?: string }> } {
  const home = newRoot('home')
  const trust = new McpTrustStore(home)
  const drains: Array<{ pluginId: string; oldStorageKey?: string }> = []
  const store = new PluginStore(join(home, 'plugins'), trust, { extract: extractZipFixture, onDrain: (request) => { drains.push(request); return Promise.resolve() } })
  return { root: newRoot('src'), home, trust, store, drains }
}

describe('PluginStore · 安装身份与事务安装', () => {
  it('解压前拒绝膨胀声明、大小写重复和加密标记，且不留下事务目录', async () => {
    const { root, home, store } = fixture()
    const archive = join(root, 'limit.zip')
    const bytes = Buffer.from(zipSync({ 'plugin.json': new TextEncoder().encode('{}') }))
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    bytes.writeUInt32LE(150 * 1024 * 1024 + 1, central + 24)
    writeFileSync(archive, bytes)
    await expect(store.install(archive)).rejects.toThrow(/单文件.*超过/)
    writeFileSync(archive, zipSync({ 'A.txt': new Uint8Array(), 'a.txt': new Uint8Array() }))
    await expect(store.install(archive)).rejects.toThrow('重复路径')
    const encrypted = Buffer.from(zipSync({ 'plugin.json': new Uint8Array() }))
    encrypted.writeUInt16LE(1, encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8)
    writeFileSync(archive, encrypted)
    await expect(store.install(archive)).rejects.toThrow('加密条目')
    expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
  })

  it('覆盖旧升级残留孤儿后索引失败：立即删掉迁入目录，保留索引引用版本', async () => {
    const { root, home, store } = fixture(), source = join(root, 'orphan')
    makePlugin(source, 'orphan', '1.0.0'); const first = await store.install(source)
    makePlugin(source, 'orphan', '2.0.0'); const second = await store.install(source)
    const next = readIndex(home)
    // 恢复旧索引，但保留升级目录，模拟 rename 后写索引前崩溃（不跑启动对账）。
    const old = { ...next.plugins[0], version: '1.0.0', storageKey: first.storageKey }
    writeJson(join(home, 'plugins', 'installed.json'), { version: 1, plugins: [old] })
    const fresh = new PluginStore(join(home, 'plugins'), new McpTrustStore(home))
    const copy = join(root, 'copy'); cpSync(join(home, 'plugins', 'cache', 'local-orphan', second.storageKey), copy, { recursive: true })
    rmSync(join(home, 'plugins', 'installed.json')); mkdirSync(join(home, 'plugins', 'installed.json'))
    await expect(fresh.install(copy)).rejects.toThrow()
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-orphan'))).toEqual([first.storageKey])
  })
  it('目录安装：pluginId=local:<name>，storageKey=v-<slug>-<sha12>，索引原子落盘，版本目录不可变', async () => {
    const { root, home, store } = fixture()
    makePlugin(join(root, 'pdf'), 'pdf', '1.0.0')
    const result = await store.install(join(root, 'pdf'))
    expect(result.pluginId).toBe('local:pdf')
    expect(result.storageKey).toMatch(/^v-1-0-0-[a-f0-9]{12}$/)
    expect(result.skills).toEqual(['pdf-skill'])
    expect(result.mcpServers).toEqual(['pdf'])
    expect(result.diagnostics).toEqual([])
    const index = readIndex(home)
    expect(index.plugins).toHaveLength(1)
    expect(index.plugins[0]).toMatchObject({ pluginId: 'local:pdf', name: 'pdf', version: '1.0.0', manifestFormat: 'agent-plugins-1.0' })
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-pdf'))).toEqual([result.storageKey])
    expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
    const { plugins, errors } = store.list()
    expect(errors).toEqual([])
    expect(plugins[0]).toMatchObject({ pluginId: 'local:pdf', sourceKind: 'local', name: 'pdf', version: '1.0.0', enabled: true, builtin: false, uninstallable: true, storageKey: result.storageKey })
    expect(plugins[0].skills[0]).toMatchObject({ name: 'pdf-skill', qualifiedRef: 'local:pdf:pdf-skill' })
    expect(plugins[0].mcpServers[0]).toMatchObject({ serverKey: 'pdf', isolation: 'global', detail: 'node ${PLUGIN_ROOT}/server.mjs' })
    expect(plugins[0].mcpServers[0].registeredName).toMatch(/^plugin__local-pdf_[a-f0-9]{6}__pdf$/)
  })

  it('ZIP 安装（单顶层目录包）、同内容幂等复用、符号链接/穿越拒绝', async () => {
    const { root, home, store } = fixture()
    makePlugin(join(root, 'pack', 'wrapped'), 'wrapped', '2.0.0')
    const zipPath = join(root, 'wrapped.zip')
    writeFileSync(zipPath, zipSync({ 'wrapped/plugin.json': new TextEncoder().encode('{"$schema":"s","name":"wrapped","version":"2.0.0"}'), 'wrapped/skills/x/SKILL.md': new TextEncoder().encode('---\nname: x\ndescription: d\n---\n') }))
    const first = await store.install(zipPath)
    expect(first.pluginId).toBe('local:wrapped')
    expect(first.skills).toEqual(['x'])
    const second = await store.install(zipPath)
    expect(second.storageKey).toBe(first.storageKey)
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-wrapped'))).toEqual([first.storageKey])
    expect(readIndex(home).plugins).toHaveLength(1)
    const evil = join(root, 'evil.zip')
    writeFileSync(evil, zipSync({ '../escape.json': new TextEncoder().encode('{}') }))
    await expect(store.install(evil)).rejects.toThrow('非法路径')
    expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
  })

  it('升级：新 storageKey 目录，索引切换后旧版本目录由排空回调定位（data 保留），旧目录对账清理', async () => {
    const { root, home, store, drains } = fixture()
    const dir = join(root, 'up')
    makePlugin(dir, 'up', '1.0.0')
    const v1 = await store.install(dir)
    mkdirSync(join(home, 'plugins', 'data', 'local-up'), { recursive: true })
    writeFileSync(join(home, 'plugins', 'data', 'local-up', 'keep.txt'), 'data')
    makePlugin(dir, 'up', '1.1.0')
    const v2 = await store.install(dir)
    expect(v2.storageKey).not.toBe(v1.storageKey)
    expect(drains).toEqual([{ pluginId: 'local:up', oldStorageKey: v1.storageKey }])
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-up')).sort()).toEqual([v1.storageKey, v2.storageKey].sort())
    expect(store.list().plugins[0]).toMatchObject({ version: '1.1.0', storageKey: v2.storageKey })
    // 旧版本目录未被索引引用：重启对账清扫；data 目录不受影响
    expect(store.reconcile().removed).toEqual([`cache/local-up/${v1.storageKey}`])
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-up'))).toEqual([v2.storageKey])
    expect(readFileSync(join(home, 'plugins', 'data', 'local-up', 'keep.txt'), 'utf8')).toBe('data')
  })

  it('索引写盘失败回滚：新版本目录与 tx 清理，旧索引与目录无损', async () => {
    const { root, home, store } = fixture()
    const dir = join(root, 'rb')
    makePlugin(dir, 'rb', '1.0.0')
    const v1 = await store.install(dir)
    makePlugin(dir, 'rb', '2.0.0')
    // 把索引文件变成目录，让 tmp+rename 失败
    rmSync(join(home, 'plugins', 'installed.json'))
    mkdirSync(join(home, 'plugins', 'installed.json'))
    await expect(store.install(dir)).rejects.toThrow()
    rmSync(join(home, 'plugins', 'installed.json'), { recursive: true })
    writeJson(join(home, 'plugins', 'installed.json'), { version: 1, plugins: [{ pluginId: 'local:rb', name: 'rb', storageKey: v1.storageKey, contentSha256: 'x'.repeat(64), manifestFormat: 'agent-plugins-1.0', sourcePath: dir, installedAt: 'now' }] })
    expect(readdirSync(join(home, 'plugins', 'tx'))).toEqual([])
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-rb'))).toEqual([v1.storageKey])
    expect(new PluginStore(join(home, 'plugins'), new McpTrustStore(home)).list().plugins[0]).toMatchObject({ pluginId: 'local:rb', version: '1.0.0' })
  })

  it('拒绝：缺 manifest、name 非法、非目录非 zip、相对路径', async () => {
    const { root, store } = fixture()
    mkdirSync(join(root, 'empty'))
    await expect(store.install(join(root, 'empty'))).rejects.toThrow('缺少 plugin.json')
    await expect(store.install('relative/path')).rejects.toThrow('安装源不存在')
    writeFileSync(join(root, 'file.txt'), 'x')
    await expect(store.install(join(root, 'file.txt'))).rejects.toThrow('目录或 .zip')
    writeJson(join(root, 'bad', 'plugin.json'), { $schema: 's', name: 'Bad' })
    await expect(store.install(join(root, 'bad'))).rejects.toThrow('name 非法')
  })
})

describe('PluginStore · 崩溃恢复对账', () => {
  it('rename 后索引写前崩溃：孤儿版本目录、残留 staging 与 tx 日志下次启动清理；已引用目录即使残留 tx 也不误删', async () => {
    const { root, home, store } = fixture()
    makePlugin(join(root, 'a'), 'a', '1.0.0')
    const installed = await store.install(join(root, 'a'))
    // 模拟：已提交版本的 tx 残留 + 一个未提交孤儿目录 + 一个 staging
    writeJson(join(home, 'plugins', 'tx', 'left.json'), { txId: 'left', pluginId: 'local:a', storageKey: installed.storageKey })
    mkdirSync(join(home, 'plugins', 'cache', 'local-a', 'v-9-0-0-000000000000'))
    mkdirSync(join(home, 'plugins', 'cache', 'local-a', '.staging-deadbeef'))
    mkdirSync(join(home, 'plugins', 'cache', 'local-ghost', 'v-0-0-1-111111111111'), { recursive: true })
    const fresh = new PluginStore(join(home, 'plugins'), new McpTrustStore(home))
    const { removed, errors } = fresh.reconcile()
    expect(errors).toEqual([])
    expect(removed.sort()).toEqual(['cache/local-a/.staging-deadbeef', 'cache/local-a/v-9-0-0-000000000000', 'cache/local-ghost/v-0-0-1-111111111111', 'tx/left.json'].sort())
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-a'))).toEqual([installed.storageKey])
    expect(readdirSync(join(home, 'plugins', 'cache'))).toEqual(['local-a'])
    expect(fresh.list().plugins.map((p) => p.pluginId)).toEqual(['local:a'])
  })

  it('索引损坏：跳过孤儿清扫（不误删任何缓存目录）并带诊断', () => {
    const { home } = fixture()
    mkdirSync(join(home, 'plugins', 'cache', 'local-x', 'v-1-0-0-aaaaaaaaaaaa'), { recursive: true })
    writeFileSync(join(home, 'plugins', 'installed.json'), '{ broken')
    const fresh = new PluginStore(join(home, 'plugins'), new McpTrustStore(home))
    const { removed, errors } = fresh.reconcile()
    expect(removed).toEqual([])
    expect(errors[0]).toContain('损坏')
    expect(readdirSync(join(home, 'plugins', 'cache', 'local-x'))).toEqual(['v-1-0-0-aaaaaaaaaaaa'])
  })
})

describe('PluginStore · 两级启停与卸载', () => {
  it.each(['1.0.0', '2.0.0'])('卸载排空未完成时重装 %s 与启停排队，旧清理不删除新版本/新数据', async version => {
    const home = newRoot('serial-home'), source = newRoot('serial-source')
    let finish!: () => void, entered!: () => void
    const draining = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { finish = resolve })
    const store = new PluginStore(join(home, 'plugins'), new McpTrustStore(home), { onDrain: () => { entered(); return gate } })
    makePlugin(source, 'serial', '1.0.0')
    const first = await store.install(source)
    const data = store.dataDirFor(first.pluginId)
    mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'old.txt'), 'old')
    // 旧升级缓存故意保留，卸载不能整删父目录。
    const unrelated = join(home, 'plugins', 'cache', 'local-serial', 'v-old-unrelated')
    mkdirSync(unrelated)
    const removed = store.uninstall({ pluginId: first.pluginId, deleteData: true })
    await draining
    expect(store.list().plugins).toEqual([])
    makePlugin(source, 'serial', version)
    const installed = store.install(source)
    const enabled = store.setEnabled({ pluginId: first.pluginId, scope: 'user', value: 'disabled' })
    const completed = vi.fn()
    void installed.then(completed)
    await Promise.resolve()
    expect(completed).not.toHaveBeenCalled()
    expect(existsSync(join(data, 'old.txt'))).toBe(true)
    finish()
    await removed
    const next = await installed
    await enabled
    expect(existsSync(join(home, 'plugins', 'cache', 'local-serial', next.storageKey, 'plugin.json'))).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(data)).toBe(false)
    mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'new.txt'), 'new')
    await store.drain()
    expect(readFileSync(join(data, 'new.txt'), 'utf8')).toBe('new')
    expect(store.list().plugins[0]).toMatchObject({ storageKey: next.storageKey, enabled: false })
  })

  it.each(['sync', 'async'] as const)('排空 %s 失败保留旧字节并记录诊断，后续写序列仍可继续', async kind => {
    const home = newRoot('failed-drain'), source = newRoot('failed-source')
    const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const store = new PluginStore(join(home, 'plugins'), new McpTrustStore(home), { onDrain: () => {
      if (kind === 'sync') throw new Error('drain failed')
      return Promise.reject(new Error('drain failed'))
    } })
    try {
      makePlugin(source, 'keep', '1.0.0')
      const previous = await store.install(source)
      const data = store.dataDirFor(previous.pluginId)
      mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'keep.txt'), 'keep')
      await store.uninstall({ pluginId: previous.pluginId, deleteData: true })
      expect(store.list().plugins).toEqual([])
      expect(existsSync(join(home, 'plugins', 'cache', 'local-keep', previous.storageKey))).toBe(true)
      expect(readFileSync(join(data, 'keep.txt'), 'utf8')).toBe('keep')
      expect(log.mock.calls.some(([text]) => String(text).includes('排空失败'))).toBe(true)
      makePlugin(source, 'keep', '2.0.0')
      expect((await store.install(source)).version).toBe('2.0.0')
    } finally { log.mockRestore() }
  })
  it('user 禁用 / 项目覆盖 / inherit 回落；写盘后才发布；不存在的 pluginId 拒绝', async () => {
    const { root, home, store } = fixture()
    makePlugin(join(root, 'p'), 'p', '1.0.0')
    await store.install(join(root, 'p'))
    const events: string[] = []
    store.subscribe((reason, id) => events.push(`${reason}:${id ?? ''}`))
    await store.setEnabled({ pluginId: 'local:p', scope: 'user', value: 'disabled' })
    expect(JSON.parse(readFileSync(join(home, 'plugins', 'state.json'), 'utf8')) as { disabled: string[] }).toEqual({ disabled: ['local:p'] })
    expect(store.list().plugins[0]).toMatchObject({ enabled: false, userDisabled: true })
    expect(store.skillRoots([])).toEqual([])
    expect(store.mcpEntries().entries).toEqual([])
    const project = newRoot('project')
    await store.setEnabled({ pluginId: 'local:p', scope: 'project', cwd: project, value: 'enabled' })
    expect(JSON.parse(readFileSync(join(project, '.cogent', 'plugins.json'), 'utf8')) as { enabledById: Record<string, boolean> }).toEqual({ enabledById: { 'local:p': true } })
    expect(store.list(project).plugins[0]).toMatchObject({ enabled: true, userDisabled: true, override: true })
    expect(store.list().plugins[0].enabled).toBe(false)
    await store.setEnabled({ pluginId: 'local:p', scope: 'project', cwd: project, value: 'inherit' })
    expect(store.list(project).plugins[0].enabled).toBe(false)
    expect(store.list(project).plugins[0].override).toBeUndefined()
    expect(events).toEqual(['disabled:local:p', 'enabled:local:p', 'disabled:local:p'])
    await expect(store.setEnabled({ pluginId: 'local:nope', scope: 'user', value: 'disabled' })).rejects.toThrow('不存在')
    await expect(store.setEnabled({ pluginId: 'local:p', scope: 'user', value: 'inherit' })).rejects.toThrow('inherit')
  })

  it('卸载：拒绝 bundled；排空后回收版本目录；data 默认保留、显式 deleteData 才清理；user 禁用名单同步清理', async () => {
    const { root, home, store, drains } = fixture()
    makePlugin(join(root, 'u'), 'u', '1.0.0')
    const installed = await store.install(join(root, 'u'))
    await store.setEnabled({ pluginId: 'local:u', scope: 'user', value: 'disabled' })
    mkdirSync(join(home, 'plugins', 'data', 'local-u'), { recursive: true })
    await expect(store.uninstall({ pluginId: 'bundled:x' })).rejects.toThrow('不可卸载')
    await expect(store.uninstall({ pluginId: 'dev:abcd:efgh:u' })).rejects.toThrow('不是已安装')
    await store.uninstall({ pluginId: 'local:u' })
    expect(drains).toEqual([{ pluginId: 'local:u', oldStorageKey: installed.storageKey }])
    expect(store.list().plugins).toEqual([])
    expect(JSON.parse(readFileSync(join(home, 'plugins', 'state.json'), 'utf8')) as { disabled: string[] }).toEqual({ disabled: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readdirSync(join(home, 'plugins', 'cache'))).toEqual([])
    expect(readdirSync(join(home, 'plugins', 'data'))).toEqual(['local-u'])
    await store.install(join(root, 'u'))
    await store.uninstall({ pluginId: 'local:u', deleteData: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readdirSync(join(home, 'plugins', 'data'))).toEqual([])
  })
})

describe('PluginStore · 发现合并、开发目录与信任', () => {
  it('同长度同时间戳改写定义仍撤销信任；二次复核变更从未写入 trust', async () => {
    const { home, store, trust } = fixture(), project = newRoot('fresh'), root = join(project, 'dev')
    makePlugin(root, 'fresh', '1.0.0'); writeJson(join(project, '.cogent', 'plugins.json'), { dirs: ['dev'] })
    const projects = { get: () => ({ cwds: [project] }) }
    const plugin = store.list(project, 'p').plugins[0], params = { projectId: 'p', cwd: project, pluginId: plugin.pluginId, snapshotSha256: plugin.pendingTrust!.snapshotSha256, decision: 'trust' as const }
    await store.decideTrust(params, projects)
    const path = join(root, 'mcp.json'), original = readFileSync(path, 'utf8'), stats = statSync(path)
    writeFileSync(path, original.replace('node', 'ruby')); utimesSync(path, stats.atime, stats.mtime)
    expect(store.mcpEntries(project, 'p').entries[0].trusted).toBe(false)
    const latest = store.list(project, 'p').plugins[0]
    const write = vi.spyOn(trust, 'decidePlugin'), digest = store.snapshotDigest.bind(store)
    let reads = 0
    const spy = vi.spyOn(store, 'snapshotDigest').mockImplementation(value => {
      const result = digest(value)
      if (++reads === 2) writeFileSync(path, original.replace('node', 'java'))
      return result
    })
    await expect(store.decideTrust({ ...params, snapshotSha256: latest.pendingTrust!.snapshotSha256 }, projects)).rejects.toThrow('审阅期间变更')
    expect(write).not.toHaveBeenCalled(); spy.mockRestore()
    expect(new McpTrustStore(home).isTrustedPlugin('p', plugin.pluginId, latest.pendingTrust!.snapshotSha256, 'fresh')).toBe(false)
  })
  it('bundled + local + dev 合并视图；同名先到先得并记冲突；dev 的 pluginId 含根哈希', async () => {
    const { root, home } = fixture()
    const bundled = newRoot('bundled')
    makePlugin(join(bundled, 'pdf'), 'pdf', '0.2.0')
    const bundledStore = new PluginStore(join(home, 'plugins'), new McpTrustStore(home), { bundledDir: bundled })
    makePlugin(join(root, 'local-pdf'), 'pdf', '9.9.9')
    await bundledStore.install(join(root, 'local-pdf'))
    const project = newRoot('project')
    makePlugin(join(project, 'dev-plugins', 'sheets'), 'sheets', '0.1.0')
    makePlugin(join(project, 'dev-plugins', 'dup-a'), 'dup', '1.0.0')
    makePlugin(join(project, 'dev-plugins', 'dup-b'), 'dup', '2.0.0')
    writeJson(join(project, '.cogent', 'plugins.json'), { dirs: ['dev-plugins/sheets', 'dev-plugins/dup-a', 'dev-plugins/dup-b', 'dev-plugins/missing'] })
    const { plugins, errors } = bundledStore.list(project, 'proj-1')
    expect(plugins.map((p) => [p.pluginId, p.sourceKind])).toEqual([
      ['bundled:pdf', 'bundled'], ['local:pdf', 'local'], [expect.stringMatching(/^dev:[a-f0-9]{8}:sheets$/), 'dev'], [expect.stringMatching(/^dev:[a-f0-9]{8}:dup$/), 'dev']
    ])
    expect(plugins[2].builtin).toBe(false)
    expect(plugins[2].uninstallable).toBe(true)
    expect(plugins[3].version).toBe('1.0.0')
    expect(errors.some((e) => e.includes('重复声明插件 "dup"'))).toBe(true)
    expect(errors.some((e) => e.includes('项目插件目录不存在') && e.includes('missing'))).toBe(true)
    // 用户视图看不到 dev 插件
    expect(bundledStore.list().plugins.map((p) => p.sourceKind)).toEqual(['bundled', 'local'])
  })

  it('dev 来源 MCP 需项目信任：pendingTrust 带快照；裁决后受信；文件变更即失效；技能不受信任影响', async () => {
    const { home, store } = fixture()
    const project = newRoot('project')
    makePlugin(join(project, 'dev-plugins', 'tool'), 'tool', '1.0.0')
    writeJson(join(project, '.cogent', 'plugins.json'), { dirs: ['dev-plugins/tool'] })
    const projects = { get: (id: string) => (id === 'proj-1' ? { cwds: [project] } : undefined) }
    let plugin = store.list(project, 'proj-1').plugins[0]
    expect(plugin.sourceKind).toBe('dev')
    expect(plugin.pendingTrust?.snapshotSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(plugin.pendingTrust?.servers).toEqual([{ name: 'tool', type: 'stdio', detail: 'node ${PLUGIN_ROOT}/server.mjs', envKeys: [], headerKeys: [] }])
    const entries = store.mcpEntries(project, 'proj-1').entries
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ origin: 'plugin', trusted: false, scope: 'global' })
    expect(entries[0].plugin).toMatchObject({ pluginId: plugin.pluginId, serverKey: 'tool', isolation: 'global' })
    // 技能根照常注入（技能是只读文本，与 MCP 可执行定义的信任分离）
    expect(store.skillRoots([project]).map((s) => s.pluginId)).toEqual([plugin.pluginId])
    await expect(store.decideTrust({ projectId: 'proj-1', cwd: project, pluginId: plugin.pluginId, snapshotSha256: 'f'.repeat(64), decision: 'trust' }, projects)).rejects.toThrow('已变更')
    await expect(store.decideTrust({ projectId: 'proj-1', cwd: project, pluginId: 'local:nothing', snapshotSha256: 'f'.repeat(64), decision: 'trust' }, projects)).rejects.toThrow('不是该项目登记')
    await store.decideTrust({ projectId: 'proj-1', cwd: project, pluginId: plugin.pluginId, snapshotSha256: plugin.pendingTrust!.snapshotSha256, decision: 'trust' }, projects)
    expect(store.list(project, 'proj-1').plugins[0].pendingTrust).toBeUndefined()
    expect(store.mcpEntries(project, 'proj-1').entries[0].trusted).toBe(true)
    // 新信任账本实例可恢复（持久化）
    expect(new McpTrustStore(home).isTrustedPlugin('proj-1', plugin.pluginId, plugin.pendingTrust!.snapshotSha256, 'tool')).toBe(true)
    // 任意相关文件变更 → 快照变化 → 旧授权自动失效
    writeJson(join(project, 'dev-plugins', 'tool', 'mcp.json'), { mcpServers: { tool: { type: 'stdio', command: 'python' } } })
    plugin = store.list(project, 'proj-1').plugins[0]
    expect(plugin.pendingTrust).toBeDefined()
    expect(store.mcpEntries(project, 'proj-1').entries[0].trusted).toBe(false)
  })

  it('McpConfigStore 合并序 {...插件, ...用户, ...项目}：插件条目不回写用户 mcp.json；命名空间碰撞时插件让位', async () => {
    const { root, home, store } = fixture()
    makePlugin(join(root, 'm'), 'm', '1.0.0')
    const result = await store.install(join(root, 'm'))
    const config = new McpConfigStore(home)
    config.setPluginProvider((cwd, projectId) => store.mcpEntries(cwd, projectId))
    const resolved = config.resolve()
    expect(resolved.servers.map((s) => [s.name, s.origin])).toEqual([[result.mcpServers.length ? expect.stringMatching(/^plugin__local-m_/) : '', 'plugin']])
    expect(resolved.errors).toEqual([])
    expect(config.list().servers[0]).toMatchObject({ pluginId: 'local:m', pluginServerKey: 'm' })
    // 用户文件与插件同名 server：用户覆盖（同名）；清洗后命名空间碰撞：插件让位并记诊断
    const registered = resolved.servers[0].name
    writeJson(join(home, 'mcp.json'), { mcpServers: { [registered]: { command: 'user-node' } } })
    const overridden = config.resolve()
    expect(overridden.servers[0]).toMatchObject({ origin: 'user', source: join(home, 'mcp.json') })
    expect(overridden.servers).toHaveLength(1)
    expect(config.list().servers[0].pluginId).toBeUndefined()
    // mcpNamespace 只把 - 归一为 _：改一个连字符为下划线即构成真实碰撞
    writeJson(join(home, 'mcp.json'), { mcpServers: { [registered.replace('-', '_')]: { command: 'user-node' } } })
    const collision = config.resolve()
    expect(collision.servers.map((s) => s.origin)).toEqual(['user'])
    expect(collision.errors.some((e) => e.includes('命名空间冲突') && e.includes('插件定义'))).toBe(true)
    // 插件定义绝不回写进用户 mcp.json
    expect(readFileSync(join(home, 'mcp.json'), 'utf8')).not.toContain('PLUGIN_ROOT')
  })

  it('read 返回完整 MCP 定义；revealTarget 返回真实根；refreshDevDir 清缓存', async () => {
    const { root, home, store } = fixture()
    makePlugin(join(root, 'r'), 'r', '1.0.0')
    const installed = await store.install(join(root, 'r'))
    const detail = store.read('local:r')
    expect(detail.mcpDefs[0].serverKey).toBe('r')
    expect(detail.mcpDefs[0].registeredName).toMatch(/^plugin__local-r_[a-f0-9]{6}__r$/)
    expect(detail.mcpDefs[0].def).toMatchObject({ type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'] })
    // local 来源打开的是不可变版本缓存目录（而非安装源目录）
    expect(store.revealTarget('local:r')).toBe(join(home, 'plugins', 'cache', 'local-r', installed.storageKey))
    expect(() => store.revealTarget('local:nope')).toThrow('不存在')
    const events: string[] = []
    store.subscribe((reason) => events.push(reason))
    await store.refreshDevDir()
    expect(events).toEqual(['refresh'])
    expect(installed.pluginId).toBe('local:r')
  })
})

describe('PluginStore · 子智能体投影', () => {
  const placeAgent = (dir: string, file: string, frontmatter: string): void => {
    mkdirSync(join(dir, 'agents'), { recursive: true })
    writeFileSync(join(dir, 'agents', file), `---\n${frontmatter}\n---\n\n你是审查者。\n`)
  }

  it('agents/*.md 经注入的解析列出限定名与描述，坏定义只进诊断；定义目录只交给子会话座且只给已启用的插件', async () => {
    const { root, home, trust } = fixture()
    const source = join(root, 'team')
    makePlugin(source, 'team', '1.0.0', { skill: false, mcp: false })
    placeAgent(source, 'reviewer.md', 'name: reviewer\ndescription: 审查改动')
    placeAgent(source, 'code-review.md', 'description: 名字取文件名')
    placeAgent(source, 'broken.md', 'name: broken')
    writeFileSync(join(source, 'agents', 'notes.txt'), '不是定义')
    // 未注入解析（插件座单独使用）：只按文件名列出，不解析也不诊断
    const bare = new PluginStore(join(home, 'plugins'), trust, { extract: extractZipFixture })
    const installed = await bare.install(source)
    expect(installed.agents).toEqual(['local:team:broken', 'local:team:code-review', 'local:team:reviewer'])
    expect(installed.diagnostics).toEqual([])
    expect(bare.list().plugins[0].agents?.map((agent) => agent.name)).toEqual(['broken', 'code-review', 'reviewer'])
    // 注入子会话座的解析（host-main 的接法）：坏定义不进清单，诊断带着原因
    const store = new PluginStore(join(home, 'plugins'), trust, { parseAgent: readPluginAgent })
    const [plugin] = store.list().plugins
    expect(plugin.diagnostics).toEqual([{ level: 'warn', component: 'agents', code: 'agent_invalid', message: 'agents/broken.md：缺少必填的 description' }])
    const cache = join(home, 'plugins', 'cache', 'local-team', installed.storageKey, 'agents')
    expect(plugin.agents).toEqual([
      { name: 'code-review', qualifiedRef: 'local:team:code-review', description: '名字取文件名', path: join(cache, 'code-review.md') },
      { name: 'reviewer', qualifiedRef: 'local:team:reviewer', description: '审查改动', path: join(cache, 'reviewer.md') }
    ])
    expect(store.agentRoots([])).toEqual([{ pluginId: 'local:team', dir: cache }])
    // 子会话座按这份目录发现：限定名可直接点名，裸名在全插件集内唯一时是别名
    const registry = new AgentRegistry(join(home, 'host'), { pluginRoots: (cwds) => store.agentRoots(cwds) })
    expect(registry.list().agents.filter((agent) => agent.source === 'plugin').map((agent) => agent.name)).toEqual(['local:team:code-review', 'local:team:reviewer'])
    expect(resolveAgentType('reviewer', registry.snapshot([]).agents)).toMatchObject({ ok: true, definition: { name: 'local:team:reviewer', source: 'plugin' } })
    await store.setEnabled({ pluginId: 'local:team', scope: 'user', value: 'disabled' })
    expect(store.agentRoots([])).toEqual([])
    expect(registry.list().agents.some((agent) => agent.source === 'plugin')).toBe(false)
  })
})
