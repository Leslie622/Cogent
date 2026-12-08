/** skills领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */


// ———— 技能座（docs/模块/技能座.md）————
//
// 技能 = 目录里的 SKILL.md 指令包（Agent Skills 开放标准），Host 管多源
// 发现/启停/无损编辑/导入导出；进入会话走「清单进系统提示段、正文经专用
// `skill` 工具或用户显式实体加载」的渐进加载，段由 before_agent_start 钩子
// 每回合活算（热刷新）。

/** 技能定义所在作用域（user = 用户级、project = 项目级、bundled = 内置只读层） */
export type SkillScope = 'user' | 'project' | 'bundled'

/** 技能发现来源：自有目录 / 生态兼容目录（.agents / .claude）/ 自定义额外目录 / 随包内置 / 插件（第 2 级） */
export type SkillOrigin = 'cogent' | 'agents' | 'claude' | 'custom' | 'bundled' | 'plugin'

/** 技能单条诊断级别（warning = 仍可用但有规范或覆盖提示；error = 加载失败不可启用） */
export type SkillDiagnosticSeverity = 'warning' | 'error'

/** 技能行内诊断条目（本地化文案，由 SkillSummary 随列表带回 UI） */
export interface SkillDiagnosticItem {
  severity: SkillDiagnosticSeverity
  message: string
}

/** skills.list 的技能摘要（设置页卡片行与输入框候选数据源） */
export interface SkillSummary {
  name: string
  description: string
  scope: SkillScope
  /** 技能来源目录类别（兼容旧客户端：可选字段） */
  origin?: SkillOrigin
  /** SKILL.md 绝对路径（UI 展示与目录打开定位用） */
  path: string
  /** 技能目录（scripts/references/assets 等相对资源的锚点） */
  baseDir: string
  /** frontmatter disable-model-invocation：不进模型清单，仅用户显式可调 */
  manualOnly: boolean
  /** frontmatter user-invocable（默认 true）：false 时不进输入框 $/\/ 面板，仅模型自主可调 */
  userInvocable?: boolean
  /** frontmatter when_to_use：补充路由触发场景 */
  whenToUse?: string
  /** frontmatter argument-hint：显式调用时的参数占位提示 */
  argumentHint?: string
  /** frontmatter allowed-tools（静态无损保留与展示，不接运行时审批引擎） */
  allowedTools?: string[]
  /** frontmatter `context: fork`：加载时在独立的前台子会话里执行，报告作工具结果返回（缺省 = 在当前会话加载） */
  fork?: boolean
  /**
   * 已弃用，`fork` 的旧名：运行时还不支持 fork 时借它提示「主会话兼容」。v4 内按「字段只增」
   * （docs/约定.md §2）与 `fork` 一并下发，协议版本递增时移除；新消费者只读 `fork`
   */
  unsupportedRuntime?: 'context-fork'
  /** 同级附属文件数量（scripts/references/assets 等，不含 SKILL.md 本身） */
  resourceCount?: number
  /** 是否只读来源（eco / custom / bundled / plugin 不可在 UI 编辑或删除） */
  readonly?: boolean
  /** 插件技能：来源插件安装身份（bundled:<name> | local:<name> | dev:<rootHash8>:<name>） */
  pluginId?: string
  /** 插件技能：限定引用 `<pluginId>:<name>`，供 agent.submit.skills / skill 工具精确寻址 */
  qualifiedRef?: string
  /** 两级启停求值后的生效值（清单注入与工具加载按此过滤；invalid=true 时恒为 false） */
  enabled: boolean
  /** user 级禁用名单命中（项目覆盖重新启用时 enabled=true 但此项仍为 true） */
  userDisabled: boolean
  /** 项目级状态文件对本名的显式覆盖（缺省 = 无覆盖，回落 user 名单） */
  override?: boolean
  /** 来自生态兼容目录（.agents / .claude）：只读发现 + 按名启停，编辑/删除归原工具 */
  eco?: boolean
  /** 是否因缺少 description 或 YAML 损坏而无法加载（不可启用、不进模型清单与输入框） */
  invalid?: boolean
  /** 不可用技能是否可在表单中编辑补齐（例如 YAML 可解析仅缺 description 时为 true，YAML 损坏时为 false） */
  editable?: boolean
  /** 归属该技能的行内警告/错误提示（已本地化） */
  diagnostics?: SkillDiagnosticItem[]
}

export interface SkillListResult {
  skills: SkillSummary[]
  /**
   * 发现/状态文件诊断（坏 frontmatter、名字非法、同名冲突、损坏 JSON）：
   * 不炸列表逐条带回（约定.md §1.1 持久化读取）
   */
  errors: string[]
  /** 技能状态文件（skills.json）自身的读取/格式错误（非单枚技能诊断） */
  stateErrors?: string[]
}

/** 新增/编辑一枚技能（skills.save）：编辑既有技能时无损保留其余 frontmatter 字段 */
export interface SkillSaveParams {
  scope: 'user' | 'project'
  /** scope=project 时必填（项目技能目录所在的工作区主根） */
  cwd?: string
  /** 名字规则镜像 pi validateName：1-64、^[a-z0-9-]+$、无首尾/连续连字符 */
  name: string
  /** 1-1024 chars（pi validateDescription 同款） */
  description: string
  /** 正文 Markdown，不含 frontmatter */
  body: string
  /** 可选：触发场景（when_to_use）；空串表示清除 */
  whenToUse?: string
  /** 可选：仅手动调用（disable-model-invocation） */
  manualOnly?: boolean
  /** 可选：允许输入框面板调用（user-invocable，缺省/true = 允许） */
  userInvocable?: boolean
  /** 可选：参数提示（argument-hint）；空串表示清除 */
  argumentHint?: string
}

export interface SkillDeleteParams {
  scope: SkillScope
  /** scope=project 时必填 */
  cwd?: string
  name: string
}

/** 写启停状态（skills.setEnabled）：user 档写禁用名单，project 档写 overrides */
export interface SkillSetEnabledParams {
  scope: 'user' | 'project'
  /** scope=project 时必填 */
  cwd?: string
  name: string
  /**
   * enabled/disabled = 显式两态；project 档多一档 inherit = 清除该名覆盖
   * （回落 user 名单求值）。user 档无更上层可回落，inherit 非法。
   */
  value: 'enabled' | 'disabled' | 'inherit'
}

export interface SkillWriteResult {
  ok: true
}

/** 导入本地目录或 .zip 技能包 */
export interface SkillImportParams {
  scope: 'user' | 'project'
  cwd?: string
  sourcePath: string
  overwrite?: boolean
}

export interface SkillImportResult {
  imported: string[]
  skipped: string[]
}

/** 导出单枚技能为标准 .zip 压缩包 */
export interface SkillExportParams {
  scope: SkillScope
  cwd?: string
  name: string
  destinationPath: string
}

export interface SkillRevealResult {
  dir: string
}

/** 读单枚技能正文（skills.read）：编辑/查看弹窗回填源（list 不带 body —— 正文可能很大） */
export interface SkillReadResult {
  description: string
  /** 去 frontmatter 的正文 Markdown */
  body: string
  whenToUse?: string
  manualOnly?: boolean
  userInvocable?: boolean
  argumentHint?: string
  license?: string
  compatibility?: string
  allowedTools?: string[]
  fork?: boolean
  /** 已弃用的 `fork` 旧名，v4 内继续下发（同 SkillSummary） */
  unsupportedRuntime?: 'context-fork'
  /** 同级附属文件相对路径列表（不含 SKILL.md） */
  resourceFiles?: string[]
  readonly?: boolean
}
