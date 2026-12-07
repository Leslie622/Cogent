/**
 * 子智能体定义的发现与解析（docs/模块/子会话座.md）：内置垫底，插件、用户、项目逐层覆盖，
 * 同名后者胜并留诊断（zcode a4b4445141eb core/subagent/profile.ts:46-70 同则）。
 *
 * 只读目录扫描 + 纯解析，不写盘：启停与上限在 registry.ts，工具面与档位求值在 policy.ts。
 * 任何解析错误都让整枚定义不进清单、只进 errors——半解析的定义跑起来比没有更糟；
 * 字段级的取值问题（未识别的 color、越界的 maxTurns）只忽略该字段并留诊断。
 * 项目级定义的 permissionMode 在解析时剥离：项目文件是仓库输入，不能靠 frontmatter 改权限
 * （zcode packages/shared/src/subagent-profile-parser.ts:62-66 同则）。
 */
import { parseFrontmatter } from '@earendil-works/pi-coding-agent'
import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { basename, join } from 'node:path'
import {
  AGENT_COLORS,
  AGENT_DEFINITION_NAME_PATTERN,
  AGENT_MAX_TURNS_CAP,
  type AgentColor,
  type AgentDefinitionSource,
  type PermissionMode
} from '../../../protocol'
import { EXPLORE_AGENT_PROMPT, GENERAL_AGENT_PROMPT } from '../prompts/subagent'
import { nativeRealpath } from '../skills/discovery'
import { MAX_DESCRIPTION_LENGTH, asNonEmptyString, parseAllowedTools } from '../skills/frontmatter'
import type { PluginAgentParse, PluginAgentRoot } from '../plugins/manifest'
import type { AgentDefinition, AgentDefinitionOrigin } from './types'

/** frontmatter 里本座消费的字段；其余原样留在磁盘，名字进 unsupportedFields 供设置页提示 */
const CONSUMED_FIELDS: ReadonlySet<string> = new Set([
  'name', 'description', 'tools', 'disallowedTools', 'model', 'thoughtLevel', 'color',
  'permissionMode', 'maxTurns', 'skills', 'background', 'injectAgentsMd', 'mcpServers'
])

