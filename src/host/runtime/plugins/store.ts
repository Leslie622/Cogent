/**
 * 插件 store（docs/模块/插件座.md & docs/计划/插件座实现.md §4）：Host 单写者。
 *
 * 职责：发现（bundled + installed.json 索引 + 项目 .cogent/plugins.json dirs）、多格式
 * 解析/适配（plugin-manifest）、事务安装/卸载与全状态崩溃恢复、版本缓存排空、两级启停、
 * 安装身份与诊断。技能/MCP/子智能体组件只产出投影：技能根交给 SkillStore 第 2 级，MCP 定义交给
 * McpConfigStore 合并（绝不把插件定义回写进用户 mcp.json），子智能体定义目录交给子会话座。
 *
 * 存储布局（§4.3）：
 *   ~/.cogent/plugins/installed.json     唯一索引权威（tmp+rename 原子写）
 *   ~/.cogent/plugins/tx/<txId>.json      安装事务意图日志（提交后删除）
 *   ~/.cogent/plugins/cache/<safePluginId>/<storageKey>/   不可变版本快照
 *   ~/.cogent/plugins/data/<safePluginId>/                持久数据 ${PLUGIN_DATA}
 *   ~/.cogent/plugins/state.json         user 级禁用名单
 *   <workspace>/.cogent/plugins.json     { enabledById, dirs? } 项目级覆盖与开发目录
 *
 * 身份（§4.2）：pluginId = bundled:<name> | local:<name> | dev:<rootHash8>:<name>；
 * storageKey = v-<slug>-<sha12>；rawVersion 只展示绝不拼路径。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { appendRotatingLog } from '../../../node/rotating-log'
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent'
import type {
  PluginAgentComponent, PluginDescriptor, PluginDiagnostic, PluginDetail, PluginInstallResult, PluginListResult, PluginManifestFormat,
  PluginMcpComponent, PluginSetEnabledParams, PluginSourceKind, PluginTrustDecideParams, PluginUninstallParams,
  McpServerDef
} from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import { parseMcpServerDefinition, mcpDefToRaw, type CogentMcpEntry, type PluginMcpSource } from '../mcp/config'
import { mcpFileDigest, writeMcpFileAtomically, type McpTrustStore } from '../mcp/trust'
import { validateSkillName } from '../skills/store'
import {
  buildPluginId, isInsideDirectory, nativeRealpath, parsePluginManifest, pluginStorageKey, qualifiedSkillRef,
  safePluginId, sanitizePluginName, type PluginAgentParse, type PluginAgentRoot, type PluginManifestResolution, type PluginSkillRoot
} from './manifest'
import type { McpPluginContext } from '../mcp/env'
import { extractArchive, type ArchiveExtract } from '../archive/client'

/** 办公包单独设定压缩/展开限额，不套用技能 ZIP 小限额（§4.3 第 1 条） */
const MAX_INSTALL_ZIP_BYTES = 200 * 1024 * 1024
const MAX_INSTALL_UNZIPPED_BYTES = 600 * 1024 * 1024
const MAX_INSTALL_SINGLE_FILE_BYTES = 150 * 1024 * 1024
const MAX_INSTALL_FILE_COUNT = 5000

export interface InstalledRecord {
  pluginId: string
  name: string
  storageKey: string
  contentSha256: string
  version?: string
  manifestFormat: PluginManifestFormat
  sourcePath: string
  installedAt: string
}

interface InstalledIndex { version: 1; plugins: InstalledRecord[] }
interface UserState { disabled: string[] }
interface ProjectState { enabledById: Record<string, boolean>; dirs: string[] }

export interface PluginDrainRequest {
  pluginId: string
  /** 被替换/卸载的旧版本目录；缺省 = 整个插件下线 */
  oldStorageKey?: string
}

export type { PluginAgentRoot, PluginSkillRoot }

export interface PluginStoreOptions {
  /** Host 共用后台归档服务；源码测试显式注入同合同适配器。 */
  extract?: ArchiveExtract
  bundledDir?: string
  /** 升级/卸载提交索引后回调：Host 据此关闭旧版本 MCP 连接与活面板实例 */
  onDrain?: (request: PluginDrainRequest) => Promise<void>
  /**
   * 子智能体定义文件的解析（子会话座经 host-main 注入，插件座不依赖那座）：管理页据此列出名字与描述、
   * 把坏文件记进诊断。未注入时只按文件名列出，不解析也不诊断。
   */
  parseAgent?: (path: string, pluginId: string) => PluginAgentParse
}

interface InternalPlugin extends PluginDescriptor {
  /** 插件里可用的子智能体定义（坏文件不进清单，只进 diagnostics） */
  agents: PluginAgentComponent[]
  priority: number
  resolution: PluginManifestResolution
  mcpDefs: Array<{ serverKey: string; def: McpServerDef; isolation: 'global' | 'workspace' }>
  fileDigests: Array<{ relPath: string; sha256: string }>
  contentSha256?: string
}

interface ParsedCacheEntry { signature: string; value: PluginManifestResolution | { fatal: PluginDiagnostic[] } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }

function invalid(errors: string[]): never { throw new ProtocolError(RpcErrorCode.InvalidParams, errors.join('；')) }

function readJsonState<T>(path: string, check: (value: unknown) => T | undefined): { state: T; error?: string } {
  if (!existsSync(path)) return { state: check({}) as T }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    const state = check(parsed)
    if (state === undefined) return { state: check({}) as T, error: `${path}: 形状不符` }
    return { state }
  } catch (error) {
    // 损坏资料没有任何效力；诊断随列表返回，不阻断其他业务恢复
    return { state: check({}) as T, error: `${path}: ${errorText(error)}` }
  }
}

