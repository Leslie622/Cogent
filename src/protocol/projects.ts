/** projects领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { PermissionMode } from './core'

/**
 * 项目摘要（= 目录绑定）：会话经 projectId 归属项目并继承其全部目录。
 * cwds 多根（2026-11-09 二次决策收编）：跨仓库任务（前端+后端两仓库一个项目）
 * 是主流 Agent（VS Code workspace / Claude Code --add-dir）的既定能力；
 * 首个目录 = 主根（标题/信息区展示取它）。
 */
export interface ProjectSummary {
  id: string
  name: string
  /** 工作区根目录列表（≥1；绝对路径，创建时经宿主目录选择框取得） */
  cwds: string[]
  createdAt: number
  /** 置顶时间（毫秒）；缺省 = 未置顶（置顶分区按此倒序，移动语义：置顶后不在项目分区重复） */
  pinnedAt?: number
  /**
   * 项目级默认权限模式（审批面板「允许，并切换为」落位，zcode 同款语义：
   * 同一项目的新会话沿用）。缺省 = 未设置（新会话回落全局设置/ask）。
   */
  defaultPermissionMode?: PermissionMode
}

export interface ProjectCreateParams {
  name: string
  /** 工作区根目录（≥1 个；首个为主根） */
  cwds: string[]
}

export interface ProjectCreateResult {
  summary: ProjectSummary
}

export interface ProjectRenameParams {
  projectId: string
  name: string
}

export interface ProjectRenameResult {
  summary: ProjectSummary
}

/** 项目编辑（改名 + 目录增删一次提交；编辑弹窗走此方法，rename 保留给纯改名场景）。
    cwds 语义同 create：全量替换（≥1，首个 = 主根）—— UI 编辑表单本就是整表提交 */
export interface ProjectUpdateParams {
  projectId: string
  name: string
  cwds: string[]
}

export interface ProjectUpdateResult {
  summary: ProjectSummary
}

export interface ProjectDeleteParams {
  projectId: string
}

export interface ProjectDeleteResult {
  deleted: boolean
}

/** 项目置顶/取消（同会话置顶口径；移动语义由 UI 分区过滤实现） */
export interface ProjectSetPinnedParams {
  projectId: string
  pinned: boolean
}

export interface ProjectSetPinnedResult {
  summary: ProjectSummary
}
