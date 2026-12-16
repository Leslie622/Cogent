/**
 * 子智能体注册表（docs/模块/子会话座.md）——启停名单、运行上限与按回合快照的 Host 侧真源。
 *
 * 状态文件 <hostRoot>/agents.json（仿 skills.json，带版本）：disabled 名单、defaultBackground、
 * 五项运行上限与只读定义的模型覆盖。语义 owner 是 Host：启动读取、单写者、先持久化再发布（约定「配置归属与
 * 启动纪律」）。文件损坏或版本不符时按默认值运行并带诊断，不阻断 Host 启动；下一次写入先
 * 用 preserveCorruptFile 留证再落新文件——降级读出的默认值不直接盖掉用户的原件（约定 §1.2 第 1 条）。
 *
 * 启停名单与模型覆盖记同一把定义身份键（definitionKey）：两个项目里的同名定义各有各的启停状态。
 * 旧版按名字写下的条目照旧生效，用户对那一枚定义再启停一次即换成键。
 *
 * 自有定义的新建、编辑与删除按作用域定位：用户目录，或 <cwd>/.cogent/agents（设置页选中的作用域）；
 * .claude 生态兼容目录、插件与内置只读。
 *
 * 快照时机（zcode docs/subagent-runtime-refresh.md:10-13）：每个父回合开始时取一次，本回合内
 * 固定用这份。因此发现不设缓存，定义文件改完下一回合生效。
 */
import { parseFrontmatter } from '@earendil-works/pi-coding-agent'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import { preserveCorruptFile } from '../../../node/corrupt-file'
import { isRecord } from '../../../shared/guards'
import type {
  AgentConfig,
  AgentConfigSetParams,
  AgentDefinitionScope,
  AgentDefinitionSummary,
  AgentListResult,
  AgentLimits,
  AgentReadResult,
  AgentSaveParams,
  AgentSetModelOverrideParams
} from '../../../protocol'
import { AGENT_COLORS, AGENT_DEFINITION_NAME_PATTERN, AGENT_LIMIT_BOUNDS } from '../../../protocol'
import { asNonEmptyString, invalid, serializeFrontmatter, validateDescription } from '../skills/frontmatter'
import { discoverAgentDefinitions } from './definitions'
import { applyModelOverride, declaredModel, definitionKey, isAgentThoughtLevel, parseModelOverrides } from './model-overrides'
import type { AgentDefinition, AgentRegistryOptions } from './types'

type AgentLimitKey = keyof AgentLimits

/**
 * 运行上限的缺省值：
 * - 深度 1（deepseek 841f76d3c519 subagent/index.ts:199-202、Codex max_depth=1）；
 * - 单会话并行数 6（对标 Codex max_threads=6；队列上限与全局上限由 Host 按它自动派生，不再拆成三项互相耦合）；
 * - 默认不限轮数（maxTurns=0），由时长上限（默认 30 分钟，不含等待用户）与前台 10 分钟无活动看门狗兜底。
 */
export const DEFAULT_AGENT_LIMITS: Readonly<AgentLimits> = {
  maxDepth: 1,
  maxRunningPerSession: 6,
  maxTurns: 0,
  maxDurationMinutes: 30
}

const LIMIT_KEYS = Object.keys(AGENT_LIMIT_BOUNDS) as AgentLimitKey[]

export function isAgentLimitKey(key: string): key is AgentLimitKey {
  return Object.hasOwn(AGENT_LIMIT_BOUNDS, key)
}

/** 一项运行上限是否落在协议给定的范围内；磁盘文件与 RPC 补丁共用 */
export function isAgentLimit(key: AgentLimitKey, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false
  const { min, max } = AGENT_LIMIT_BOUNDS[key]
  return value >= min && value <= max
}

function defaultAgentConfig(): AgentConfig {
  return { disabled: [], defaultBackground: true, limits: { ...DEFAULT_AGENT_LIMITS } }
}