/** 权限档位的写法 → Cogent 档位。plan 不是档位而是只读约束；default 是 Claude 生态的「先问」 */
const PERMISSION_MODES: ReadonlyMap<string, PermissionMode | 'plan'> = new Map([
  ['ask', 'ask'],
  ['default', 'ask'],
  ['autonomous', 'autonomous'],
  ['acceptEdits', 'autonomous'],
  ['auto', 'auto'],
  ['dontAsk', 'auto'],
  ['bypassPermissions', 'auto'],
  ['plan', 'plan']
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAgentColor(value: string | undefined): value is AgentColor {
  return value !== undefined && (AGENT_COLORS as readonly string[]).includes(value)
}

/**
 * 可在设置页编辑、删除的定义：自有目录里的（用户目录与项目的 .cogent/agents）。
 * .claude 生态兼容目录、插件与内置只读——它们不是用户手上的文件，改了会被同步或升级覆盖。
 */
export function isOwnedDefinition(agent: { source: AgentDefinitionSource; origin: AgentDefinitionOrigin }): boolean {
  return agent.origin === 'cogent' && (agent.source === 'user' || agent.source === 'project')
}

/**
 * 内置类型：正文在 prompts/subagent.ts。explore 不给 bash——Cogent 的 bash 只读分类未实施，
 * 无法保证 shell 不改状态；也不注入 AGENTS.md（zcode core/subagent/profile.ts:23-37、72-87）。
 * 每次返回新对象：发现结果会被挂诊断，不能让共享常量被改写。
 */
export function builtinAgentDefinitions(): AgentDefinition[] {
  return [
    {
      name: 'general',
      description: '通用子智能体：继承主智能体的全部工具，适合需要读改文件或运行命令的独立子任务。',
      source: 'builtin',
      origin: 'cogent',
      systemPrompt: GENERAL_AGENT_PROMPT,
      injectAgentsMd: true,
      planOnly: false,
      unsupportedFields: [],
      diagnostics: [],
      readonly: true
    },
    {
      name: 'explore',
      description: '只读探索：快速定位实现、梳理调用关系、回答「在哪里」「怎么做的」，不修改任何文件。大范围搜索交给它，节省主会话上下文。',
      source: 'builtin',
      origin: 'cogent',
      systemPrompt: EXPLORE_AGENT_PROMPT,
      tools: ['read', 'grep', 'find', 'ls', 'tool_search'],
      injectAgentsMd: false,
      planOnly: false,
      unsupportedFields: [],
      diagnostics: [],
      readonly: true
    }
  ]
}

export interface AgentDefinitionFile {
  path: string
  source: AgentDefinitionSource
  origin: AgentDefinitionOrigin
  /** 插件定义：限定名前缀 */
  pluginId?: string
}

export type ParsedAgentDefinition = { ok: true; definition: AgentDefinition } | { ok: false; errors: string[] }

/**
 * 解析一枚定义文件。名字取 frontmatter.name，缺省取文件名；插件定义的名字是限定名
 * <pluginId>:<name>，裸名别名在 policy.ts 的 resolveAgentType 里解析。
 */
export function parseAgentDefinition(raw: string, file: AgentDefinitionFile): ParsedAgentDefinition {
  const fail = (message: string): ParsedAgentDefinition => ({ ok: false, errors: [message] })
  let frontmatter: unknown
  let systemPrompt: string
  try {
    const parsed = parseFrontmatter(raw)
    frontmatter = parsed.frontmatter
    systemPrompt = parsed.body
  } catch (error) {
    // 只取解析器消息的首行并去掉行尾冒号：其后是指向出错位置的摘录，多行内容不进一行诊断
    const reason = (error instanceof Error ? error.message : String(error)).split('\n', 1)[0].replace(/:\s*$/, '')
    return fail(`YAML frontmatter 解析失败（${reason}）`)
  }
  if (!isRecord(frontmatter)) return fail('frontmatter 须为键值映射')

  const bareName = asNonEmptyString(frontmatter.name) ?? basename(file.path, '.md').toLowerCase()
  const description = asNonEmptyString(frontmatter.description)
  if (!AGENT_DEFINITION_NAME_PATTERN.test(bareName)) return fail(`name "${bareName}" 不合法（小写字母、数字、连字符，1–64 字符）`)
  if (description === undefined) return fail('缺少必填的 description')
  if (description.length > MAX_DESCRIPTION_LENGTH) return fail(`description 超过 ${MAX_DESCRIPTION_LENGTH} 字符（${description.length}）`)
  if (systemPrompt.trim() === '') return fail('正文为空（正文即 system prompt）')

  const diagnostics: string[] = []
  const booleanField = (key: string): boolean | undefined => {
    const value = frontmatter[key]
    if (value === undefined) return undefined
    if (typeof value !== 'boolean') {
      diagnostics.push(`${key} 须为布尔值，已忽略`)
      return undefined
    }
    return value
  }

  const rawTurns = frontmatter.maxTurns
  let maxTurns: number | undefined
  if (rawTurns !== undefined) {
    if (typeof rawTurns !== 'number' || !Number.isInteger(rawTurns) || rawTurns < 1) diagnostics.push('maxTurns 须为正整数，已忽略')
    else if (rawTurns > AGENT_MAX_TURNS_CAP) {
      maxTurns = AGENT_MAX_TURNS_CAP
      diagnostics.push(`maxTurns 超过封顶值，按 ${AGENT_MAX_TURNS_CAP} 生效`)
    } else maxTurns = rawTurns
  }

  const rawColor = asNonEmptyString(frontmatter.color)
  const color = isAgentColor(rawColor) ? rawColor : undefined
  if (rawColor !== undefined && color === undefined) diagnostics.push(`color "${rawColor}" 不在预设内，已忽略`)

  let permissionMode: PermissionMode | undefined
  let planOnly = false
  const declaredMode = asNonEmptyString(frontmatter.permissionMode)
  if (declaredMode !== undefined) {
    const mapped = PERMISSION_MODES.get(declaredMode)
    if (mapped === undefined) diagnostics.push(`permissionMode "${declaredMode}" 未识别，已忽略`)
    else if (file.source === 'project') diagnostics.push('项目级定义不能声明 permissionMode，已忽略（仓库文件不改权限）')
    else if (mapped === 'plan') planOnly = true
    else permissionMode = mapped
  }

  const tools = toolList(frontmatter.tools)
  const disallowedTools = toolList(frontmatter.disallowedTools)
  const rawModel = asNonEmptyString(frontmatter.model)
  const thoughtLevel = asNonEmptyString(frontmatter.thoughtLevel)
  const background = booleanField('background')
  const injectAgentsMd = booleanField('injectAgentsMd') !== false
  const skills = parseAllowedTools(frontmatter.skills)
  const mcpServers = parseAllowedTools(frontmatter.mcpServers)

  return {
    ok: true,
    definition: {
      name: file.pluginId === undefined ? bareName : `${file.pluginId}:${bareName}`,
      description,
      source: file.source,
      origin: file.origin,
      path: file.path,
      ...(file.pluginId !== undefined && { pluginId: file.pluginId }),
      systemPrompt: systemPrompt.trim(),
      ...(tools !== undefined && { tools }),
      ...(disallowedTools !== undefined && { disallowedTools }),
      ...(rawModel !== undefined && rawModel !== 'inherit' && { model: rawModel }),
      ...(thoughtLevel !== undefined && { thoughtLevel }),
      ...(color !== undefined && { color }),
      ...(permissionMode !== undefined && { permissionMode }),
      planOnly,
      ...(maxTurns !== undefined && { maxTurns }),
      ...(skills !== undefined && { skills }),
      ...(background !== undefined && { background }),
      injectAgentsMd,
      ...(mcpServers !== undefined && { mcpServers }),
      unsupportedFields: Object.keys(frontmatter).filter((key) => !CONSUMED_FIELDS.has(key)),
      diagnostics,
      readonly: !isOwnedDefinition(file)
    }
  }
}

/**
 * tools / disallowedTools：`Bash(git:*)` 形态的括注只取工具名（zcode toolNameFromSpec 同则），
 * 生态目录里的定义因此不必改写；显式空数组 = 不给工具（zcode optionalList 同则），与缺省的继承区分。
 */
function toolList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw) && raw.length === 0) return []
  return parseAllowedTools(raw)?.map((item) => {
    const spec = item.indexOf('(')
    return spec === -1 ? item : item.slice(0, spec).trim()
  }).filter((item) => item.length > 0)
}