const checkUserState = (value: unknown): UserState | undefined => {
  if (!isRecord(value)) return undefined
  const disabled = value.disabled
  if (disabled === undefined) return { disabled: [] }
  if (!Array.isArray(disabled) || disabled.some((item) => typeof item !== 'string')) return undefined
  return { disabled: disabled as string[] }
}
const checkProjectState = (value: unknown): ProjectState | undefined => {
  if (!isRecord(value)) return undefined
  const enabledById = value.enabledById
  const dirs = value.dirs
  if (enabledById !== undefined && (!isRecord(enabledById) || Object.values(enabledById).some((v) => typeof v !== 'boolean'))) return undefined
  if (dirs !== undefined && (!Array.isArray(dirs) || dirs.some((d) => typeof d !== 'string' || d.length === 0))) return undefined
  return { enabledById: { ...(enabledById as Record<string, boolean> | undefined) }, dirs: (dirs as string[] | undefined) ?? [] }
}
const checkInstalledIndex = (value: unknown): InstalledIndex | undefined => {
  if (typeof value !== 'object' || value === null) return undefined
  if (Object.keys(value).length === 0) return { version: 1, plugins: [] }
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.plugins)) return undefined
  for (const record of value.plugins) {
    if (!isRecord(record) || typeof record.pluginId !== 'string' || typeof record.storageKey !== 'string'
      || typeof record.name !== 'string' || typeof record.contentSha256 !== 'string' || !/^v-[a-z0-9-]+-[a-f0-9]{12}$/.test(record.storageKey)) return undefined
  }
  return { version: 1, plugins: value.plugins as unknown as InstalledRecord[] }
}

/** 目录内容摘要：对 (relPath, sha256) 排序后哈希，与遍历顺序无关 */
function contentDigest(dir: string): { digest: string; files: Array<{ relPath: string; sha256: string }> } {
  const files: Array<{ relPath: string; sha256: string }> = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      const rel = relative(dir, full).split(sep).join('/')
      if (entry.isSymbolicLink()) throw new ProtocolError(RpcErrorCode.InvalidParams, `插件包含符号链接（已拒绝）：${rel}`)
      if (entry.isDirectory()) { walk(full); continue }
      files.push({ relPath: rel, sha256: mcpFileDigest(readFileSync(full)) })
    }
  }
  walk(dir)
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  return { digest, files }
}

function mcpDetail(def: McpServerDef): string {
  return def.type === 'stdio' ? [def.command, ...(def.args ?? [])].join(' ') : def.url
}

function registeredServerName(pluginId: string, serverKey: string): string {
  const idHash6 = createHash('sha256').update(pluginId).digest('hex').slice(0, 6)
  return `plugin__${sanitizePluginName(pluginId)}_${idHash6}__${sanitizePluginName(serverKey)}`
}

type PluginChangeReason = 'install' | 'uninstall' | 'enabled' | 'disabled' | 'refresh' | 'trust'
type PluginChangeListener = (reason: PluginChangeReason, pluginId: string | undefined) => void

export class PluginStore {
  private readonly cacheRoot: string
  private readonly dataRoot: string
  private readonly txRoot: string
  private readonly indexFile: string
  private readonly userStateFile: string
  private readonly bundledDir?: string
  private readonly parsed = new Map<string, ParsedCacheEntry>()
  private readonly listeners = new Set<PluginChangeListener>()
  private readonly installed: InstalledRecord[]
  /** 索引损坏时置 true：启动对账不得把未索引目录当孤儿清扫 */
  private indexCorrupt = false
  private writes: Promise<void> = Promise.resolve()

  constructor(root: string, private readonly trust: McpTrustStore, private readonly options: PluginStoreOptions = {}) {
    this.cacheRoot = join(root, 'cache')
    this.dataRoot = join(root, 'data')
    this.txRoot = join(root, 'tx')
    this.indexFile = join(root, 'installed.json')
    this.userStateFile = join(root, 'state.json')
    this.bundledDir = options.bundledDir
    const { state, error } = readJsonState(this.indexFile, checkInstalledIndex)
    this.installed = state.plugins
    if (error !== undefined) {
      this.indexCorrupt = true
      process.stderr.write(`[plugins] installed.json 无法解析，跳过孤儿清扫：${error}\n`)
    }
  }

  subscribe(listener: PluginChangeListener): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  /** 安装绕过 RPC handler，因此写序列必须由持有索引的 store 自己维护。失败只交给本次调用，不阻断后续操作。 */
  private mutate<T>(operation: () => T | Promise<T>): Promise<T> {
    const current = this.writes.then(operation)
    this.writes = current.then(() => {}, () => {})
    return current
  }
  drain(): Promise<void> { return this.writes }
  private emit(reason: PluginChangeReason, pluginId?: string): void {
    const record = this.installed.find(item => item.pluginId === pluginId)
    try {
      mkdirSync(dirname(this.indexFile), { recursive: true })
      const kind = { install: 'plugin.installed', uninstall: 'plugin.uninstalled', enabled: 'plugin.enabled', disabled: 'plugin.disabled', refresh: 'plugin.diagnostic', trust: 'plugin.diagnostic' }[reason]
      appendRotatingLog(join(dirname(this.indexFile), 'audit.jsonl'), { at: new Date().toISOString(), kind, reason, pluginId, ...(record === undefined ? {} : { version: record.version, storageKey: record.storageKey, contentSha256: record.contentSha256, sourcePath: record.sourcePath }) })
    } catch (error) { process.stderr.write(`[plugins] 变更已提交，但审计写入失败：${errorText(error)}\n`) }
    for (const listener of this.listeners) listener(reason, pluginId)
  }