/** 解析已解析成 JSON 的 agents.json 值：版本或形状不符返回 undefined（旧 v1 缺少 maxDurationMinutes 时按默认值补齐） */
export function parseAgentConfigValue(value: unknown): AgentConfig | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.defaultBackground !== 'boolean' || !isRecord(value.limits)) return undefined
  const disabled = value.disabled
  if (!Array.isArray(disabled) || disabled.some((item) => typeof item !== 'string')) return undefined
  const limits = {} as Record<AgentLimitKey, number>
  for (const key of LIMIT_KEYS) {
    const raw = value.limits[key]
    if (key === 'maxDurationMinutes' && raw === undefined) {
      limits[key] = DEFAULT_AGENT_LIMITS.maxDurationMinutes
      continue
    }
    if (!isAgentLimit(key, raw)) return undefined
    limits[key] = raw
  }
  const overrides = value.modelOverrides === undefined ? undefined : parseModelOverrides(value.modelOverrides)
  if (value.modelOverrides !== undefined && overrides === undefined) return undefined
  return { disabled: disabled as string[], defaultBackground: value.defaultBackground, limits, ...(overrides !== undefined && { modelOverrides: overrides }) }
}

/** 解析 agents.json 正文，读不懂时给出原因（由调用方带诊断降级） */
function parseAgentConfigFile(text: string): { config: AgentConfig } | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { error: `不是合法 JSON（${error instanceof Error ? error.message : String(error)}）` }
  }
  const config = parseAgentConfigValue(value)
  return config === undefined ? { error: '版本或形状不符（期望 { version: 1, disabled, defaultBackground, limits }）' } : { config }
}

/** 读状态文件。读不到或读不懂都按默认值运行并带回诊断——偏好文件不该拦住 Host 启动 */
function loadAgentConfig(path: string): { config: AgentConfig; errors: string[] } {
  if (!existsSync(path)) return { config: defaultAgentConfig(), errors: [] }
  const fallback = (reason: string): { config: AgentConfig; errors: string[] } => ({
    config: defaultAgentConfig(),
    errors: [`${path}: ${reason}，已按默认值运行`]
  })
  try {
    const text = readFileSync(path, 'utf8')
    const parsed = parseAgentConfigFile(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
    return 'config' in parsed ? { config: parsed.config, errors: [] } : fallback(parsed.error)
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error))
  }
}

/** 定义 → agents.list 与 cogent_agents 段共用的摘要投影（enabled 只对列表有意义，段里恒为真） */
export function toAgentSummary(agent: AgentDefinition, enabled: boolean): AgentDefinitionSummary {
  return {
    name: agent.name,
    description: agent.description,
    source: agent.source,
    origin: agent.origin,
    ...(agent.path !== undefined && { path: agent.path }),
    ...(agent.pluginId !== undefined && { pluginId: agent.pluginId }),
    ...(agent.tools !== undefined && { tools: agent.tools }),
    ...(agent.disallowedTools !== undefined && { disallowedTools: agent.disallowedTools }),
    ...(agent.model !== undefined && { model: agent.model }),
    ...(agent.thoughtLevel !== undefined && { thoughtLevel: agent.thoughtLevel }),
    ...(agent.color !== undefined && { color: agent.color }),
    ...(agent.permissionMode !== undefined && { permissionMode: agent.permissionMode }),
    ...(agent.planOnly && { planOnly: true }),
    ...(agent.maxTurns !== undefined && { maxTurns: agent.maxTurns }),
    ...(agent.skills !== undefined && { skills: agent.skills }),
    ...(agent.background !== undefined && { background: agent.background }),
    ...(!agent.injectAgentsMd && { injectAgentsMd: false }),
    ...(agent.mcpServers !== undefined && { mcpServers: agent.mcpServers }),
    ...(agent.readonly && { readonly: true }),
    enabled,
    ...(agent.unsupportedFields.length > 0 && { unsupportedFields: agent.unsupportedFields }),
    ...(agent.diagnostics.length > 0 && { diagnostics: agent.diagnostics })
  }
}

/** 启停名单的条目是定义身份键；旧版文件里是裸名字，照旧按名字生效。名字里出不了 `[`，两种条目不会撞 */
function isDisabled(agent: AgentDefinition, disabled: readonly string[]): boolean {
  return disabled.includes(definitionKey(agent)) || disabled.includes(agent.name)
}