/** 诊断用的来源标签（不带路径，列表一行放得下） */
export function formatAgentSourceLabel(agent: Pick<AgentDefinition, 'source' | 'origin' | 'pluginId'>): string {
  if (agent.source === 'builtin') return '内置'
  if (agent.source === 'plugin') return `插件 ${agent.pluginId ?? ''}`
  if (agent.origin === 'claude') return agent.source === 'project' ? '项目 .claude' : '用户 .claude'
  return agent.source === 'project' ? '项目级' : '用户级'
}

export interface AgentDefinitionRoots {
  pluginRoots?: (cwds: readonly string[]) => readonly PluginAgentRoot[]
  /** 用户级生态兼容目录（~/.claude/agents，只读） */
  userClaudeDir?: string
  /** 用户级自有目录（<hostRoot>/agents，唯一可写） */
  userDir: string
  /** 项目祖先目录（远祖先在前，近者胜）；每个目录扫 .claude/agents 与 .cogent/agents */
  projectDirs?: (cwds: readonly string[]) => readonly string[]
}

/**
 * 插件定义的裸名别名（policy.ts 的 resolveAgentType 按同一规则解析）：全插件集内唯一、且不与任何
 * 其他类型同名才成立；不成立的在这里留诊断，调用时要用限定名（zcode bootstrap/subagents.ts:138-165 同则）。
 */
