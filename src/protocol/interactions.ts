/** interactions领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { SessionSummary } from './session'

export interface ApprovalRespondParams {
  requestId: string
  approved: boolean
  /**
   * 拒绝附言（「告诉模型接下来怎么做」）：进 block reason →
   * 工具错误结果给模型，自我纠正依据。仅在 approved=false 时有意义。
   */
  message?: string
  /**
   * 'workspace' = 允许本次 + 落工作区级「始终允许」规则（隐含 approved=true，
   * 与 approved=false 同发是矛盾载荷，入口校验拒绝）。规则存引擎侧全局
   * approvals.json，只记 roots 不记命令/内容（无泄漏面，对照 Claude Code
   * settings.local.json 事故，调研见 技术笔记/工具系统与审批.md）。
   */
  always?: 'workspace'
  mcpAlways?: 'tool' | 'server-readonly'
  /**
   * 「允许，并切换为 X」（zcode 同款）：允许本次 + 会话
   * 切到该模式 + **记为项目默认**（同一项目的新会话沿用）。只收两档放宽模式
   * （auto/autonomous）—— 切回收紧档走权限菜单（显式动作，不藏在审批里）。
   * 隐含 approved=true，与 approved=false 同发是矛盾载荷，入口校验拒绝。
   */
  switchMode?: 'auto' | 'autonomous'
}

export interface ApprovalRespondResult {
  ok: true
  /**
   * switchMode 场景带回切换后的会话摘要（宿主同步列表里的模式标记；
   * 非切换场景缺省）。
   */
  summary?: SessionSummary
}

/** ask_user 的选项（交互座 4c-2；question.asked 事件载荷） */
export interface AskOptionParam {
  label: string
  description?: string
}

/** ask_user 的单个问题 */
export interface AskQuestionParam {
  question: string
  header?: string
  options: AskOptionParam[]
  multiSelect?: boolean
}

/** question.respond 参数：按问题序作答；字符串（单选/自由输入）、多选数组、空串 = 跳过 */
export interface QuestionRespondParams {
  requestId: string
  answers: Array<string | string[]>
}

/** plan.respond 参数（交互座 4c-3）：批准 = 关计划开关（档位不动）；拒绝可附反馈（开关保持开） */
export interface PlanRespondParams {
  requestId: string
  approved: boolean
  /** 拒绝反馈（进工具结果给模型，修订后重提）；批准时忽略 */
  message?: string
}