/** 数组字段：缺省 = 不改；空数组（或全空白项）= 清除，回到继承 */
function setList(record: Record<string, unknown>, key: string, value: readonly string[] | undefined): void {
  if (value === undefined) return
  const items = value.map((item) => item.trim()).filter((item) => item.length > 0)
  if (items.length === 0) delete record[key]
  else record[key] = items
}

export class AgentRegistry {
  private readonly userDir: string
  private readonly configFile: string
  private readonly userClaudeDir?: string
  private readonly pluginRoots: AgentRegistryOptions['pluginRoots']
  private readonly projectDirs: AgentRegistryOptions['projectDirs']
  private config: AgentConfig
  /** 启动时状态文件的诊断；下一次成功写入后清空 */
  private configErrors: string[]

  constructor(root: string, opts: AgentRegistryOptions = {}) {
    this.userDir = join(root, 'agents')
    this.configFile = join(root, 'agents.json')
    this.userClaudeDir = opts.claudeRoot === undefined ? undefined : join(opts.claudeRoot, 'agents')
    this.pluginRoots = opts.pluginRoots
    this.projectDirs = opts.projectDirs
    const loaded = loadAgentConfig(this.configFile)
    this.config = loaded.config
    this.configErrors = loaded.errors
  }

  private discover(cwds: readonly string[]): { agents: AgentDefinition[]; errors: string[] } {
    return discoverAgentDefinitions(
      { pluginRoots: this.pluginRoots, userClaudeDir: this.userClaudeDir, userDir: this.userDir, projectDirs: this.projectDirs },
      cwds
    )
  }

  /** agents.list 响应。cwd 缺省 = 内置、插件与用户级视图；带 cwd = 含项目级定义的合并视图。列表即管理面，含被禁用项 */
  list(cwd?: string): AgentListResult {
    const { agents, errors } = this.discover(cwd === undefined ? [] : [cwd])
    return {
      agents: agents.map((agent) => {
        const rawOverride = this.config.modelOverrides?.[definitionKey(agent)]
        const definition = declaredModel(agent)
        const override =
          rawOverride !== undefined && definition === undefined && rawOverride.model === 'inherit' && rawOverride.thoughtLevel === undefined
            ? undefined
            : rawOverride
        return {
          ...toAgentSummary(applyModelOverride(agent, override), !isDisabled(agent, this.config.disabled)),
          ...(override !== undefined && { modelOverride: { ...override }, ...(definition !== undefined && { definitionModel: definition }) })
        }
      }),
      errors: [...errors, ...this.configErrors]
    }
  }

  /** 每回合快照：已启用的定义（求值后的有效集，同名后者胜）。无缓存——改完定义文件下一回合生效 */
  snapshot(cwds: readonly string[]): { agents: AgentDefinition[]; errors: string[] } {
    const { agents, errors } = this.discover(cwds)
    return {
      agents: agents.filter((agent) => !isDisabled(agent, this.config.disabled)).map((agent) => applyModelOverride(agent, this.config.modelOverrides?.[definitionKey(agent)])),
      errors: [...errors, ...this.configErrors]
    }
  }

  getConfig(): AgentConfig {
    return structuredClone(this.config)
  }

  /** 写配置：先落盘再发布。disabled 整表替换（条目是定义身份键），limits 只改带到的项；返回值与入参都不与内部状态共用引用 */
  updateConfig(patch: AgentConfigSetParams): AgentConfig {
    const next: AgentConfig = {
      ...this.config,
      disabled: patch.disabled === undefined ? [...this.config.disabled] : [...patch.disabled],
      defaultBackground: patch.defaultBackground ?? this.config.defaultBackground,
      limits: { ...this.config.limits, ...patch.limits }
    }
    this.persist(next)
    this.config = next
    return this.getConfig()
  }