function noteBareNameAliases(agents: ReadonlyMap<string, AgentDefinition>): void {
  const bareCounts = new Map<string, number>()
  for (const agent of agents.values()) {
    if (agent.source !== 'plugin') continue
    const bare = agent.name.slice(agent.name.lastIndexOf(':') + 1)
    bareCounts.set(bare, (bareCounts.get(bare) ?? 0) + 1)
  }
  for (const agent of agents.values()) {
    if (agent.source !== 'plugin') continue
    const bare = agent.name.slice(agent.name.lastIndexOf(':') + 1)
    if ((bareCounts.get(bare) ?? 0) > 1) agent.diagnostics.push(`裸名 "${bare}" 在多个插件定义里出现，点名需用限定名`)
    else if (agents.has(bare)) agent.diagnostics.push(`裸名 "${bare}" 与已有类型同名，点名需用限定名`)
  }
}

/**
 * 发现全部有效定义：内置 → 插件 → 用户生态 → 用户自有 → 项目逐级祖先，同名后者覆盖前者。
 * 目录按真实路径去重（多根工作区共享祖先时不重复扫描、不误报冲突）；只收目录下的直接 *.md。
 */
export function discoverAgentDefinitions(roots: AgentDefinitionRoots, cwds: readonly string[] = []): { agents: AgentDefinition[]; errors: string[] } {
  const byName = new Map<string, AgentDefinition>()
  const errors: string[] = []
  const seenDirs = new Set<string>()

  const add = (definition: AgentDefinition): void => {
    const existing = byName.get(definition.name)
    if (existing !== undefined) {
      errors.push(`子智能体 "${definition.name}" 同名冲突：${definition.path ?? '内置'} 覆盖 ${existing.path ?? '内置'}`)
      definition.diagnostics.push(`已覆盖低优先级同名定义（${formatAgentSourceLabel(existing)}）`)
    }
    byName.set(definition.name, definition)
  }

  const addDir = (dir: string, source: AgentDefinitionSource, origin: AgentDefinitionOrigin, pluginId?: string): void => {
    if (!existsSync(dir)) return
    const identity = nativeRealpath(dir)
    if (seenDirs.has(identity)) return
    seenDirs.add(identity)
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      errors.push(`${dir}: 无法读取目录`)
      return
    }
    // 按码位排序：readdir 的顺序随文件系统而异，清单顺序要跨平台稳定（它决定 cogent_agents 段的文本与提示词缓存）
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      // 符号链接也算：dotfiles 管理器常把定义文件链进来；悬空链接在读取时失败，进 errors
      if (!entry.name.endsWith('.md') || entry.name.startsWith('.') || (!entry.isFile() && !entry.isSymbolicLink())) continue
      const path = join(dir, entry.name)
      const result = readAgentDefinition(path, { path, source, origin, ...(pluginId !== undefined && { pluginId }) })
      if (result.ok) add(result.definition)
      else errors.push(...result.errors.map((message) => `${path}: ${message}`))
    }
  }

  for (const definition of builtinAgentDefinitions()) add(definition)
  for (const root of roots.pluginRoots?.(cwds) ?? []) addDir(root.dir, 'plugin', 'cogent', root.pluginId)
  if (roots.userClaudeDir !== undefined) addDir(roots.userClaudeDir, 'user', 'claude')
  addDir(roots.userDir, 'user', 'cogent')
  for (const dir of roots.projectDirs?.(cwds) ?? []) {
    addDir(join(dir, '.claude', 'agents'), 'project', 'claude')
    addDir(join(dir, '.cogent', 'agents'), 'project', 'cogent')
  }
  noteBareNameAliases(byName)
  return { agents: [...byName.values()], errors }
}

/** 读一枚定义文件并解析；读不到与解析不了同样进 errors（消息不带路径，由调用方按需加前缀） */
export function readAgentDefinition(path: string, file: AgentDefinitionFile): ParsedAgentDefinition {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { ok: false, errors: ['读取失败'] }
  }
  return parseAgentDefinition(raw, file)
}

/**
 * 插件座用的解析入口（host-main 注入 PluginStoreOptions.parseAgent，插件座因此不依赖本座）：
 * 插件管理页据此列出限定名与描述、把坏文件记进诊断。真正的发现在 discoverAgentDefinitions，同一套解析。
 */
export function readPluginAgent(path: string, pluginId: string): PluginAgentParse {
  const result = readAgentDefinition(path, { path, source: 'plugin', origin: 'cogent', pluginId })
  return result.ok ? { name: result.definition.name, description: result.definition.description } : { errors: result.errors }
}