  /** 启动对账清扫（§4.3 第 6 步）：以 installed.json 为权威，清 .staging-*、tx/*.json 与孤儿版本目录 */
  reconcile(): { removed: string[]; errors: string[] } {
    const removed: string[] = []
    const errors: string[] = []
    if (this.indexCorrupt) { errors.push(`${this.indexFile}: 损坏，已跳过对账清扫（不会误删任何缓存目录）`); return { removed, errors } }
    const referenced = new Set(this.installed.map((record) => `${safePluginId(record.pluginId)}${sep}${record.storageKey}`))
    // 事务日志与解压临时目录：凡索引已引用的版本目录绝不误删，tx 下的残留本身可清
    if (existsSync(this.txRoot)) {
      for (const entry of readdirSync(this.txRoot)) {
        if (!entry.endsWith('.json') && !entry.startsWith('.extract-')) continue
        try { rmSync(join(this.txRoot, entry), { recursive: true, force: true }); removed.push(`tx/${entry}`) }
        catch (error) { errors.push(`tx/${entry}: 清理失败（${errorText(error)}），下次启动重试`) }
      }
    }
    if (existsSync(this.cacheRoot)) {
      for (const safeId of readdirSync(this.cacheRoot)) {
        const pluginDir = join(this.cacheRoot, safeId)
        if (!statSync(pluginDir).isDirectory()) continue
        let kept = 0
        for (const entry of readdirSync(pluginDir)) {
          const full = join(pluginDir, entry)
          const keep = !entry.startsWith('.staging-') && referenced.has(`${safeId}${sep}${entry}`)
          if (keep) { kept++; continue }
          try { rmSync(full, { recursive: true, force: true }); removed.push(`cache/${safeId}/${entry}`) }
          catch (error) { errors.push(`cache/${safeId}/${entry}: 占用中待下次启动重试（${errorText(error)}）`); kept++ }
        }
        // 空壳插件目录一并清理
        if (kept === 0) rmSync(pluginDir, { recursive: true, force: true })
      }
    }
    for (const item of removed) process.stderr.write(`[plugins] 对账清理：${item}\n`)
    return { removed, errors }
  }

  private projectFile(cwd: string): string { return join(cwd, '.cogent', 'plugins.json') }

  private readProjectState(cwd: string | undefined): { state: ProjectState; error?: string } {
    if (cwd === undefined || !existsSync(this.projectFile(cwd))) return { state: { enabledById: {}, dirs: [] } }
    return readJsonState(this.projectFile(cwd), checkProjectState)
  }

  private parseCached(root: string): ParsedCacheEntry['value'] {
    const manifestPath = [join(root, 'plugin.json'), join(root, '.claude-plugin', 'plugin.json'), join(root, '.codex-plugin', 'plugin.json'), join(root, '.zcode-plugin', 'plugin.json')].find((path) => existsSync(path))
    const signatureParts = [manifestPath ?? '']
    const cached = this.parsed.get(root)
    const probe = [join(root, 'mcp.json'), join(root, '.mcp.json')]
    if (cached !== undefined && 'snapshotFiles' in cached.value) probe.push(...cached.value.snapshotFiles.map((rel) => join(root, rel)))
    for (const path of [manifestPath, ...probe]) {
      if (path === undefined || !existsSync(path)) { signatureParts.push('-'); continue }
      const st = statSync(path)
      signatureParts.push(`${st.mtimeMs}:${st.size}`)
    }
    const signature = signatureParts.join('|')
    if (cached !== undefined && cached.signature === signature) return cached.value
    const value = parsePluginManifest(root)
    this.parsed.set(root, { signature, value: value.ok ? value.resolution : { fatal: value.diagnostics } })
    return this.parsed.get(root)!.value
  }

  invalidate(root?: string): void { if (root === undefined) this.parsed.clear(); else this.parsed.delete(root) }