  /** 只读定义的模型选择单独落配置；来源键隔离同名定义，插件升级不依赖安装目录。 */
  setModelOverride(params: AgentSetModelOverrideParams): void {
    const agent = this.discover(params.cwd === undefined ? [] : [params.cwd]).agents.find(candidate => candidate.name === params.name)
    if (agent === undefined) invalid([`子智能体 "${params.name}" 不存在`])
    if (!agent.readonly) invalid(['自有定义（用户目录与项目 .cogent/agents）请通过编辑表单选择模型'])
    const overrides = { ...this.config.modelOverrides }
    const key = definitionKey(agent)
    if (
      (params.model === undefined && params.thoughtLevel === undefined) ||
      (params.model === 'inherit' && params.thoughtLevel === undefined && declaredModel(agent) === undefined)
    ) {
      delete overrides[key]
    } else {
      const parsed = parseModelOverrides({ [key]: { model: params.model, thoughtLevel: params.thoughtLevel } })
      if (parsed === undefined) invalid(['子智能体模型覆盖的 model 或 thoughtLevel 不合法'])
      overrides[key] = parsed[key]
    }
    const next = { ...this.config, modelOverrides: overrides }
    this.persist(next)
    this.config = next
  }

  /**
   * 按名启停。任意已发现的定义都可启停；项目视图须带 cwd。名单里记该定义的身份键：同名后来者胜，
   * 这里拿到的一定是当前视图里可见的那一枚。旧版按名字记下的条目随这次表态一并换成键。
   */
  setEnabled(name: string, enabled: boolean, cwd?: string): void {
    const agent = this.discover(cwd === undefined ? [] : [cwd]).agents.find((candidate) => candidate.name === name)
    if (agent === undefined) invalid([`子智能体 "${name}" 不存在或不可启停`])
    const disabled = new Set(this.config.disabled)
    disabled.delete(agent.name)
    if (enabled) disabled.delete(definitionKey(agent))
    else disabled.add(definitionKey(agent))
    this.updateConfig({ disabled: [...disabled] })
  }

  /** 先持久化再发布。启动诊断还在 = 盘上那份读不懂：先留证再写，写失败时内存与诊断都保持原样 */
  private persist(config: AgentConfig): void {
    mkdirSync(dirname(this.configFile), { recursive: true })
    if (this.configErrors.length > 0 && existsSync(this.configFile)) preserveCorruptFile(this.configFile)
    writeAtomicFileSync(this.configFile, `${JSON.stringify({ version: 1, ...config }, null, 2)}\n`)
    this.configErrors = []
  }

  /**
   * 读一枚自有定义的文件内容（agents.read 委托，设置页编辑器）。按当前视图找同名且胜出的那一枚：
   * 只有用户目录与项目 .cogent/agents 里的可编辑，内置、插件与 .claude 按只读拒绝。
   * 正文取 frontmatter 之后的部分；字段取解析后的定义（与运行期看到的是同一份）。
   */
  read(name: string, cwd?: string): AgentReadResult {
    if (!AGENT_DEFINITION_NAME_PATTERN.test(name)) invalid([`名字 "${name}" 不合法（小写字母、数字、连字符，1–64 字符）`])
    const agent = this.discover(cwd === undefined ? [] : [cwd]).agents.find((candidate) => candidate.name === name)
    if (agent === undefined || agent.readonly || agent.path === undefined) {
      invalid([`子智能体 "${name}" 不可编辑：内置、插件与 .claude 里的定义只读，只有用户目录和项目 .cogent/agents 里的可以改`])
    }
    const { body } = parseFrontmatter(readFileSync(agent.path, 'utf8'))
    return {
      name: agent.name,
      description: agent.description,
      body: body.trim(),
      ...(agent.tools !== undefined && { tools: agent.tools }),
      ...(agent.disallowedTools !== undefined && { disallowedTools: agent.disallowedTools }),
      ...(agent.model !== undefined && { model: agent.model }),
      ...(agent.thoughtLevel !== undefined && { thoughtLevel: agent.thoughtLevel }),
      ...(agent.color !== undefined && { color: agent.color }),
      ...(!agent.injectAgentsMd && { injectAgentsMd: false }),
      ...(agent.maxTurns !== undefined && { maxTurns: agent.maxTurns }),
      ...(agent.background !== undefined && { background: agent.background })
    }
  }

