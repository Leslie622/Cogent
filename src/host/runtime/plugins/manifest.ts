/**
 * 插件 manifest 多格式识别与适配（docs/模块/插件座.md & docs/计划/插件座实现.md §3）。
 *
 * 识别顺序固定且唯一入口：根 plugin.json（Agent Plugins 1.0.0）→ .claude-plugin →
 * .codex-plugin → .zcode-plugin；已选格式 manifest 损坏直接报错，绝不降级读次选。
 * 适配层只在内存产出统一结构，不改写原包磁盘文件。
 *
 * 分级失败隔离（对齐规范运行时语义）：
 * - 缺必填 $schema / name 或 name 非法 → 整包拒绝（fatal）；
 * - 未知顶层键 / 非对象 extensions / 单个技能目录缺失 / 单个 MCP 定义非法 → 记诊断并跳过该组件。
 *
 * 组件：skills（技能根，交给技能座）、mcpServers（定义交给 McpConfigStore）、surfaces（交互面板）
 * 与 agents（子智能体定义目录，交给子会话座）。后者的 `agents` 键是 Cogent 自有扩展，四种格式都接受。
 *
 * 本文件不做 fs 写入、不解析 MCP 定义为运行配置（交 PluginStore 调 mcp-config 校验）。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  PluginDiagnostic, PluginManifestFormat, PluginSurface, PluginSourceKind
} from '../../../protocol'

export const AGENT_PLUGINS_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

/** Agent Plugins 1.0.0 核心已知顶层键；其余键记 warn 诊断并忽略 */
const CORE_KNOWN_KEYS = new Set([
  '$schema', 'name', 'version', 'description', 'author', 'authors', 'license', 'homepage', 'repository',
  'keywords', 'skills', 'mcpServers', 'extensions'
])
/**
 * Cogent 自有扩展的组件键，四种格式都接受。Agent Plugins 1.0.0 只定义 skills 与 MCP servers，
 * 规范要求客户端忽略不支持的组件；`agents` 与 Claude Code 插件同形（约定目录 `agents/` + 可选的
 * 包内路径声明），不接受的客户端只是看不到这些子智能体（docs/模块/子会话座.md）。
 */
const COGENT_EXTENSION_KEYS = new Set(['agents'])
/** 三类兼容格式明确不支持的组件：记 warn（管理页可见），绝不静默假装支持 */
const UNSUPPORTED_COMPAT_COMPONENTS = new Set([
  'commands', 'hooks', 'lspServers', 'outputStyles', 'userConfig'
])
/** 目录类组件（skills / agents）：字段形状、默认目录与诊断码共用一套解析 */
type DirectoryComponent = 'skills' | 'agents'
const DIRECTORY_COMPONENT_LABELS: Record<DirectoryComponent, { name: string; code: string }> = {
  skills: { name: '技能', code: 'skill' },
  agents: { name: '子智能体', code: 'agent' }
}

export type PluginVariableAliases = {
  /** 包根变量名（不含 ${}），如 PLUGIN_ROOT / CLAUDE_PLUGIN_ROOT */
  root: string[]
  /** 数据目录变量名，如 PLUGIN_DATA / ZCODE_PLUGIN_DATA */
  data: string[]
  /** 仅 compat（zcode）显式 isolation: workspace 时允许的项目目录变量 */
  project: string[]
}

export interface McpDefinitionSource {
  /** 参与快照摘要的文件相对路径（相对包根，POSIX 分隔） */
  relPath: string
  servers: Record<string, unknown>
}

export interface PluginManifestResolution {
  format: PluginManifestFormat
  root: string
  manifestRelPath: string
  name: string
  version?: string
  description?: string
  author?: string
  license?: string
  /** 需扫描一级子目录的技能根（绝对路径，已校验落在包根内） */
  skillDirs: string[]
  /** 子智能体定义目录（绝对路径，已校验落在包根内）：目录下的直接 *.md 各是一枚定义 */
  agentDirs: string[]
  /** 按声明顺序的 MCP 定义来源（后出现同名覆盖先出现）；快照摘要覆盖全部来源文件 */
  mcpSources: McpDefinitionSource[]
  mcpIsolation: Record<string, 'global' | 'workspace'>
  surfaces: PluginSurface[]
  variableAliases: PluginVariableAliases
  /** 参与 snapshotSha256 的包内文件（manifest + 外链 mcp 文件），由调用方取字节摘要 */
  snapshotFiles: string[]
  diagnostics: PluginDiagnostic[]
}

