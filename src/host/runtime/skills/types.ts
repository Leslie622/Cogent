/** 技能目录、编辑和执行的领域类型；状态文件与运行时服务共用。 */
import {
  type Skill
} from '@earendil-works/pi-coding-agent'
import type {
  SkillDiagnosticItem,
  SkillOrigin,
  SkillScope
} from '../../../protocol'
import { type ArchiveExtract } from '../archive/client'
import { type PluginSkillRoot } from '../plugins/manifest'


/** user 级禁用名单（盘上形状） */
export interface UserState {
  disabled: string[]
}


/** project 级覆盖（盘上形状）：name → true=强制启用 / false=强制禁用 */
export interface ProjectState {
  overrides: Record<string, boolean>
}


export interface SkillStoreOptions {
  /** Host 共用后台归档服务；源码测试注入适配器，不依赖 out 产物。 */
  extract?: ArchiveExtract
  /** 用户级 ~/.claude 根（传根而非 skills 子目录，与 agentsRoot 对称；缺省则不扫用户级 .claude） */
  claudeRoot?: string
  /** 随应用打包的内置技能目录（如 resources/skills；缺省则无内置层） */
  bundledDir?: string
  /** 用户配置的额外只读技能目录列表 */
  customDirs?: readonly string[]
  /** 第 2 级：已启用插件的技能目录（PluginStore 按工作区根每回合活算；缺省则无插件层） */
  pluginRoots?: (cwds: readonly string[]) => readonly PluginSkillRoot[]
}


export interface SkillSaveOptions {
  whenToUse?: string
  manualOnly?: boolean
  userInvocable?: boolean
  argumentHint?: string
}


export interface SkillExecutionContext {
  cwdOrRoots?: string | readonly string[]
  projectDir?: string
  sessionId?: string
  args?: string
  /** 模型自主调用（skill 工具）为 true，拒绝 disable-model-invocation 技能；用户显式调用为 false */
  requireModelInvocable: boolean
  extra?: Readonly<Record<string, string>>
}


export interface LoadedSkillResult {
  name: string
  baseDir: string
  filePath: string
  scope: SkillScope
  origin: SkillOrigin
  /** 插件技能：来源插件安装身份 */
  pluginId?: string
  /** 渲染完成的 `<skill_content>` 完整文本（已完成变量替换） */
  content: string
  /** 本次实读源文件的摘要；消费方据此防止定义更新后沿用旧激活。 */
  sourceSha256?: string
  truncated: boolean
  resourceFiles: string[]
  /** 附属文件清单是否因超出 MAX_RESOURCE_FILES 发生截断 */
  resourceFilesTruncated?: boolean
  /** frontmatter description：fork 成子会话时作该子会话记录的任务概要 */
  description: string
  /** `context: fork`：skill 工具据此后转给会话上下文注入的 fork 执行入口 */
  fork: boolean
  forkAgent?: string
}


/** 技能发现内部记录（携带完整解析后的标准/扩展元数据） */
export interface DiscoveredSkill extends Skill {
  scope: SkillScope
  origin: SkillOrigin
  readonly: boolean
  eco: boolean
  userInvocable: boolean
  /** 插件技能：来源插件安装身份（限定引用 = `${pluginId}:${name}`） */
  pluginId?: string
  whenToUse?: string
  argumentHint?: string
  license?: string
  compatibility?: string
  allowedTools?: string[]
  /** `context: fork`：加载时在独立的前台子会话里执行 */
  fork: boolean
  /** `agent`：fork 沿用的子智能体类型 */
  forkAgent?: string
  diagnostics?: SkillDiagnosticItem[]
}


/** 扫描中因缺少必填 description 或 YAML 损坏而未能加载的技能记录 */
export interface InvalidSkillRecord {
  name: string
  description: string
  filePath: string
  baseDir: string
  scope: SkillScope
  origin: SkillOrigin
  readonly: boolean
  eco: boolean
  editable: boolean
  diagnostics: SkillDiagnosticItem[]
}


export interface SkillResourceScan {
  files: string[]
  totalCount: number
  truncated: boolean
  /** 超出 limit 后被省略的文件按顶层目录名分组计数（根目录文件归为 `.`） */
  omittedBySubdir: Record<string, number>
}