  /** 自有定义的存放目录：用户目录，或 <cwd>/.cogent/agents（技能座的项目目录同一口径） */
  private writableDirFor(scope: AgentDefinitionScope, cwd: string | undefined): string {
    if (scope === 'user') return this.userDir
    if (cwd === undefined) invalid(['scope=project 需要 cwd（项目定义目录所在工作区）'])
    return join(cwd, '.cogent', 'agents')
  }

  /**
   * 新建或编辑一枚自有定义（agents.save 委托）。scope 缺省 = 用户目录；project 写 <cwd>/.cogent/agents，须带 cwd。
   * 编辑改原文件：按作用域在当前视图里找同名的那一枚——项目定义可能躺在祖先目录里（近者胜），
   * 用户定义的文件名也可以与声明名不一致。编辑既有文件时读取原 frontmatter 无损合并，未提交字段原样保留；
   * 旧 tools: [] 仍表示清除，toolsMode: none 才显式写「不给工具」。两者都未提交时保住原工具策略。
   */
  save(params: AgentSaveParams): string {
    if (!AGENT_DEFINITION_NAME_PATTERN.test(params.name)) invalid([`名字 "${params.name}" 不合法（小写字母、数字、连字符，1–64 字符）`])
    const descriptionError = validateDescription(params.description)
    if (descriptionError !== undefined) invalid([descriptionError])
    if (params.body.trim() === '') invalid(['正文不能为空（正文即 system prompt）'])
    const scope: AgentDefinitionScope = params.scope ?? 'user'
    const current = this.discover(params.cwd === undefined ? [] : [params.cwd]).agents.find(
      (agent): agent is AgentDefinition & { path: string } =>
        agent.name === params.name && agent.source === scope && agent.origin === 'cogent' && agent.path !== undefined
    )
    const target = current?.path ?? join(this.writableDirFor(scope, params.cwd), `${params.name}.md`)
    // 可编辑定义的模型以表单为准：这一枚若还留着早先经行内菜单写下的用户覆盖，先清掉——
    // 项目 .cogent/agents 的定义在本座早期版本里是只读的，覆盖会继续在运行时生效，而设置页已没有入口清它
    if (current !== undefined) this.dropModelOverride(current)
    let existing: Record<string, unknown> = {}
    if (existsSync(target)) {
      let frontmatter: unknown
      try {
        frontmatter = parseFrontmatter(readFileSync(target, 'utf8')).frontmatter
      } catch {
        invalid([`${target} 的 YAML frontmatter 无法解析：请先修复或删除该文件，再保存`])
      }
      // 新建时目标文件已被另一枚定义占着（文件名与声明名不一致）：写下去会让那一枚悄悄消失
      if (current === undefined && isRecord(frontmatter)) {
        const occupant = asNonEmptyString(frontmatter.name) ?? basename(target, '.md').toLowerCase()
        if (occupant !== params.name) invalid([`${basename(target)} 里定义的是 "${occupant}"：换个名字，或去编辑那一枚`])
      }
      existing = isRecord(frontmatter) ? frontmatter : {}
    }
    const merged: Record<string, unknown> = { ...existing, name: params.name, description: params.description.trim() }
    if (params.toolsMode === 'none') merged.tools = []
    else if (params.toolsMode === 'inherit') delete merged.tools
    else {
      if (params.toolsMode === 'custom' && !params.tools?.some(tool => tool.trim() !== '')) invalid(['自定义工具不能为空；不给工具请选择「不提供工具」'])
      setList(merged, 'tools', params.tools)
    }
    setList(merged, 'disallowedTools', params.disallowedTools)
    if (params.model !== undefined) {
      const model = params.model.trim()
      if (model === '' || model === 'inherit') delete merged.model
      else merged.model = model
    }
    if (params.thoughtLevel !== undefined) {
      if (params.thoughtLevel === '') delete merged.thoughtLevel
      else if (isAgentThoughtLevel(params.thoughtLevel)) merged.thoughtLevel = params.thoughtLevel
      else invalid(['thoughtLevel 不是有效思考档位'])
    }
    if (params.color !== undefined) {
      if (params.color === '') delete merged.color
      else if ((AGENT_COLORS as readonly string[]).includes(params.color)) merged.color = params.color
      else invalid(['color 不是有效颜色标记'])
    }
    if (params.injectAgentsMd !== undefined) merged.injectAgentsMd = params.injectAgentsMd
    if (params.maxTurns === null) delete merged.maxTurns
    else if (params.maxTurns !== undefined) merged.maxTurns = params.maxTurns
    if (params.background === null) delete merged.background
    else if (params.background !== undefined) merged.background = params.background
    mkdirSync(dirname(target), { recursive: true })
    writeAtomicFileSync(target, `${serializeFrontmatter(merged)}\n\n${params.body.trim()}\n`)
    return target
  }

