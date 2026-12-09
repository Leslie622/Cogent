import { SkillArchive } from './archive'
import { discoverSkills } from './discovery'

import { isStrictSubpath, listSkillResources, scanSkillResources } from './discovery'
import { invalid, serializeFrontmatter, validateDescription, validateSkillName } from './frontmatter'
import type { DiscoveredSkill, InvalidSkillRecord, LoadedSkillResult, ProjectState, SkillExecutionContext, SkillSaveOptions, SkillStoreOptions, UserState } from './types'

export { listSkillResources, MAX_RESOURCE_FILES, scanSkillResources } from './discovery'
export { validateSkillName } from './frontmatter'
export type * from './types'
/**
 * 技能 store（docs/模块/技能座.md）—— Host 侧技能目录的
 * 多源发现 / 合并 / 两级启停 / 无损编辑 / 统一执行加载 / 安全导入导出真源。
 *
 * 完整 7 级发现优先级（后者覆盖前者，近者胜 + 冲突诊断；同文件经 realpathSync.native 去重）：
 * 1. bundled 内置技能层（垫底只读，随包分发）
 * 2. 插件技能根（docs/模块/插件座.md；由 PluginStore 注入已启用插件的技能目录，
 *    插件内部按 bundled → local → dev 顺序；同包/跨包短名冲突按先到先得）
 * 3. 用户生态 ~/.claude/skills（只读）
 * 4. 用户生态 ~/.agents/skills（只读）
 * 5. 用户自有 ~/.cogent/skills（可读写）
 * 6. 自定义额外目录 customDirs（只读，按配置序）
 * 7. 项目目录（自 .git worktree 根逐级向下至当前 cwd，每级按 .claude → .agents → .cogent 递进）
 *
 * 加载收口：
 * - 专用 `skill` 工具与用户显式触发（$`/` 实体、`/skill:`）100% 共用 `loadForExecution`：
 *   无缓存活快照、100KB 字节截断、附属资源清单、通用变量映射表（正文强制 allowSensitive: false）
 *   与统一 `<skill_content>` 外壳。
 * - `save()` 编辑既有技能时读取原 frontmatter 并无损合并，绝不抹掉 license / compatibility /
 *   metadata / allowed-tools / context / agent 等标准或扩展字段。
 */
import { createHash } from 'node:crypto'
import {
  parseFrontmatter,
  stripFrontmatter
} from '@earendil-works/pi-coding-agent'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import type {
  SkillImportResult,
  SkillListResult,
  SkillReadResult,
  SkillScope,
  SkillSummary,
  SubmittedSkillRef
} from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import { extractArchive, type ArchiveExtract } from '../archive/client'
import { parseQualifiedSkillRef, qualifiedSkillRef, type PluginSkillRoot } from '../plugins/manifest'
import { expandTemplateVars } from '../template-vars'

/** 技能正文单次加载字节上限（对齐 zcode core/src/tool/handlers/skill.ts:18） */
export const MAX_SKILL_BYTES = 100_000

/**
 * wire 上的 fork 标记（skills.list 与 skills.read 同一处）：`fork` 是现行字段；`unsupportedRuntime`
 * 是它在 v4 内继续下发的弃用别名——协议纪律「字段只增」（docs/约定.md §2），版本递增时移除。
 */
function forkFlags(fork: boolean): Pick<SkillSummary, 'fork' | 'unsupportedRuntime'> {
  return fork ? { fork: true, unsupportedRuntime: 'context-fork' } : {}
}