export type PluginManifestParseResult =
  | { ok: true; resolution: PluginManifestResolution }
  | { ok: false; format: PluginManifestFormat; manifestRelPath: string; diagnostics: PluginDiagnostic[] }

const FORMAT_ALIASES: Record<PluginManifestFormat, PluginVariableAliases> = {
  'agent-plugins-1.0': { root: ['PLUGIN_ROOT'], data: ['PLUGIN_DATA'], project: [] },
  'claude-compat': { root: ['CLAUDE_PLUGIN_ROOT'], data: ['CLAUDE_PLUGIN_DATA'], project: [] },
  'codex-compat': { root: ['CODEX_PLUGIN_ROOT'], data: ['CODEX_PLUGIN_DATA'], project: [] },
  'zcode-compat': { root: ['ZCODE_PLUGIN_ROOT'], data: ['ZCODE_PLUGIN_DATA'], project: ['ZCODE_PROJECT_DIR'] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** 安全取真实路径（约定 §1.2 第 9 条：Windows 下 realpathSync.native 展开 8.3 短名） */
export function nativeRealpath(targetPath: string): string {
  try {
    return realpathSync.native(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/** 判断 candidate 是否严格位于 parent 内（词法 + 存在时真实路径双重校验，拒绝 .. 与符号链接逃逸） */
export function isInsideDirectory(parent: string, candidate: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  const lexical = process.platform === 'win32' ? candidate.toLowerCase().startsWith(prefix.toLowerCase()) : candidate.startsWith(prefix)
  if (!lexical) return false
  if (!existsSync(candidate)) return true
  const realParent = nativeRealpath(parent)
  const realCandidate = nativeRealpath(candidate)
  const realPrefix = realParent.endsWith(sep) ? realParent : `${realParent}${sep}`
  return (process.platform === 'win32' ? realCandidate.toLowerCase().startsWith(realPrefix.toLowerCase()) : realCandidate.startsWith(realPrefix)) && !samePath(realParent, realCandidate)
}

/** Agent Plugins 1.0.0 name 规则：小写字母/数字/连字符，首尾字母数字，无连续连字符，≤ 64 */
export function validatePluginName(name: string): string[] {
  const errors: string[] = []
  if (name.length === 0) errors.push('name 不能为空')
  if (name.length > 64) errors.push(`name 超过 64 字符（${name.length}）`)
  if (!/^[a-z0-9-]+$/.test(name)) errors.push('name 只能是小写字母、数字、连字符')
  if (!/^[a-z0-9]/.test(name) || !/[a-z0-9]$/.test(name)) errors.push('name 必须以字母或数字开头和结尾')
  if (name.includes('--')) errors.push('name 不能含连续连字符')
  return errors
}

/** 兼容格式允许 `name@marketplace`：只取 @ 前的身份段（市场名不是安装身份的一部分） */
export function stripMarketplaceSuffix(name: string): string {
  const at = name.indexOf('@')
  return at === -1 ? name : name.slice(0, at)
}

/** 安装身份 → 磁盘安全段（全小写 [a-z0-9-]）：cache/<safePluginId>/ 与 data/<safePluginId>/ */
export function safePluginId(pluginId: string): string {
  return pluginId.toLowerCase().replace(/[^a-z0-9-]/g, '-')
}

/** MCP 注册名清洗：非 [A-Za-z0-9_-] 一律替换为 -（再过 pi-mcp mcpNamespace 归一化查重） */
export function sanitizePluginName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '-')
}

/**
 * 不可变缓存键：v-<slug(rawVersion ?? 'unversioned', max 24)>-<contentSha256-12>，全小写 [a-z0-9-]。
 * rawVersion 仅展示，绝不直接拼路径；缺省/非 SemVer/含分隔符一律安全。
 */
export function pluginStorageKey(rawVersion: string | undefined, contentSha256: string): string {
  const source = (rawVersion ?? '').trim().toLowerCase()
  const slug = (source.length === 0 ? 'unversioned' : source.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)) || 'unversioned'
  return `v-${slug}-${contentSha256.slice(0, 12)}`
}

export interface DetectedManifest { format: PluginManifestFormat; manifestPath: string }

/** 按固定识别顺序探测包根的 manifest 入口；都没有则返回 undefined */
export function detectManifestFormat(root: string): DetectedManifest | undefined {
  const candidates: Array<[PluginManifestFormat, string]> = [
    ['agent-plugins-1.0', 'plugin.json'],
    ['claude-compat', join('.claude-plugin', 'plugin.json')],
    ['codex-compat', join('.codex-plugin', 'plugin.json')],
    ['zcode-compat', join('.zcode-plugin', 'plugin.json')]
  ]
  const found = candidates.filter(([, rel]) => existsSync(join(root, rel)))
  // 多格式并存：仍按识别顺序选定唯一入口；冲突诊断由调用方按 detectedAll 记录
  const first = found.at(0)
  return first === undefined ? undefined : { format: first[0], manifestPath: join(root, first[1]) }
}

/** 列出包根中实际存在的全部 manifest 入口（多格式并存记冲突诊断用） */
export function detectAllManifestFormats(root: string): DetectedManifest[] {
  return ([
    ['agent-plugins-1.0', 'plugin.json'],
    ['claude-compat', join('.claude-plugin', 'plugin.json')],
    ['codex-compat', join('.codex-plugin', 'plugin.json')],
    ['zcode-compat', join('.zcode-plugin', 'plugin.json')]
  ] as Array<[PluginManifestFormat, string]>)
    .filter(([, rel]) => existsSync(join(root, rel)))
    .map(([format, rel]) => ({ format, manifestPath: join(root, rel) }))
}

function parseAuthor(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  if (isRecord(raw)) {
    const name = raw.name
    if (typeof name === 'string' && name.trim().length > 0) return name.trim()
    const email = raw.email
    if (typeof email === 'string' && email.trim().length > 0) return email.trim()
  }
  if (Array.isArray(raw)) {
    const names = raw.flatMap((item) => { const parsed = parseAuthor(item); return parsed === undefined ? [] : [parsed] })
    if (names.length > 0) return names.join(', ')
  }
  return undefined
}

/**
 * 解析目录类组件的字段（`skills` / `agents`）：string | string[] → 包根内的绝对目录；
 * 缺省取同名约定目录；逃逸或非目录记诊断并跳过。
 */
function resolveComponentDirs(root: string, raw: unknown, component: DirectoryComponent, diagnostics: PluginDiagnostic[]): string[] {
  const { name, code } = DIRECTORY_COMPONENT_LABELS[component]
  const list = raw === undefined ? [component] : typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : undefined
  if (list === undefined) {
    diagnostics.push({ level: 'warn', component, code: `${component}_field_invalid`, message: `${component} 字段须为字符串或字符串数组，已忽略并回落默认 ${component}/` })
    return resolveComponentDirs(root, undefined, component, diagnostics)
  }
  if (raw !== undefined && Array.isArray(raw) && raw.length !== list.length) {
    diagnostics.push({ level: 'warn', component, code: `${component}_entry_invalid`, message: `${component} 数组含非字符串项，已忽略` })
  }
  const dirs: string[] = []
  for (const rel of list) {
    const trimmed = rel.trim()
    if (trimmed.length === 0 || isAbsolute(trimmed)) {
      diagnostics.push({ level: 'warn', component, code: `${code}_dir_invalid`, message: `${name}目录须为包内相对路径，已忽略：${rel}` })
      continue
    }
    const dir = resolve(root, trimmed)
    if (!isInsideDirectory(root, dir)) {
      diagnostics.push({ level: 'warn', component, code: `${code}_dir_invalid`, message: `${name}目录逃逸包根，已忽略：${rel}` })
      continue
    }
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      // 缺省目录不存在不算错（纯 MCP 插件）；显式声明的目录缺失才提示
      if (raw !== undefined) diagnostics.push({ level: 'warn', component, code: `${code}_dir_missing`, message: `声明的${name}目录不存在：${trimmed}` })
      continue
    }
    if (!dirs.some((existing) => samePath(existing, dir))) dirs.push(dir)
  }
  return dirs
}

/** 把Claude/Codex/ZCode 风格 server 归一为带显式 type 的形状（不展开变量、不校验运行字段） */
function normalizeCompatServer(name: string, raw: Record<string, unknown>): { server: Record<string, unknown>; isolation?: 'global' | 'workspace'; warnings: string[] } {
  const server: Record<string, unknown> = { ...raw }
  const warnings: string[] = []
  let isolation: 'global' | 'workspace' | undefined
  if (server.isolation !== undefined) {
    if (server.isolation === 'workspace' || server.isolation === 'global') isolation = server.isolation
    else warnings.push(`server "${name}" 的 isolation 取值非法（${JSON.stringify(server.isolation)}），已忽略`)
    delete server.isolation
  }
  if (server.type === 'streamable-http') server.type = 'http'
  if (server.type === undefined) {
    if (typeof server.command === 'string') server.type = 'stdio'
    else if (typeof server.url === 'string') server.type = 'sse'
  }
  return { server, ...(isolation !== undefined && { isolation }), warnings }
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
}

function surfaceTitle(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  if (isRecord(raw)) {
    for (const key of ['zh-CN', 'en-US', 'en', 'zh']) {
      const value = raw[key]
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
  }
  return undefined
}

/** 解析 com.cogent 扩展与 zcode ui.surfaces 面板元数据；server 必须引用已声明 server */
function parseSurfaces(
  format: PluginManifestFormat,
  manifest: Record<string, unknown>,
  declaredServers: Set<string>,
  diagnostics: PluginDiagnostic[]
): PluginSurface[] {
  const surfaces: PluginSurface[] = []
  const seen = new Set<string>()
  const push = (raw: unknown, origin: string): void => {
    if (!isRecord(raw)) { diagnostics.push({ level: 'warn', component: 'surface', code: 'surface_invalid', message: `${origin} 面板项须为对象，已忽略` }); return }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const serverName = typeof raw.server === 'string' ? raw.server.trim() : ''
    const resourceUri = typeof raw.resourceUri === 'string' ? raw.resourceUri.trim() : ''
    const title = surfaceTitle(raw.title) ?? id
    if (id.length === 0 || !/^ui:\/\//.test(resourceUri)) {
      diagnostics.push({ level: 'warn', component: 'surface', code: 'surface_invalid', message: `${origin} 面板「${id || '?'}」缺少 id 或 ui:// resourceUri，已忽略` })
      return
    }
    if (!declaredServers.has(serverName)) {
      diagnostics.push({ level: 'warn', component: 'surface', code: 'surface_server_unknown', message: `${origin} 面板「${id}」引用未声明的 MCP server「${serverName}」，已忽略` })
      return
    }
    if (seen.has(id)) {
      diagnostics.push({ level: 'warn', component: 'surface', code: 'surface_duplicate', message: `${origin} 面板 id「${id}」重复，已忽略后者` })
      return
    }
    seen.add(id)
    const extensions = Array.isArray(raw.extensions) ? raw.extensions.filter((v): v is string => typeof v === 'string') : undefined
    surfaces.push({ id, title, serverName, resourceUri, ...(extensions !== undefined && extensions.length > 0 && { extensions }) })
  }
  const cogent = isRecord(manifest.extensions) ? manifest.extensions['com.cogent'] : undefined
  if (cogent !== undefined) {
    if (!isRecord(cogent)) diagnostics.push({ level: 'warn', component: 'manifest', code: 'extensions_invalid', message: 'extensions["com.cogent"] 须为对象，已忽略' })
    else if (cogent.surfaces !== undefined) {
      if (!Array.isArray(cogent.surfaces)) diagnostics.push({ level: 'warn', component: 'surface', code: 'surface_invalid', message: 'extensions["com.cogent"].surfaces 须为数组，已忽略' })
      else for (const item of cogent.surfaces) push(item, 'com.cogent')
    }
  }
  if (format === 'zcode-compat') {
    const ui = manifest.ui
    if (ui !== undefined) {
      if (!isRecord(ui) || !Array.isArray(ui.surfaces)) diagnostics.push({ level: 'warn', component: 'surface', code: 'surface_invalid', message: 'ui.surfaces 须为数组，已忽略' })
      else for (const item of ui.surfaces) push(item, 'zcode ui.surfaces')
    }
  }
  return surfaces
}

/** com.cogent.mcpPolicy：按 server 声明 isolation（仅官方/扩展服务需要按工作区隔离时使用） */
function parseMcpPolicy(manifest: Record<string, unknown>): Record<string, 'global' | 'workspace'> {
  const policy: Record<string, 'global' | 'workspace'> = {}
  const cogent = isRecord(manifest.extensions) ? manifest.extensions['com.cogent'] : undefined
  if (!isRecord(cogent) || !isRecord(cogent.mcpPolicy)) return policy
  for (const [server, value] of Object.entries(cogent.mcpPolicy)) {
    if (isRecord(value) && (value.isolation === 'workspace' || value.isolation === 'global')) policy[server] = value.isolation
  }
  return policy
}

/**
 * 解析包根 manifest 与全部 MCP 来源。fatal（缺 name/$schema、JSON 损坏）返回 ok=false；
 * 其余问题全部以 diagnostics 带回，合法组件继续可用。
 */
export function parsePluginManifest(root: string): PluginManifestParseResult {
  const canonicalRoot = nativeRealpath(root)
  const detected = detectAllManifestFormats(canonicalRoot)
  const first = detected.at(0)
  if (first === undefined) {
    return {
      ok: false, format: 'agent-plugins-1.0', manifestRelPath: 'plugin.json',
      diagnostics: [{ level: 'error', component: 'manifest', code: 'manifest_missing', message: '包根缺少 plugin.json（或 .claude-plugin / .codex-plugin / .zcode-plugin 入口）' }]
    }
  }
  const { format } = first
  const manifestRelPath = relative(canonicalRoot, first.manifestPath).split(sep).join('/')
  const diagnostics: PluginDiagnostic[] = []
  if (detected.length > 1) {
    diagnostics.push({
      level: 'warn', component: 'manifest', code: 'manifest_multiple_formats',
      message: `包内并存多种 manifest 入口（${detected.map((d) => d.format).join(', ')}），按识别顺序采用 ${format}`
    })
  }

  let manifest: unknown
  try {
    manifest = readJsonFile(first.manifestPath)
  } catch (error) {
    return { ok: false, format, manifestRelPath, diagnostics: [{ level: 'error', component: 'manifest', code: 'manifest_unparsable', message: `${manifestRelPath} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }] }
  }
  if (!isRecord(manifest)) {
    return { ok: false, format, manifestRelPath, diagnostics: [{ level: 'error', component: 'manifest', code: 'manifest_unparsable', message: `${manifestRelPath} 顶层须为 JSON 对象` }] }
  }
  if (format === 'agent-plugins-1.0' && (typeof manifest.$schema !== 'string' || manifest.$schema.trim().length === 0)) {
    return { ok: false, format, manifestRelPath, diagnostics: [{ level: 'error', component: 'manifest', code: 'manifest_missing_schema', message: 'plugin.json 缺少必填 $schema（Agent Plugins 1.0.0）' }] }
  }
  const rawName = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  const name = format === 'agent-plugins-1.0' ? rawName : stripMarketplaceSuffix(rawName)
  const nameErrors = validatePluginName(name)
  if (nameErrors.length > 0) {
    return { ok: false, format, manifestRelPath, diagnostics: [{ level: 'error', component: 'manifest', code: 'manifest_invalid_name', message: `plugin.json name 非法：${nameErrors.join('；')}` }] }
  }
  for (const key of Object.keys(manifest)) {
    // Cogent 自有扩展的组件键在四种格式里都接受：既不是未知键，也不是不支持的组件
    if (COGENT_EXTENSION_KEYS.has(key)) continue
    if (format === 'agent-plugins-1.0' && !CORE_KNOWN_KEYS.has(key)) {
      diagnostics.push({ level: 'warn', component: 'manifest', code: 'manifest_unknown_key', message: `未知顶层键已忽略：${key}` })
    }
    if (format !== 'agent-plugins-1.0' && UNSUPPORTED_COMPAT_COMPONENTS.has(key)) {
      diagnostics.push({ level: 'warn', component: 'manifest', code: 'component_unsupported', message: `兼容格式不支持的组件已忽略：${key}` })
    }
  }
  if (manifest.extensions !== undefined && !isRecord(manifest.extensions)) {
    diagnostics.push({ level: 'warn', component: 'manifest', code: 'extensions_invalid', message: 'extensions 须为对象，已忽略' })
  }

  const skillDirs = resolveComponentDirs(canonicalRoot, manifest.skills, 'skills', diagnostics)
  const agentDirs = resolveComponentDirs(canonicalRoot, manifest.agents, 'agents', diagnostics)
  const mcpIsolation = parseMcpPolicy(manifest)

  // ———— MCP 定义来源（按声明顺序，后出现同名覆盖先出现）————
  const rawSources: McpDefinitionSource[] = []
  const snapshotFiles = [manifestRelPath]
  const declaredServers = new Set<string>()
  const addServers = (relPath: string, raw: unknown): void => {
    const servers = isRecord(raw) && isRecord(raw.mcpServers) ? raw.mcpServers : isRecord(raw) ? raw : undefined
    if (servers === undefined) {
      diagnostics.push({ level: 'warn', component: 'mcp', code: 'mcp_shape_invalid', message: `${relPath} 须为 { mcpServers: {...} } 或 server 映射对象，已忽略` })
      return
    }
    rawSources.push({ relPath, servers })
    for (const key of Object.keys(servers)) declaredServers.add(key)
  }
  const readMcpFile = (relPath: string): void => {
    const path = join(canonicalRoot, relPath)
    if (!existsSync(path)) return
    if (!isInsideDirectory(canonicalRoot, path)) {
      diagnostics.push({ level: 'warn', component: 'mcp', code: 'mcp_path_invalid', message: `MCP 定义文件逃逸包根，已忽略：${relPath}` })
      return
    }
    // 快照文件身份统一为包根相对 POSIX 路径（去掉 ./ 前缀），与 Windows 分隔符无关
    const canonicalRel = relative(canonicalRoot, path).split(sep).join('/')
    try {
      addServers(canonicalRel, readJsonFile(path))
      snapshotFiles.push(canonicalRel)
    } catch (error) {
      diagnostics.push({ level: 'warn', component: 'mcp', code: 'mcp_read_failed', message: `读取 ${relPath} 失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  if (format === 'agent-plugins-1.0') {
    readMcpFile('mcp.json')
  } else {
    // Claude / Codex / ZCode 兼容：根 .mcp.json 先读，再叠 manifest 内联 mcpServers（字符串=包内路径）
    readMcpFile('.mcp.json')
    const spec = manifest.mcpServers
    if (typeof spec === 'string' || Array.isArray(spec)) {
      const paths = typeof spec === 'string' ? [spec] : spec.filter((v): v is string => typeof v === 'string')
      for (const rel of paths) {
        if (isAbsolute(rel) || !isInsideDirectory(canonicalRoot, resolve(canonicalRoot, rel))) {
          diagnostics.push({ level: 'warn', component: 'mcp', code: 'mcp_path_invalid', message: `mcpServers 路径逃逸包根，已忽略：${rel}` })
          continue
        }
        readMcpFile(rel)
      }
    } else if (spec !== undefined) {
      addServers(`${manifestRelPath}#mcpServers`, spec)
    }
  }

  // 兼容格式的 server 级 isolation（zcode）并入策略表；合并后的定义以 manifest 为锚参与快照
  // （来源文件字节已各自入 snapshotFiles，最终 MCP 定义由 PluginStore 解析后一并纳入摘要）
  const merged: Record<string, unknown> = {}
  for (const source of rawSources) {
    for (const [key, raw] of Object.entries(source.servers)) {
      if (!isRecord(raw)) continue
      const { server, isolation, warnings } = format === 'agent-plugins-1.0'
        ? { server: raw, isolation: undefined, warnings: [] as string[] }
        : normalizeCompatServer(key, raw)
      for (const warning of warnings) diagnostics.push({ level: 'warn', component: 'mcp', code: 'mcp_isolation_invalid', message: warning })
      merged[key] = server
      if (isolation !== undefined) mcpIsolation[key] ??= isolation
    }
  }
  const mcpSources: McpDefinitionSource[] = Object.keys(merged).length === 0
    ? []
    : [{ relPath: manifestRelPath, servers: merged }]

  const surfaces = parseSurfaces(format, manifest, declaredServers, diagnostics)

  return {
    ok: true,
    resolution: {
      format,
      root: canonicalRoot,
      manifestRelPath,
      name,
      ...(typeof manifest.version === 'string' && manifest.version.trim().length > 0 && { version: manifest.version.trim() }),
      ...(typeof manifest.description === 'string' && manifest.description.trim().length > 0 && { description: manifest.description.trim() }),
      ...(parseAuthor(manifest.author ?? manifest.authors) !== undefined && { author: parseAuthor(manifest.author ?? manifest.authors) }),
      ...(typeof manifest.license === 'string' && manifest.license.trim().length > 0 && { license: manifest.license.trim() }),
      skillDirs,
      agentDirs,
      mcpSources,
      mcpIsolation,
      surfaces,
      variableAliases: FORMAT_ALIASES[format],
      snapshotFiles,
      diagnostics
    }
  }
}

/** 来源域 → 安装身份（§4.2）：bundled:<name> | local:<name> | dev:<rootHash8>:<name> */
export function buildPluginId(sourceKind: PluginSourceKind, name: string, rootHash8?: string): string {
  switch (sourceKind) {
    case 'bundled': return `bundled:${name}`
    case 'local': return `local:${name}`
    case 'dev': return `dev:${rootHash8 ?? 'unknown'}:${name}`
  }
}

/** 限定技能引用：`<pluginId>:<name>`（有界 ≤ 200；原始短名 ≤ 64） */
export function qualifiedSkillRef(pluginId: string, skillName: string): string {
  return `${pluginId}:${skillName}`
}

export const MAX_QUALIFIED_REF_LENGTH = 200

/** 插件技能根（SkillStore 第 2 级来源）：scope 决定两级启停语义（bundled/user/project） */
export interface PluginSkillRoot {
  pluginId: string
  scope: 'user' | 'project' | 'bundled'
  dir: string
}

/** 插件的子智能体定义目录（子会话座第 2 级来源）：目录下的直接 *.md 各是一枚定义，wire 名为 <pluginId>:<name> */
export interface PluginAgentRoot {
  pluginId: string
  dir: string
}

/**
 * 一枚插件子智能体定义文件的解析结论：可用（限定名与描述）或不可用（整枚不进清单的原因）。
 * 插件座不解析 frontmatter：子会话座把解析函数经 host-main 注入（PluginStoreOptions.parseAgent），
 * 插件管理页据此列出组件并转述诊断——同一套解析，不另写一份。
 */
export type PluginAgentParse = { name: string; description?: string } | { errors: string[] }

/** 解析限定引用：按最后一个分隔符拆为 (pluginId, name) —— pluginId 自身含冒号（bundled:pdf / dev:hash:name），技能名不含 */
export function parseQualifiedSkillRef(ref: string): { pluginId: string; name: string } | undefined {
  const colon = ref.lastIndexOf(':')
  if (colon <= 0 || colon === ref.length - 1) return undefined
  const name = ref.slice(colon + 1)
  if (name.length === 0 || name.length > 64 || !/^[a-z0-9-]+$/.test(name)) return undefined
  return { pluginId: ref.slice(0, colon), name }
}