  /**
   * 删除自有目录里的一枚定义（agents.delete 委托）。用户目录按声明名找文件，同名的文件一并删除；
   * 项目目录（带 cwd）只删当前视图里胜出的那一枚——近者胜，祖先目录里更远的那份不动。两者都清出启停名单。
   */
  delete(name: string, cwd?: string): void {
    if (!AGENT_DEFINITION_NAME_PATTERN.test(name)) invalid([`名字 "${name}" 不合法（小写字母、数字、连字符，1–64 字符）`])
    const winner = this.discover(cwd === undefined ? [] : [cwd]).agents.find((candidate) => candidate.name === name)
    if (winner?.source === 'project') {
      if (winner.origin !== 'cogent' || winner.path === undefined) {
        invalid([`子智能体 "${name}" 在项目的 .claude/agents 里：生态兼容目录不可删除，可用启停开关禁用`])
      }
      rmSync(winner.path, { force: true })
      const stale = new Set([name, definitionKey(winner)])
      if (this.config.disabled.some((item) => stale.has(item))) this.updateConfig({ disabled: this.config.disabled.filter((item) => !stale.has(item)) })
      // 同一位置日后重建的定义不吃旧覆盖
      this.dropModelOverride(winner)
      return
    }
    const owned = this.discover([]).agents.filter(
      (agent): agent is AgentDefinition & { path: string } =>
        agent.name === name && agent.source === 'user' && agent.origin === 'cogent' && agent.path !== undefined
    )
    if (owned.length === 0) invalid([`子智能体 "${name}" 不在用户目录：内置、插件与 .claude 里的定义不可删除，可用启停开关禁用`])
    for (const agent of owned) rmSync(agent.path, { force: true })
    const stale = new Set([name, ...owned.map(definitionKey)])
    if (this.config.disabled.some((item) => stale.has(item))) this.updateConfig({ disabled: this.config.disabled.filter((item) => !stale.has(item)) })
    for (const agent of owned) this.dropModelOverride(agent)
  }

  /** 清掉一枚定义名下残留的用户模型覆盖；没有就不写盘。可编辑定义的模型以表单为准 */
  private dropModelOverride(agent: AgentDefinition): void {
    const key = definitionKey(agent)
    if (this.config.modelOverrides?.[key] === undefined) return
    const modelOverrides = { ...this.config.modelOverrides }
    delete modelOverrides[key]
    const next = { ...this.config, modelOverrides }
    this.persist(next)
    this.config = next
  }

  /**
   * 核验并返回自有定义目录的真实路径（agents.revealTarget 委托，供主进程安全打开文件夹）；目录不存在则建出。
   * 不带 cwd = 用户目录；带 cwd = 该项目的 .cogent/agents（先校验工作区目录本身存在且是目录，防错造空树）。
   */
  revealDir(cwd?: string): string {
    if (cwd !== undefined) {
      let exists = false
      try {
        exists = statSync(cwd).isDirectory()
      } catch {
        exists = false
      }
      if (!exists) invalid([`项目工作区目录不存在或不是目录：${cwd}`])
    }
    const dir = cwd === undefined ? this.userDir : join(cwd, '.cogent', 'agents')
    mkdirSync(dir, { recursive: true })
    return realpathSync.native(dir)
  }

  revealUserDir(): string {
    return this.revealDir()
  }
}