function readStateFile<T>(path: string, check: (value: unknown) => T | undefined): { state: T; error?: string } {
  if (!existsSync(path)) return { state: check({}) as T }
  let text = readFileSync(path, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { state: check({}) as T, error: `${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const state = check(parsed)
  if (state === undefined) return { state: check({}) as T, error: `${path}: 形状不符（期望技能状态对象）` }
  return { state }
}

function checkUserState(value: unknown): UserState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const disabled = (value as Record<string, unknown>).disabled
  if (disabled === undefined) return { disabled: [] }
  if (!Array.isArray(disabled) || disabled.some((item) => typeof item !== 'string')) return undefined
  return { disabled: disabled as string[] }
}

function checkProjectState(value: unknown): ProjectState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const overrides = (value as Record<string, unknown>).overrides
  if (overrides === undefined) return { overrides: {} }
  if (
    typeof overrides !== 'object' ||
    overrides === null ||
    Array.isArray(overrides) ||
    Object.values(overrides).some((item) => typeof item !== 'boolean')
  ) {
    return undefined
  }
  return { overrides: overrides as Record<string, boolean> }
}

/** 原子替换写（tmp + rename，Windows 同卷原子） */
function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeAtomicFileSync(path, text)
}

/** 按字节上限截断正文（保证 UTF-8 字符边界完整不截断半个多字节字符） */
function truncateByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  let end = maxBytes
  // 回退跳过 UTF-8 续字节（0b10xxxxxx），避免截出 U+FFFD
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true }
}

export class SkillStore {
  private readonly archive = new SkillArchive({ writableDirFor: (scope, cwd) => this.writableDirFor(scope, cwd), findSkill: (scope, cwd, name) => this.findSkill(scope, cwd, name), extract: request => this.extract(request) })

  private readonly extract: ArchiveExtract
  private readonly userDir: string
  private readonly userStateFile: string
  /** user 级生态兼容目录（<agentsRoot>/skills，如 ~/.agents/skills） */
  private readonly userEcoDir: string
  /** user 级 Claude 生态目录（<claudeRoot>/skills，如 ~/.claude/skills；未配置则不扫） */
  private readonly userClaudeDir?: string
  /** 随包内置技能目录（最低优先级、只读） */
  private readonly bundledDir?: string
  /** 额外自定义只读技能目录 */
  private readonly customDirs: readonly string[]
  /** 第 2 级插件技能根提供者（PluginStore 注入；按工作区根活算） */
  private readonly pluginRoots?: (cwds: readonly string[]) => readonly PluginSkillRoot[]

  constructor(root: string, agentsRoot: string, opts: SkillStoreOptions = {}) {
    this.extract = opts.extract ?? extractArchive
    this.userDir = join(root, 'skills')
    this.userStateFile = join(root, 'skills.json')
    this.userEcoDir = join(agentsRoot, 'skills')
    this.userClaudeDir = opts.claudeRoot !== undefined ? join(opts.claudeRoot, 'skills') : undefined
    this.bundledDir = opts.bundledDir
    this.customDirs = opts.customDirs ?? []
    this.pluginRoots = opts.pluginRoots
  }

  private projectDir(cwd: string): string {
    return join(cwd, '.cogent', 'skills')
  }

  private projectStateFile(cwd: string): string {
    return join(cwd, '.cogent', 'skills.json')
  }
  private discoverMany(cwds: readonly string[] = []) { return discoverSkills({ bundledDir: this.bundledDir, pluginRoots: this.pluginRoots, userClaudeDir: this.userClaudeDir, userEcoDir: this.userEcoDir, userDir: this.userDir, customDirs: this.customDirs }, cwds) }

  private loadStatesMany(cwds: readonly string[] = []): {
    userDisabled: Set<string>
    projectOverrides: Map<string, boolean>
    errors: string[]
  } {
    const user = readStateFile(this.userStateFile, checkUserState)
    const errors = [...(user.error !== undefined ? [user.error] : [])]
    const userDisabled = new Set(user.state.disabled)
    const projectOverrides = new Map<string, boolean>()
    for (let i = cwds.length - 1;i >= 0;i--) {
      const project = readStateFile(this.projectStateFile(cwds[i]), checkProjectState)
      if (project.error !== undefined) errors.push(project.error)
      for (const [name, enabled] of Object.entries(project.state.overrides)) {
        projectOverrides.set(name, enabled)
      }
    }
    return { userDisabled, projectOverrides, errors }
  }

  private static effective(
    skill: DiscoveredSkill,
    userDisabled: Set<string>,
    projectOverrides: Map<string, boolean>
  ): boolean {
    const override = projectOverrides.get(skill.name)
    if (override !== undefined) return override
    return !userDisabled.has(skill.name)
  }

  /**
   * skills.list 响应：摘要 + 诊断。cwd 缺省 = user + bundled 视图；
   * 带 cwd = 完整项目合并视图（含被禁用项 —— 列表即管理面）。
   */
  list(cwd?: string): SkillListResult {
    const cwds = cwd !== undefined ? [cwd] : []
    const discovered = this.discoverMany(cwds)
    const states = this.loadStatesMany(cwds)
    const validRows = discovered.skills.map((skill) => {
      const resourceCount = listSkillResources(skill.baseDir).length
      const nameEditable = validateSkillName(skill.name).length === 0
      return {
        name: skill.name,
        description: skill.description,
        scope: skill.scope,
        origin: skill.origin,
        path: skill.filePath,
        baseDir: skill.baseDir,
        manualOnly: skill.disableModelInvocation,
        userInvocable: skill.userInvocable,
        ...(skill.whenToUse !== undefined && { whenToUse: skill.whenToUse }),
        ...(skill.argumentHint !== undefined && { argumentHint: skill.argumentHint }),
        ...(skill.allowedTools !== undefined && { allowedTools: skill.allowedTools }),
        ...forkFlags(skill.fork),
        ...(resourceCount > 0 && { resourceCount }),
        ...(skill.readonly && { readonly: true }),
        ...(skill.pluginId !== undefined && { pluginId: skill.pluginId, qualifiedRef: qualifiedSkillRef(skill.pluginId, skill.name) }),
        enabled: SkillStore.effective(skill, states.userDisabled, states.projectOverrides),
        userDisabled: states.userDisabled.has(skill.name),
        ...(states.projectOverrides.has(skill.name) && { override: states.projectOverrides.get(skill.name) }),
        ...(skill.eco && { eco: true }),
        ...(!skill.readonly && !skill.eco && skill.scope !== 'bundled' && !nameEditable && { editable: false }),
        ...(skill.diagnostics !== undefined && { diagnostics: skill.diagnostics })
      }
    })
    const invalidRows = discovered.invalidSkills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      scope: skill.scope,
      origin: skill.origin,
      path: skill.filePath,
      baseDir: skill.baseDir,
      manualOnly: false,
      ...(skill.readonly && { readonly: true }),
      enabled: false,
      userDisabled: false,
      ...(skill.eco && { eco: true }),
      invalid: true,
      editable: skill.editable,
      diagnostics: skill.diagnostics
    }))
    return {
      skills: [...validRows, ...invalidRows],
      errors: [...discovered.errors, ...states.errors],
      ...(states.errors.length > 0 && { stateErrors: states.errors })
    }
  }

  /** 单根活快照（合并发现 − 禁用项；无缓存，每回合热刷新） */
  snapshot(cwd?: string): { skills: DiscoveredSkill[]; errors: string[] } {
    return this.snapshotMany(cwd !== undefined ? [cwd] : [])
  }

  /** 多根工作区活快照（主根 `cwds[0]` 优先）；all 含被同名遮蔽但仍有效的记录，供限定引用精确寻址 */
  snapshotMany(cwds: readonly string[]): { skills: DiscoveredSkill[]; all: DiscoveredSkill[]; errors: string[] } {
    const discovered = this.discoverMany(cwds)
    const states = this.loadStatesMany(cwds)
    const active = (s: DiscoveredSkill): boolean => SkillStore.effective(s, states.userDisabled, states.projectOverrides)
    return {
      skills: discovered.skills.filter(active),
      all: discovered.allSkills.filter(active),
      errors: [...discovered.errors, ...states.errors]
    }
  }

  private writableDirFor(scope: 'user' | 'project', cwd?: string): string {
    if (scope === 'user') return this.userDir
    if (cwd === undefined) invalid(['scope=project 需要 cwd（项目技能目录所在工作区）'])
    return this.projectDir(cwd)
  }

  /**
   * 新增/编辑一枚技能（skills.save 委托）：
   * 编辑既有技能时读取原 SKILL.md 的 frontmatter 并无损合并，绝不丢失 license /
   * compatibility / metadata / allowed-tools / context / agent 等标准或扩展字段。
   */
  save(
    scope: 'user' | 'project',
    cwd: string | undefined,
    name: string,
    description: string,
    body: string,
    options: SkillSaveOptions = {}
  ): void {
    const nameErrors = validateSkillName(name)
    if (nameErrors.length > 0) invalid(nameErrors)
    const descriptionError = validateDescription(description)
    if (descriptionError !== undefined) invalid([descriptionError])
    const dir = this.writableDirFor(scope, cwd)
    const targetFile = join(dir, name, 'SKILL.md')

    // 无损合并既有 frontmatter
    let existingFm: Record<string, unknown> = {}
    if (existsSync(targetFile)) {
      try {
        existingFm = { ...parseFrontmatter<Record<string, unknown>>(readFileSync(targetFile, 'utf8')).frontmatter }
      } catch {
        existingFm = {}
      }
    }

    const merged: Record<string, unknown> = {
      ...existingFm,
      name,
      description
    }

    if (options.whenToUse !== undefined) {
      const trimmed = options.whenToUse.trim()
      delete merged.whenToUse
      if (trimmed.length > 0) merged.when_to_use = trimmed
      else delete merged.when_to_use
    }
    if (options.manualOnly !== undefined) {
      if (options.manualOnly) merged['disable-model-invocation'] = true
      else delete merged['disable-model-invocation']
    }
    if (options.userInvocable !== undefined) {
      if (!options.userInvocable) merged['user-invocable'] = false
      else delete merged['user-invocable']
    }
    if (options.argumentHint !== undefined) {
      const trimmed = options.argumentHint.trim()
      delete merged.argumentHint
      if (trimmed.length > 0) merged['argument-hint'] = trimmed
      else delete merged['argument-hint']
    }

    const content = `${serializeFrontmatter(merged)}\n\n${body}\n`
    atomicWrite(targetFile, content)
  }

  /**
   * 删除技能目录（skills.delete 委托）：仅允许删除可写作用域（user/project），
   * bundled 内置技能不可删除；只清同级状态文件的对应名。
   */
  delete(scope: SkillScope, cwd: string | undefined, name: string): void {
    if (scope === 'bundled') invalid(['内置技能（bundled）不可删除，可通过启停开关禁用'])
    const dir = this.writableDirFor(scope, cwd)
    const cwds = scope === 'project' && cwd !== undefined ? [cwd] : []
    const discovered = this.discoverMany(cwds)
    const candidate =
      discovered.skills.find((s) => s.scope === scope && s.origin === 'cogent' && s.name === name) ??
      discovered.invalidSkills.find((s) => s.scope === scope && s.origin === 'cogent' && s.name === name)
    if (candidate === undefined) invalid([`技能 "${name}" 不存在（${dir}）`])
    const target = basename(candidate.filePath) === 'SKILL.md' ? candidate.baseDir : candidate.filePath
    if (!existsSync(target) || !isStrictSubpath(dir, target)) invalid([`技能 "${name}" 不存在（${dir}）`])
    rmSync(target, { recursive: true, force: true })
    if (scope === 'user') {
      const { state } = readStateFile(this.userStateFile, checkUserState)
      if (state.disabled.includes(name)) {
        atomicWrite(this.userStateFile, `${JSON.stringify({ disabled: state.disabled.filter((n) => n !== name) }, null, 2)}\n`)
      }
    } else if (cwd !== undefined) {
      const path = this.projectStateFile(cwd)
      const { state } = readStateFile(path, checkProjectState)
      if (name in state.overrides) {
        delete state.overrides[name]
        atomicWrite(path, `${JSON.stringify({ overrides: state.overrides }, null, 2)}\n`)
      }
    }
  }

  /**
   * 写启停状态（skills.setEnabled 委托）：user 档写禁用名单，project 档写 overrides。
   * 任意已发现技能（含 eco / bundled）均可按名启停；无效技能不可启用。
   */
  setEnabled(
    scope: 'user' | 'project',
    cwd: string | undefined,
    name: string,
    value: 'enabled' | 'disabled' | 'inherit'
  ): void {
    const cwds = scope === 'project' && cwd !== undefined ? [cwd] : []
    if (!this.discoverMany(cwds).skills.some((s) => s.name === name)) {
      invalid([`技能 "${name}" 不存在或不可启用`])
    }
    if (scope === 'user') {
      if (value === 'inherit') invalid(['user 档没有 inherit（无更上层可回落），用 enabled/disabled'])
      const { state } = readStateFile(this.userStateFile, checkUserState)
      const disabled = value === 'disabled' ? [...new Set([...state.disabled, name])] : state.disabled.filter((n) => n !== name)
      atomicWrite(this.userStateFile, `${JSON.stringify({ disabled }, null, 2)}\n`)
      return
    }
    if (cwd === undefined) invalid(['scope=project 需要 cwd'])
    const path = this.projectStateFile(cwd)
    const { state } = readStateFile(path, checkProjectState)
    const overrides = { ...state.overrides }
    if (value === 'inherit') delete overrides[name]
    else overrides[name] = value === 'enabled'
    atomicWrite(path, `${JSON.stringify({ overrides }, null, 2)}\n`)
  }

  /** 按作用域查找单枚可用技能（export 共用） */
  private findSkill(scope: SkillScope, cwd: string | undefined, name: string): DiscoveredSkill {
    const cwds = scope === 'project' && cwd !== undefined ? [cwd] : []
    const found = this.discoverMany(cwds).skills.find((s) => s.name === name)
    if (found === undefined) invalid([`技能 "${name}" 不存在`])
    return found
  }

  /** 按作用域查找技能（含不可用技能，供 read 修复缺描述文件 / revealDir 打开目录） */
  private findAnySkill(
    scope: SkillScope,
    cwd: string | undefined,
    name: string
  ): { kind: 'valid'; skill: DiscoveredSkill } | { kind: 'invalid'; skill: InvalidSkillRecord } {
    const cwds = scope === 'project' && cwd !== undefined ? [cwd] : []
    const discovered = this.discoverMany(cwds)
    const valid = discovered.skills.find((s) => s.scope === scope && s.name === name)
    if (valid !== undefined) return { kind: 'valid', skill: valid }
    const broken = discovered.invalidSkills.find((s) => s.scope === scope && s.name === name)
    if (broken !== undefined) return { kind: 'invalid', skill: broken }
    invalid([`技能 "${name}" 不存在`])
  }

  /** 读单枚技能正文与完整元信息（skills.read 委托：编辑/只读查看回填源） */
  read(scope: SkillScope, cwd: string | undefined, name: string): SkillReadResult {
    const match = this.findAnySkill(scope, cwd, name)
    if (match.kind === 'invalid') {
      const broken = match.skill
      let frontmatter: Record<string, unknown>
      let body: string
      try {
        ; ({ frontmatter, body } = parseFrontmatter<Record<string, unknown>>(readFileSync(broken.filePath, 'utf8')))
      } catch {
        invalid([`${broken.filePath}: YAML frontmatter 解析失败，请打开文件修复`])
      }
      const description = typeof frontmatter.description === 'string' ? frontmatter.description : ''
      const resourceFiles = listSkillResources(broken.baseDir)
      return {
        description,
        body,
        manualOnly: frontmatter['disable-model-invocation'] === true,
        userInvocable: frontmatter['user-invocable'] !== false,
        ...(resourceFiles.length > 0 && { resourceFiles }),
        ...(broken.readonly && { readonly: true })
      }
    }
    const { skill } = match
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(readFileSync(skill.filePath, 'utf8'))
    const description = frontmatter.description
    if (typeof description !== 'string' || description.length === 0) {
      invalid([`${skill.filePath}: description 缺失（手放文件请补 frontmatter）`])
    }
    const resourceFiles = listSkillResources(skill.baseDir)
    return {
      description,
      body,
      ...(skill.whenToUse !== undefined && { whenToUse: skill.whenToUse }),
      manualOnly: skill.disableModelInvocation,
      userInvocable: skill.userInvocable,
      ...(skill.argumentHint !== undefined && { argumentHint: skill.argumentHint }),
      ...(skill.license !== undefined && { license: skill.license }),
      ...(skill.compatibility !== undefined && { compatibility: skill.compatibility }),
      ...(skill.allowedTools !== undefined && { allowedTools: skill.allowedTools }),
      ...forkFlags(skill.fork),
      ...(resourceFiles.length > 0 && { resourceFiles }),
      ...(skill.readonly && { readonly: true })
    }
  }

  /** 核验并返回技能目录真实路径（skills.revealTarget 委托，供主进程安全打开文件夹） */
  revealDir(scope: SkillScope, cwd: string | undefined, name: string): string {
    const match = this.findAnySkill(scope, cwd, name)
    return realpathSync.native(match.skill.baseDir)
  }

  /**
   * 统一技能引用解析器（专用 `skill` 工具、`/skill:`、agent.submit.skills 三路共用）：
   * - 限定引用 `<pluginId>:<name>`（字符串含分隔符或对象带 ref）→ 精确命中目标插件技能；
   - 对象带 pluginId → 按 (pluginId, name) 精确寻址；
   * - 其余按短名（7 级优先级求值后的活快照）。
   */
  findSkillByRef(snapshot: { skills: DiscoveredSkill[]; all?: DiscoveredSkill[] }, ref: string | SubmittedSkillRef): DiscoveredSkill | undefined {
    // 限定引用 / pluginId 在全集里精确命中（可越过同名遮蔽）；短名只看有效集
    const exact = snapshot.all ?? snapshot.skills
    if (typeof ref === 'string') {
      const qualified = parseQualifiedSkillRef(ref)
      if (qualified !== undefined) return exact.find((s) => s.pluginId === qualified.pluginId && s.name === qualified.name)
      return snapshot.skills.find((s) => s.name === ref)
    }
    if (ref.ref !== undefined && ref.ref.length > 0) {
      const qualified = parseQualifiedSkillRef(ref.ref)
      if (qualified !== undefined) return exact.find((s) => s.pluginId === qualified.pluginId && s.name === qualified.name)
      return snapshot.skills.find((s) => s.name === ref.ref)
    }
    if (ref.pluginId !== undefined && ref.pluginId.length > 0) {
      return exact.find((s) => s.pluginId === ref.pluginId && s.name === ref.name)
    }
    return snapshot.skills.find((s) => s.name === ref.name)
  }

  /** 显式技能的稳定身份：`<pluginId>:<name>`（非插件为 `:<name>`），供 skill 工具桥判定模型调用是否命中用户显式携带 */
  static skillIdentity(skill: Pick<DiscoveredSkill, 'name' | 'pluginId'>): string {
    return `${skill.pluginId ?? ''}:${skill.name}`
  }

  /** 把用户显式携带的技能引用解析为身份集合（submit 期一次性求值；不存在的引用已由 assertSkillsAvailable 拒绝） */
  resolveSkillIdentities(refs: readonly (string | SubmittedSkillRef)[], cwdOrRoots?: string | readonly string[]): Set<string> {
    const cwds: readonly string[] = cwdOrRoots === undefined ? [] : typeof cwdOrRoots === 'string' ? [cwdOrRoots] : cwdOrRoots
    const snapshot = this.snapshotMany(cwds)
    const identities = new Set<string>()
    for (const ref of refs) {
      const skill = this.findSkillByRef(snapshot, ref)
      if (skill !== undefined) identities.add(SkillStore.skillIdentity(skill))
    }
    return identities
  }

  /** 引用的展示/提示词用名：限定引用原样（模型据此调 `skill` 工具），短名即 name */
  static refLabel(ref: string | SubmittedSkillRef): string {
    return typeof ref === 'string' ? ref : ref.ref ?? ref.name
  }

  /**
   * 统一技能执行加载管线（专用 `skill` 工具、结构化 `$`/`/` 实体、`/skill:` 命令三路共用）：
   * 1. 无缓存活快照查名；
   * 2. 模型调用路径严格拦截 `disable-model-invocation`；
   * 3. 100KB 字节截断 + 通用变量替换（正文强制 `allowSensitive: false`）；
   * 4. 封装 `<skill_content>` 规范外壳 + `Base directory` + 附属资源列表。
   */
  loadForExecution(ref: string | SubmittedSkillRef, ctx: SkillExecutionContext): LoadedSkillResult {
    const cwds: readonly string[] =
      ctx.cwdOrRoots === undefined
        ? []
        : typeof ctx.cwdOrRoots === 'string'
          ? [ctx.cwdOrRoots]
          : ctx.cwdOrRoots
    const snapshot = this.snapshotMany(cwds)
    const skill = this.findSkillByRef(snapshot, ref)
    const refLabel = SkillStore.refLabel(ref)
    if (skill === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `技能 "${refLabel}" 不存在或已禁用`)
    }
    if (ctx.requireModelInvocable && skill.disableModelInvocation) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `技能 "${refLabel}" 已设为仅手动调用，不允许模型自动加载`)
    }

    let rawContent: string
    try {
      rawContent = readFileSync(skill.filePath, 'utf8')
    } catch (error) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        `读取技能 "${refLabel}" 失败：${error instanceof Error ? error.message : String(error)}`
      )
    }

    const stripped = stripFrontmatter(rawContent).trim()
    const { text: bounded, truncated } = truncateByBytes(stripped, MAX_SKILL_BYTES)
    const expanded = expandTemplateVars(
      bounded,
      {
        skillDir: skill.baseDir,
        projectDir: ctx.projectDir ?? cwds[0],
        sessionId: ctx.sessionId,
        arguments: ctx.args,
        extra: ctx.extra
      },
      { allowSensitive: false }
    )

    const resourceScan = scanSkillResources(skill.baseDir)
    const resourceFiles = resourceScan.files
    const lines: string[] = [
      `<skill_content name="${skill.name}">`,
      `# Skill: ${skill.name}`,
      '',
      expanded,
      '',
      `Base directory for this skill: ${skill.baseDir}`,
      'Relative paths in this skill are relative to this base directory.'
    ]
    if (resourceFiles.length > 0) {
      lines.push('Bundled files:')
      for (const file of resourceFiles) lines.push(`- ${file}`)
      if (resourceScan.truncated) {
        const summary = Object.entries(resourceScan.omittedBySubdir)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([dirName, count]) => `${dirName} (${count})`)
          .join(', ')
        lines.push(
          `[Bundled files truncated: showing ${resourceFiles.length} of ${resourceScan.totalCount} files. Omitted by directory: ${summary}. Inspect remaining files relative to the base directory as needed.]`
        )
      }
    }
    if (truncated) {
      lines.push('[Skill content truncated]')
    }
    lines.push('</skill_content>')

    return {
      name: skill.name,
      baseDir: skill.baseDir,
      filePath: skill.filePath,
      scope: skill.scope,
      origin: skill.origin,
      ...(skill.pluginId !== undefined && { pluginId: skill.pluginId }),
      content: lines.join('\n'),
      sourceSha256: createHash('sha256').update(rawContent).digest('hex'),
      truncated,
      resourceFiles,
      ...(resourceScan.truncated && { resourceFilesTruncated: true }),
      description: skill.description,
      fork: skill.fork,
      ...(skill.forkAgent !== undefined && { forkAgent: skill.forkAgent })
    }
  }

  /** 校验用户显式指定的技能均存在且已启用（submit 前置快速失败，不提前读全文）；短名与限定引用均接受 */
  assertSkillsAvailable(refs: readonly (string | SubmittedSkillRef)[], cwdOrRoots?: string | readonly string[]): void {
    if (refs.length === 0) return
    const cwds: readonly string[] =
      cwdOrRoots === undefined
        ? []
        : typeof cwdOrRoots === 'string'
          ? [cwdOrRoots]
          : cwdOrRoots
    const snapshot = this.snapshotMany(cwds)
    for (const ref of refs) {
      if (this.findSkillByRef(snapshot, ref) === undefined) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, `技能 "${SkillStore.refLabel(ref)}" 不存在或已禁用`)
      }
    }
  }

  /** 解析 `/skill:<name|ref> args` 纯文本命令（仅在技能存在且已启用时命中） */
  parseSkillCommand(
    text: string,
    cwdOrRoots?: string | readonly string[]
  ): { name: string; ref: string; args: string } | undefined {
    if (!text.startsWith('/skill:')) return undefined
    const rest = text.slice(7)
    const spaceIndex = rest.indexOf(' ')
    const name = spaceIndex === -1 ? rest : rest.slice(0, spaceIndex)
    const args = spaceIndex === -1 ? '' : rest.slice(spaceIndex + 1).trim()
    const cwds: readonly string[] =
      cwdOrRoots === undefined
        ? []
        : typeof cwdOrRoots === 'string'
          ? [cwdOrRoots]
          : cwdOrRoots
    const skill = this.findSkillByRef(this.snapshotMany(cwds), name)
    if (skill === undefined) return undefined
    return { name: skill.name, ref: name, args }
  }

  /**
   * 按名活展开多个技能实体（结构化 agent.submit.skills 专用）：
   * 复用 `loadForExecution`（requireModelInvocable: false），返回完整结果供会话记录观测。
   */
  expandSkillsDetailed(
    refs: readonly (string | SubmittedSkillRef)[],
    cwdOrRoots?: string | readonly string[],
    runtimeCtx?: { projectDir?: string; sessionId?: string }
  ): LoadedSkillResult[] {
    if (refs.length === 0) return []
    return refs.map((ref) =>
      this.loadForExecution(ref, {
        cwdOrRoots,
        projectDir: runtimeCtx?.projectDir,
        sessionId: runtimeCtx?.sessionId,
        requireModelInvocable: false
      })
    )
  }

  /** 向后兼容包装：直接返回展开后的 `<skill_content>` 块字符串数组 */
  expandSkillsByName(
    refs: readonly (string | SubmittedSkillRef)[],
    cwdOrRoots?: string | readonly string[],
    runtimeCtx?: { projectDir?: string; sessionId?: string }
  ): string[] {
    return this.expandSkillsDetailed(refs, cwdOrRoots, runtimeCtx).map((r) => r.content)
  }

  /**
   * `/skill:<name|ref> args` 活展开（Cogent submit 路径委托）：
   * 命中禁用/不存在技能原样透传；成功则统一走 `loadForExecution`（含 `$ARGUMENTS` 替换）。
   */
  expandSkillCommand(
    text: string,
    cwdOrRoots?: string | readonly string[],
    runtimeCtx?: { projectDir?: string; sessionId?: string }
  ): string {
    return this.expandSkillCommandDetailed(text, cwdOrRoots, runtimeCtx).prompt
  }

  expandSkillCommandDetailed(
    text: string,
    cwdOrRoots?: string | readonly string[],
    runtimeCtx?: { projectDir?: string; sessionId?: string }
  ): { prompt: string; loaded?: LoadedSkillResult } {
    if (!text.startsWith('/skill:')) return { prompt: text }
    const rest = text.slice(7)
    const spaceIndex = rest.indexOf(' ')
    const name = spaceIndex === -1 ? rest : rest.slice(0, spaceIndex)
    const args = spaceIndex === -1 ? '' : rest.slice(spaceIndex + 1).trim()
    const cwds: readonly string[] =
      cwdOrRoots === undefined
        ? []
        : typeof cwdOrRoots === 'string'
          ? [cwdOrRoots]
          : cwdOrRoots
    const skill = this.findSkillByRef(this.snapshotMany(cwds), name)
    if (skill === undefined) return { prompt: text }
    try {
      const loaded = this.loadForExecution(name, {
        cwdOrRoots,
        projectDir: runtimeCtx?.projectDir,
        sessionId: runtimeCtx?.sessionId,
        args: args.length > 0 ? args : undefined,
        requireModelInvocable: false
      })
      return { prompt: loaded.content, loaded }
    } catch (error) {
      process.stderr.write(`[skills] 展开 /skill:${name} 失败：${error instanceof Error ? error.message : String(error)}\n`)
      return { prompt: text }
    }
  }
  async importFromPath(scope: 'user' | 'project', cwd: string | undefined, sourcePath: string, overwrite = false, signal?: AbortSignal): Promise<SkillImportResult> { return this.archive.importFromPath(scope, cwd, sourcePath, overwrite, signal) }

  exportToZip(scope: SkillScope, cwd: string | undefined, name: string, destinationPath: string): void { this.archive.exportToZip(scope, cwd, name, destinationPath) }
}