  private build(sourceKind: PluginSourceKind, root: string, priority: number, storageKey?: string, contentSha256?: string): InternalPlugin | { fatal: PluginDiagnostic[] } {
    // 外部编辑可保留时间戳或替换软链；开发目录的信任边界必须重读磁盘。
    if (sourceKind === 'dev') this.invalidate(root)
    const parsed = this.parseCached(root)
    if (!('snapshotFiles' in parsed)) return { fatal: parsed.fatal }
    const resolution = parsed
    const rootHash8 = createHash('sha256').update(resolution.root).digest('hex').slice(0, 8)
    const pluginId = buildPluginId(sourceKind, resolution.name, rootHash8)
    const safeId = safePluginId(pluginId)
    const dataDir = join(this.dataRoot, safeId)
    const diagnostics: PluginDiagnostic[] = [...resolution.diagnostics]
    // ———— 技能组件：仅扫一级子目录，单个损坏只隔离该技能 ————
    const skills: PluginDescriptor['skills'] = []
    for (const dir of resolution.skillDirs) {
      let entries: import('node:fs').Dirent[]
      try { entries = readdirSync(dir, { withFileTypes: true }) }
      catch (error) { diagnostics.push({ level: 'warn', component: 'skills', code: 'skill_dir_unreadable', message: `${dir}: ${errorText(error)}` }); continue }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const skillDir = join(dir, entry.name)
        if (!isInsideDirectory(resolution.root, skillDir)) { diagnostics.push({ level: 'warn', component: 'skills', code: 'skill_dir_invalid', message: `技能目录逃逸包根，已忽略：${entry.name}` }); continue }
        const loaded = loadSkillsFromDir({ dir: skillDir, source: 'plugin' })
        if (loaded.skills.length === 0) {
          if (loaded.diagnostics.length > 0) diagnostics.push({ level: 'warn', component: 'skills', code: 'skill_invalid', message: `${relative(resolution.root, skillDir).split(sep).join('/')}：${loaded.diagnostics.map((d) => d.message).join('；')}` })
          continue
        }
        for (const skill of loaded.skills) {
          const nameErrors = validateSkillName(skill.name)
          if (nameErrors.length > 0) { diagnostics.push({ level: 'warn', component: 'skills', code: 'skill_invalid', message: `${entry.name}：${nameErrors.join('；')}` }); continue }
          if (skills.some((s) => s.name === skill.name)) { diagnostics.push({ level: 'warn', component: 'skills', code: 'skill_duplicate', message: `插件内技能同名，已忽略后者：${skill.name}` }); continue }
          skills.push({ name: skill.name, qualifiedRef: qualifiedSkillRef(pluginId, skill.name), dir: skill.baseDir })
        }
      }
    }
    // ———— 子智能体组件：agents 目录下的直接 *.md 各是一枚定义，坏文件只隔离该定义 ————
    const agents: PluginAgentComponent[] = []
    for (const dir of resolution.agentDirs) {
      let entries: import('node:fs').Dirent[]
      try { entries = readdirSync(dir, { withFileTypes: true }) }
      catch (error) { diagnostics.push({ level: 'warn', component: 'agents', code: 'agent_dir_unreadable', message: `${dir}: ${errorText(error)}` }); continue }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.name.endsWith('.md') || entry.name.startsWith('.') || (!entry.isFile() && !entry.isSymbolicLink())) continue
        const file = join(dir, entry.name)
        const rel = relative(resolution.root, file).split(sep).join('/')
        // 定义文件自身也可能是逃出包根的链接（isInsideDirectory 存在时按真实路径校验）
        if (!isInsideDirectory(resolution.root, file)) { diagnostics.push({ level: 'warn', component: 'agents', code: 'agent_file_invalid', message: `子智能体定义文件逃逸包根，已忽略：${rel}` }); continue }
        const parsed = this.options.parseAgent?.(file, pluginId) ?? { name: `${pluginId}:${entry.name.slice(0, -'.md'.length).toLowerCase()}` }
        if ('errors' in parsed) { diagnostics.push({ level: 'warn', component: 'agents', code: 'agent_invalid', message: `${rel}：${parsed.errors.join('；')}` }); continue }
        if (agents.some((agent) => agent.qualifiedRef === parsed.name)) { diagnostics.push({ level: 'warn', component: 'agents', code: 'agent_duplicate', message: `插件内子智能体同名，已忽略后者：${parsed.name}` }); continue }
        agents.push({ name: parsed.name.slice(parsed.name.lastIndexOf(':') + 1), qualifiedRef: parsed.name, path: file, ...(parsed.description !== undefined && { description: parsed.description }) })
      }
    }
    // ———— MCP 组件：逐 server 解析，非法只隔离该 server ————
    const mcpDefs: InternalPlugin['mcpDefs'] = []
    const mcpComponents: PluginMcpComponent[] = []
    const servers = resolution.mcpSources[0]?.servers ?? {}
    for (const [serverKey, raw] of Object.entries(servers)) {
      if (!isRecord(raw)) { diagnostics.push({ level: 'error', component: 'mcp', code: 'mcp_server_invalid', message: `server "${serverKey}" 须为对象，已隔离` }); continue }
      if (resolution.format === 'agent-plugins-1.0' && raw.type === undefined) {
        diagnostics.push({ level: 'error', component: 'mcp', code: 'mcp_server_type_missing', message: `server "${serverKey}" 缺少显式 type（stdio | streamable-http | sse），已隔离` })
        continue
      }
      const registeredName = registeredServerName(pluginId, serverKey)
      const isolation = resolution.mcpIsolation[serverKey] ?? 'global'
      try {
        const def = parseMcpServerDefinition(registeredName, { ...raw, name: undefined })
        const collision = mcpDefs.find((other) => other.def.type === def.type && other.def.name === def.name)
        if (collision !== undefined) { diagnostics.push({ level: 'error', component: 'mcp', code: 'mcp_server_invalid', message: `server "${serverKey}" 与 "${collision.serverKey}" 命名空间冲突，已隔离` }); continue }
        mcpDefs.push({ serverKey, def, isolation })
        mcpComponents.push({ serverKey, registeredName, isolation, detail: mcpDetail(def) })
      } catch (error) {
        diagnostics.push({ level: 'error', component: 'mcp', code: 'mcp_server_invalid', message: `server "${serverKey}"：${errorText(error)}，已隔离` })
      }
    }
    const fileDigests = resolution.snapshotFiles.map((rel) => ({ relPath: rel, sha256: existsSync(join(resolution.root, rel)) ? mcpFileDigest(readFileSync(join(resolution.root, rel))) : '' }))
    return {
      pluginId, sourceKind, manifestFormat: resolution.format, name: resolution.name,
      ...(resolution.version !== undefined && { version: resolution.version }),
      ...(resolution.description !== undefined && { description: resolution.description }),
      ...(resolution.author !== undefined && { author: resolution.author }),
      ...(resolution.license !== undefined && { license: resolution.license }),
      ...(storageKey !== undefined && { storageKey }), ...(contentSha256 !== undefined && { contentSha256 }),
      root: resolution.root, dataDir,
      skills, agents, mcpServers: mcpComponents, surfaces: resolution.surfaces.map(surface => ({ ...surface, serverName: registeredServerName(pluginId, surface.serverName) })),
      diagnostics, enabled: true, userDisabled: false, builtin: sourceKind === 'bundled', uninstallable: sourceKind !== 'bundled',
      priority, resolution, mcpDefs, fileDigests
    }
  }

  /** 发现全部候选（bundled → local → dev，次根先入、主根最后入；同 name 先到先得） */
  private discover(cwds: readonly string[]): { plugins: InternalPlugin[]; errors: string[] } {
    const errors: string[] = []
    const plugins: InternalPlugin[] = []
    let priority = 0
    // 跨来源域同名（如 bundled:pdf 与 local:pdf）各自独立管理、互不覆盖安装身份（§4.2）；
    // 只有项目 dirs 内的重复声明才按先到先得（见下方 declaredNames）
    const push = (built: InternalPlugin | { fatal: PluginDiagnostic[] }, label: string): void => {
      if ('fatal' in built) { errors.push(`${label}：${built.fatal.map((d) => d.message).join('；')}`); return }
      plugins.push({ ...built, priority: priority++ })
    }
    if (this.bundledDir !== undefined && existsSync(this.bundledDir)) {
      for (const entry of readdirSync(this.bundledDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue
        const root = join(this.bundledDir, entry.name)
        push(this.build('bundled', root, priority), `内置插件 ${entry.name}`)
      }
    }
    for (const record of this.installed) {
      const root = join(this.cacheRoot, safePluginId(record.pluginId), record.storageKey)
      if (!existsSync(root)) { errors.push(`已安装插件 "${record.name}" 的版本目录缺失：${root}`); continue }
      push(this.build('local', root, priority, record.storageKey, record.contentSha256), `已安装插件 ${record.name}`)
    }
    // 项目开发目录：dirs 相对路径相对声明文件所在工作区根；同 name 按声明顺序先到先得
    const declaredNames = new Set<string>()
    for (let i = cwds.length - 1; i >= 0; i--) {
      const cwd = cwds[i]
      const { state, error } = this.readProjectState(cwd)
      if (error !== undefined) errors.push(error)
      for (const dir of state.dirs) {
        const abs = isAbsolute(dir) ? dir : resolve(cwd, dir)
        if (!existsSync(abs) || !statSync(abs).isDirectory()) { errors.push(`项目插件目录不存在：${abs}`); continue }
        const root = nativeRealpath(abs)
        const built = this.build('dev', root, priority)
        if (!('fatal' in built)) {
          if (declaredNames.has(built.name)) { errors.push(`项目 dirs 中重复声明插件 "${built.name}"（${abs}），按声明顺序先到先得`); continue }
          declaredNames.add(built.name)
        }
        push(built, `开发目录 ${abs}`)
      }
    }
    return { plugins, errors }
  }

  private applyStates(plugin: InternalPlugin, userDisabled: Set<string>, projectOverrides: Map<string, boolean>): InternalPlugin {
    const override = projectOverrides.get(plugin.pluginId)
    return {
      ...plugin,
      userDisabled: userDisabled.has(plugin.pluginId),
      ...(override !== undefined && { override }),
      enabled: override !== undefined ? override : !userDisabled.has(plugin.pluginId)
    }
  }

  private snapshot(cwds: readonly string[], projectId?: string): { plugins: InternalPlugin[]; errors: string[] } {
    const discovered = this.discover(cwds)
    const user = readJsonState(this.userStateFile, checkUserState)
    const errors = [...discovered.errors, ...(user.error !== undefined ? [user.error] : [])]
    const userDisabled = new Set(user.state.disabled)
    const projectOverrides = new Map<string, boolean>()
    for (let i = cwds.length - 1; i >= 0; i--) {
      const { state, error } = this.readProjectState(cwds[i])
      if (error !== undefined && !errors.includes(error)) errors.push(error)
      for (const [id, enabled] of Object.entries(state.enabledById)) projectOverrides.set(id, enabled)
    }
    const plugins = discovered.plugins.map((plugin) => {
      const stated = this.applyStates(plugin, userDisabled, projectOverrides)
      if (stated.sourceKind !== 'dev' || stated.mcpDefs.length === 0) return stated
      const snapshot = this.snapshotDigest(stated)
      const pending = stated.mcpDefs.filter(({ serverKey }) => !this.trust.isTrustedPlugin(projectId, stated.pluginId, snapshot, serverKey))
      if (pending.length === 0) return stated
      return {
        ...stated,
        pendingTrust: {
          snapshotSha256: snapshot,
          servers: pending.map(({ serverKey, def }) => ({
            name: serverKey, type: def.type, detail: mcpDetail(def),
            envKeys: def.type === 'stdio' ? Object.keys(def.env ?? {}) : [], headerKeys: def.type === 'stdio' ? [] : Object.keys(def.headers ?? {})
          }))
        }
      }
    })
    return { plugins, errors }
  }

  /** 确定性审阅快照：pluginId + 真实根 + 格式 + 参与文件摘要 + 解析后的最终 MCP 定义 */
  snapshotDigest(plugin: InternalPlugin): string {
    return createHash('sha256').update(JSON.stringify({
      pluginId: plugin.pluginId, canonicalPluginRoot: plugin.root, manifestFormat: plugin.manifestFormat,
      files: plugin.fileDigests, effectiveMcpDefs: plugin.mcpDefs.map(({ serverKey, def }) => ({ serverKey, raw: mcpDefToRaw(def) }))
    })).digest('hex')
  }

  private toDescriptor(plugin: InternalPlugin): PluginDescriptor {
    const { priority: _priority, resolution: _resolution, mcpDefs: _mcpDefs, fileDigests: _fileDigests, contentSha256: _content, ...rest } = plugin
    return rest
  }

  list(cwd?: string, projectId?: string): PluginListResult {
    const { plugins, errors } = this.snapshot(cwd === undefined ? [] : [cwd], projectId)
    return { plugins: plugins.map((plugin) => this.toDescriptor(plugin)), errors }
  }

  read(pluginId: string, cwd?: string, projectId?: string): PluginDetail {
    const { plugins } = this.snapshot(cwd === undefined ? [] : [cwd], projectId)
    const plugin = plugins.find((candidate) => candidate.pluginId === pluginId)
    if (plugin === undefined) invalid([`插件 "${pluginId}" 不存在`])
    return {
      ...this.toDescriptor(plugin),
      mcpDefs: plugin.mcpDefs.map(({ serverKey, def }) => ({ serverKey, registeredName: def.name, def }))
    }
  }

  /** 已启用插件的技能根（SkillStore 第 2 级来源；按插件优先级：bundled → local → dev） */
  skillRoots(cwds: readonly string[]): PluginSkillRoot[] {
    return this.snapshot(cwds).plugins.filter((plugin) => plugin.enabled).flatMap((plugin) =>
      plugin.skills.map((skill) => ({
        pluginId: plugin.pluginId,
        scope: plugin.sourceKind === 'bundled' ? 'bundled' : plugin.sourceKind === 'dev' ? 'project' : 'user',
        dir: skill.dir
      }))
    )
  }

  /** 已启用插件的子智能体定义目录（子会话座第 2 级来源；与 skillRoots 同构：按插件优先级，只给已启用的） */
  agentRoots(cwds: readonly string[]): PluginAgentRoot[] {
    return this.snapshot(cwds).plugins.filter((plugin) => plugin.enabled).flatMap((plugin) =>
      plugin.resolution.agentDirs.map((dir) => ({ pluginId: plugin.pluginId, dir }))
    )
  }

  /**
   * 已启用插件的 MCP 投影（交给 McpConfigStore 以 {...plugins, ...user, ...project} 顺序合并）。
   * dev 来源按 server 级受信；local/bundled 视为用户主动配置/内置可信。
   */
  mcpEntries(cwd?: string, projectId?: string): { entries: CogentMcpEntry[]; errors: string[] } {
    const { plugins, errors } = this.snapshot(cwd === undefined ? [] : [cwd], projectId)
    const entries: CogentMcpEntry[] = []
    for (const plugin of plugins) {
      if (!plugin.enabled || plugin.mcpDefs.length === 0) continue
      const snapshot = plugin.sourceKind === 'dev' ? this.snapshotDigest(plugin) : undefined
      if (plugin.mcpDefs.some(({ def }) => def.type === 'stdio')) mkdirSync(plugin.dataDir, { recursive: true })
      for (const { serverKey, def, isolation } of plugin.mcpDefs) {
        const trusted = plugin.sourceKind !== 'dev' || this.trust.isTrustedPlugin(projectId, plugin.pluginId, snapshot!, serverKey)
        const pluginSource: PluginMcpSource = { pluginId: plugin.pluginId, serverKey, isolation, aliases: plugin.resolution.variableAliases, root: plugin.root, dataDir: plugin.dataDir }
        entries.push({
          name: def.name, config: { ...def, exposure: def.exposure === undefined || def.exposure === 'codemode' ? 'deferred' : def.exposure },
          source: join(plugin.root, plugin.resolution.manifestRelPath), scope: isolation === 'workspace' ? 'project' : 'global', origin: 'plugin', trusted, definition: def,
          plugin: pluginSource,
          ...(plugin.storageKey !== undefined && { pluginStorageKey: plugin.storageKey })
        })
      }
    }
    return { entries, errors }
  }

  /** 写盘成功后才发布：启停提交后通知监听者（技能清单/MCP 目录下一回合边界热刷新） */
  setEnabled(params: PluginSetEnabledParams): Promise<void> { return this.mutate(() => this.setEnabledNow(params)) }
  private setEnabledNow(params: PluginSetEnabledParams): void {
    const pluginId = params.pluginId.trim()
    if (pluginId.length === 0) invalid(['plugins.setEnabled 需要 pluginId: string'])
    const cwd = params.scope === 'project' ? params.cwd : undefined
    if (params.scope === 'project' && cwd === undefined) invalid(['scope=project 需要 cwd'])
    const current = this.snapshot(cwd === undefined ? [] : [cwd]).plugins.find((plugin) => plugin.pluginId === pluginId)
    if (current === undefined) invalid([`插件 "${pluginId}" 不存在`])
    const value = params.value
    if (params.scope === 'user') {
      if (value === 'inherit') invalid(['user 档没有 inherit，用 enabled/disabled'])
      const { state } = readJsonState(this.userStateFile, checkUserState)
      const disabled = value === 'disabled' ? [...new Set([...state.disabled, pluginId])] : state.disabled.filter((id) => id !== pluginId)
      writeMcpFileAtomically(this.userStateFile, `${JSON.stringify({ disabled }, null, 2)}\n`)
      this.emit(value === 'disabled' ? 'disabled' : 'enabled', pluginId)
      return
    }
    const path = this.projectFile(cwd!)
    const { state } = this.readProjectState(cwd)
    const next = { ...state.enabledById }
    if (value === 'inherit') delete next[pluginId]
    else next[pluginId] = value === 'enabled'
    writeMcpFileAtomically(path, `${JSON.stringify({ ...(state.dirs.length > 0 && { dirs: state.dirs }), enabledById: next }, null, 2)}\n`)
    // inherit 清除覆盖后回落 user 名单：按实际生效态发布
    const userDisabled = new Set(readJsonState(this.userStateFile, checkUserState).state.disabled)
    const effective = value === 'enabled' || (value === 'inherit' && !userDisabled.has(pluginId))
    this.emit(effective ? 'enabled' : 'disabled', pluginId)
  }

  /** 项目开发目录重扫（手动刷新）：清解析缓存后通知；若插件 mcp 定义引用文件已变，信任快照自然失效 */
  refreshDevDir(): Promise<void> { return this.mutate(() => this.refreshDevDirNow()) }
  private refreshDevDirNow(): void {
    this.parsed.clear()
    this.emit('refresh')
  }

  revealTarget(pluginId: string, cwd?: string): string {
    const plugin = this.snapshot(cwd === undefined ? [] : [cwd]).plugins.find((candidate) => candidate.pluginId === pluginId)
    if (plugin === undefined) invalid([`插件 "${pluginId}" 不存在`])
    return nativeRealpath(plugin.root)
  }

  /**
   * 事务安装（§4.3）：校验 → staging + contentSha256 → tx 日志 → rename 不可变版本目录 →
   * 原子提交 installed.json（唯一提交点，失败回滚）→ 删 tx（失败只记诊断）→ 排空旧版本。
   */
  install(sourcePath: string, signal?: AbortSignal): Promise<PluginInstallResult> { return this.mutate(() => this.installNow(sourcePath, signal)) }
  private async installNow(sourcePath: string, signal?: AbortSignal): Promise<PluginInstallResult> {
    signal?.throwIfAborted()
    if (!isAbsolute(sourcePath) || !existsSync(sourcePath)) invalid([`安装源不存在：${sourcePath}`])
    const txId = randomUUID()
    mkdirSync(this.cacheRoot, { recursive: true }); mkdirSync(this.txRoot, { recursive: true })
    const sourceStat = statSync(sourcePath)
    const isZip = sourceStat.isFile() && extname(sourcePath).toLowerCase() === '.zip'
    let inspectRoot = sourcePath
    let extractDir: string | undefined
    if (isZip) {
      if (sourceStat.size > MAX_INSTALL_ZIP_BYTES) invalid([`压缩包超过 ${MAX_INSTALL_ZIP_BYTES / 1024 / 1024}MB 上限`])
      extractDir = join(this.txRoot, `.extract-${txId}`)
      try {
        await (this.options.extract ?? extractArchive)({ sourcePath, destination: extractDir, limits: {
          compressedBytes: MAX_INSTALL_ZIP_BYTES, entries: MAX_INSTALL_FILE_COUNT,
          entryBytes: MAX_INSTALL_SINGLE_FILE_BYTES, totalBytes: MAX_INSTALL_UNZIPPED_BYTES
        }, signal })
        signal?.throwIfAborted()
        const top = readdirSync(extractDir)
        inspectRoot = top.length === 1 && statSync(join(extractDir, top[0])).isDirectory() ? join(extractDir, top[0]) : extractDir
      } catch (error) {
        rmSync(extractDir, { recursive: true, force: true })
        invalid([`压缩包解压失败：${errorText(error)}`])
      }
    } else if (!sourceStat.isDirectory()) {
      invalid(['安装源须为插件目录或 .zip 压缩包'])
    } else {
      assertNoSymlinks(sourcePath)
    }
    let staging: string | undefined
    let txFile: string | undefined
    try {
      const parsed = parsePluginManifest(inspectRoot)
      if (!parsed.ok) invalid(parsed.diagnostics.map((d) => d.message))
      const pluginId = buildPluginId('local', parsed.resolution.name)
      const safeId = safePluginId(pluginId)
      const pluginCache = join(this.cacheRoot, safeId)
      mkdirSync(pluginCache, { recursive: true })
      staging = join(pluginCache, `.staging-${txId}`)
      // 以 inspectRoot 为包根复制（排除 .git 等版本库目录）
      copyTree(inspectRoot, staging)
      assertNoSymlinks(staging)
      const { digest } = contentDigest(staging)
      const storageKey = pluginStorageKey(parsed.resolution.version, digest)
      const target = join(pluginCache, storageKey)
      const record: InstalledRecord = {
        pluginId, name: parsed.resolution.name, storageKey, contentSha256: digest,
        ...(parsed.resolution.version !== undefined && { version: parsed.resolution.version }),
        manifestFormat: parsed.resolution.format, sourcePath, installedAt: new Date().toISOString()
      }
      // 事务日志先于 rename 落盘；启动对账据此与索引判定孤儿
      txFile = join(this.txRoot, `${txId}.json`)
      writeMcpFileAtomically(txFile, `${JSON.stringify({ txId, pluginId, storageKey, stagingPath: staging, sourcePath }, null, 2)}\n`)
      // 提交前先从 staging 解析组件（内容与提交后一致），避免提交后再报失败向用户谎报安装失败
      const built = this.build('local', staging, 0, storageKey, digest)
      this.invalidate(staging)
      if ('fatal' in built) invalid(built.fatal.map((d) => d.message))
      const previous = this.installed.find((item) => item.pluginId === pluginId)
      const reused = existsSync(target)
      if (reused) {
        if (previous?.storageKey === storageKey) rmSync(staging, { recursive: true, force: true }) // 同内容幂等复用
        else { rmSync(target, { recursive: true, force: true }); renameSync(staging, target) } // 未提交孤儿先清理再迁入
      } else renameSync(staging, target)
      staging = undefined
      // 唯一提交点：索引写盘失败 → 回滚本次新目录与 tx，旧索引与目录无损
      const next = [...this.installed.filter((item) => item.pluginId !== pluginId), record]
      try {
        writeMcpFileAtomically(this.indexFile, `${JSON.stringify({ version: 1, plugins: next } satisfies InstalledIndex, null, 2)}\n`)
      } catch (error) {
        if (previous?.storageKey !== storageKey) rmSync(target, { recursive: true, force: true })
        rmSync(txFile, { force: true })
        throw error
      }
      this.installed.splice(0, this.installed.length, ...next)
      try { rmSync(txFile, { force: true }) }
      catch (error) { process.stderr.write(`[plugins] 事务日志删除失败（已提交，启动对账将清理）：${errorText(error)}\n`) }
      txFile = undefined
      this.invalidate(target)
      this.emit('install', pluginId)
      if (previous !== undefined && previous.storageKey !== storageKey) {
        try { await this.options.onDrain?.({ pluginId, oldStorageKey: previous.storageKey }) }
        catch (error) { process.stderr.write(`[plugins] 安装已提交，旧版本排空失败，保留旧缓存：${errorText(error)}\n`) }
      }
      return {
        pluginId, storageKey, ...(record.version !== undefined && { version: record.version }),
        skills: built.skills.map((s) => s.name), agents: built.agents.map((agent) => agent.qualifiedRef), mcpServers: built.mcpServers.map((s) => s.serverKey), diagnostics: built.diagnostics
      }
    } finally {
      // 失败路径：staging / 解压临时目录 / 未提交 tx 日志都不得残留（启动对账也会清，就地清更干净）
      if (staging !== undefined) rmSync(staging, { recursive: true, force: true })
      if (txFile !== undefined) rmSync(txFile, { force: true })
      if (extractDir !== undefined) rmSync(extractDir, { recursive: true, force: true })
    }
  }

  /** 卸载：拒绝 bundled；提交索引后排空再回收版本目录；data 默认保留 */
  uninstall(params: PluginUninstallParams): Promise<void> { return this.mutate(() => this.uninstallNow(params)) }
  private async uninstallNow(params: PluginUninstallParams): Promise<void> {
    const pluginId = params.pluginId.trim()
    if (pluginId.startsWith('bundled:')) invalid(['内置插件（bundled）不可卸载，可通过启停开关禁用'])
    const record = this.installed.find((item) => item.pluginId === pluginId)
    if (record === undefined) invalid([`插件 "${pluginId}" 不是已安装的本地插件`])
    const next = this.installed.filter((item) => item.pluginId !== pluginId)
    writeMcpFileAtomically(this.indexFile, `${JSON.stringify({ version: 1, plugins: next } satisfies InstalledIndex, null, 2)}\n`)
    this.installed.splice(0, this.installed.length, ...next)
    const safeId = safePluginId(pluginId)
    try {
      const { state } = readJsonState(this.userStateFile, checkUserState)
      if (state.disabled.includes(pluginId)) {
        writeMcpFileAtomically(this.userStateFile, `${JSON.stringify({ disabled: state.disabled.filter((id) => id !== pluginId) }, null, 2)}\n`)
      }
    } catch (error) { process.stderr.write(`[plugins] 卸载已提交，禁用状态清理失败：${errorText(error)}\n`) }
    this.emit('uninstall', pluginId)
    // 索引先撤销可见性；排空及清理仍在同一写序列内，后续重装不能越过旧代 deleteData。
    try { await this.options.onDrain?.({ pluginId, oldStorageKey: record.storageKey }) }
    catch (error) {
      process.stderr.write(`[plugins] 卸载已提交，连接排空失败，保留版本与数据：${errorText(error)}\n`)
      return
    }
    try {
      rmSync(join(this.cacheRoot, safeId, record.storageKey), { recursive: true, force: true })
      // 只收回本次版本；空壳只做非递归 rmdir，不整删可能含其他版本的父目录。
      if (existsSync(join(this.cacheRoot, safeId)) && readdirSync(join(this.cacheRoot, safeId)).length === 0) {
        rmdirSync(join(this.cacheRoot, safeId))
      }
    } catch (error) { process.stderr.write(`[plugins] 旧版本目录占用中，启动对账将重试：${errorText(error)}\n`) }
    if (params.deleteData === true) {
      try { rmSync(join(this.dataRoot, safeId), { recursive: true, force: true }) }
      catch (error) { process.stderr.write(`[plugins] 卸载已提交，数据目录清理失败：${errorText(error)}\n`) }
    }
  }

  /** 插件来源 MCP 信任裁决：仅允许对当前为该项目登记的 dev 来源发起；写盘前二次实时核验摘要 */
  decideTrust(params: PluginTrustDecideParams, projects: { get(id: string): { cwds: string[] } | undefined }): Promise<void> {
    return this.mutate(() => this.decideTrustNow(params, projects))
  }
  private decideTrustNow(params: PluginTrustDecideParams, projects: { get(id: string): { cwds: string[] } | undefined }): void {
    if (params.projectId.trim() === '') invalid(['插件信任需要有效 projectId'])
    const project = projects.get(params.projectId)
    if (project === undefined) invalid(['项目不存在'])
    const cwd = params.cwd
    if (!project.cwds.some(root => process.platform === 'win32' ? nativeRealpath(root).toLowerCase() === nativeRealpath(cwd).toLowerCase() : nativeRealpath(root) === nativeRealpath(cwd))) invalid(['cwd 不属于当前项目'])
    const plugin = this.snapshot([cwd], params.projectId).plugins.find((candidate) => candidate.pluginId === params.pluginId && candidate.sourceKind === 'dev')
    if (plugin === undefined) invalid([`插件 "${params.pluginId}" 不是该项目登记的开发目录插件`])
    const latest = this.snapshotDigest(plugin)
    if (latest !== params.snapshotSha256) invalid(['插件内容已变更，请重新审阅'])
    // 写盘前完成二次新鲜核验，不先发布 trust 再撤回。
    this.invalidate(plugin.root)
    const after = this.snapshot([cwd], params.projectId).plugins.find((candidate) => candidate.pluginId === params.pluginId)
    if (after === undefined || this.snapshotDigest(after) !== latest) {
      invalid(['插件内容在审阅期间变更，请重新审阅'])
    }
    this.trust.decidePlugin({ projectId: params.projectId, pluginId: after.pluginId, canonicalPluginRoot: after.root, manifestFormat: after.manifestFormat, snapshotSha256: latest, decision: params.decision })
    this.emit('trust', params.pluginId)
  }

  /** 供插件内 ${PLUGIN_DATA} 与诊断展示的数据目录（不主动创建） */
  dataDirFor(pluginId: string): string { return join(this.dataRoot, safePluginId(pluginId)) }

  pluginContextFor(entry: CogentMcpEntry, projectDir: string | undefined): McpPluginContext | undefined {
    const source = entry.plugin
    if (source === undefined) return undefined
    return {
      root: source.root, data: source.dataDir, aliases: source.aliases, serverKey: source.serverKey,
      // 只有声明 workspace 隔离的服务才拿到工作区根；全局共享服务绝不借首个会话的 cwd
      ...(source.isolation === 'workspace' && projectDir !== undefined && { projectDir })
    }
  }
}

/** 递归复制目录（不解引用符号链接；源已先经 assertNoSymlinks 校验） */
function copyTree(from: string, to: string): void {
  const st = lstatSync(from)
  if (st.isSymbolicLink()) invalid(['插件复制时发现符号链接，源已变化'])
  if (st.isDirectory()) {
    mkdirSync(to, { recursive: true })
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.DS_Store') continue
      copyTree(join(from, entry.name), join(to, entry.name))
    }
    return
  }
  if (st.isFile()) cpSync(from, to, { dereference: false, errorOnExist: true, force: false })
}

/** 校验待安装目录内所有节点，拒绝任何 symlink（zip 条目本身不可能是链接） */
function assertNoSymlinks(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const st = lstatSync(full)
    if (st.isSymbolicLink()) invalid([`插件源包含符号链接（已拒绝）：${relative(dir, full) || basename(full)}`])
    if (st.isDirectory()) assertNoSymlinks(full)
  }
}

export { registeredServerName, mcpDetail }
