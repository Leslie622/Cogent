/**
 * Cogent 提示词工程统一出口与三层治理清单（docs/技术笔记/能力与通道/提示词工程.md）。
 *
 * 三层结构：
 * 1. 系统提示词（system.ts + sections.ts）：静态核心契约 + 工作区/AGENTS.md + 回合动态段；
 * 2. 工具提示词（tools.ts）：宿主工具定义与简洁回执（交互座 7 件（含 request_secret）+ 子会话座 5 件委派工具 + 对话内 HTML 可视化 2 件）；
 * 3. 消息流注入（reminders.ts）：<system-reminder> 封装、嵌套标签转义与元数据块。
 */
export {
  AGENTS_MD_MAX_CHARS,
  buildCoreSystemPrompt,
  buildSystemPrompt,
  buildWorkspaceEnvironmentSection,
  buildWorkspaceInstructionsSection,
  discoverWorkspaceInstructionFiles,
  readGitBranch,
  WORKSPACE_INSTRUCTION_FILES,
  type WorkspaceInstructionFile
} from './system'

export {
  buildDynamicSections,
  DYNAMIC_SECTION_ORDER,
  effectivePermissionStateKey,
  formatMidRunPermissionUpdate,
  outputsSectionText,
  permissionSectionText,
  planModeSectionText,
  renderPromptWithSections,
  webSearchSectionText,
  type DynamicSectionsInput,
  type EffectivePermissionState
} from './sections'

export {
  AUTO_CONTINUE_MESSAGE,
  AUTO_CONTINUE_PREFIX,
  SHELL_NOTICE_PREFIX,
  SUBAGENT_NOTICE_PREFIX,
  escapeSystemReminderTags,
  formatAttachmentsBlock,
  formatDirectoryReferencesBlock,
  outputReminderText,
  SYSTEM_REMINDER_SOURCES,
  wrapSystemReminder,
  type SystemReminderSource
} from './reminders'

export {
  ASK_USER_DESCRIPTION,
  ENTER_PLAN_DESCRIPTION,
  formatHtmlPreviewReport,
  formatHtmlRenderReceipt,
  formatReportOutputsReceipt,
  HTML_PREVIEW_DESCRIPTION,
  HTML_RENDER_DESCRIPTION,
  INTERRUPT_AGENT_TOOL_DESCRIPTION,
  LIST_AGENTS_TOOL_DESCRIPTION,
  READ_ATTACHMENT_DESCRIPTION,
  REQUEST_SECRET_DESCRIPTION,
  REPORT_OUTPUTS_DESCRIPTION,
  SEND_MESSAGE_TOOL_DESCRIPTION,
  SUBMIT_PLAN_DESCRIPTION,
  SUBAGENT_TOOL_DESCRIPTION,
  TODO_WRITE_DESCRIPTION,
  WAIT_AGENT_TOOL_DESCRIPTION,
  type HtmlPreviewReport
} from './tools'

export {
  agentsSectionText,
  backgroundLaunchReceipt,
  buildChildSections,
  buildChildSystemPrompt,
  buildNamedAgentPrompt,
  childPlanSectionText,
  elapsedText,
  formatAgentList,
  formatAgentMessage,
  frameReport,
  lostNoticeText,
  messageReceipt,
  parseNamedAgentCommand,
  settlementHeadline,
  stallReminderText,
  SUBAGENT_HANDBACK_FRAME,
  SUBAGENT_NOTICE_BANNER,
  SUBAGENT_PARTIAL_NOTE,
  SUBAGENT_USER_STOPPED_GUIDANCE,
  subagentHostMessage,
  type AgentListRow,
  type ChildSectionsInput,
  type ChildSystemPromptInput
} from './subagent'

/** 全项目提示词资产清单（用于可观测对照与架构保真校验）。 */
export const PROMPT_INVENTORY = {
  system: [
    'preamble',
    'cwd',
    'cogent_outputs',
    'cogent_runtime',
    'cogent_session_assets',
    'cogent_agents',
    'cogent_web_search',
    'skills',
    'cogent_permission',
    'cogent_plan_active',
    'cogent_plan',
    'cogent_todos'
  ],
  hostTools: [
    'report_outputs', 'read_attachment', 'todo_write', 'ask_user', 'enter_plan', 'submit_plan', 'request_secret',
    // 子会话座的五个委派工具（描述同在本层 tools.ts：工具表要取它，不能反向依赖 prompts/subagent.ts）
    'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
    // 对话内 HTML 可视化的两个宿主工具：仅桌面壳注册，随包图表库清单在装配时并入说明
    'html_preview', 'html_render'
  ],
  reminders: [
    'output_reminder', 'attachments_meta', 'directory_references', 'auto_continue',
    // 子会话座进入父会话的宿主消息：结算与失联说明、子智能体来信、停滞提醒；后台 Shell 终态通知；
    // 工作区静态摘要、循环软提醒与回合内权限/计划覆盖提醒
    'subagent_notice', 'subagent_message', 'subagent_stall', 'shell_event',
    'workspace_summary', 'loop_reminder', 'state_update'
  ],
  /**
   * subagent-system = 子会话系统提示词（prompts/subagent.ts）：核心提示 + 类型正文 + 子智能体须知，不进主会话；
   * named-agent = 输入区 /agent:<类型> 展开的回合指令
   */
  auxiliary: ['session-title', 'compaction-summary-prefix', 'compaction-instructions', 'model-connectivity-probe', 'subagent-system', 'named-agent']
} as const
