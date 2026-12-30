/** Cogent-harness-benchmark 版本化数据契约（M0 核心）。 */

export const EVAL_SCHEMA_VERSION = 1 as const

export type TaskSource = 'public' | 'private'
export type TaskPurpose = 'capability' | 'regression'
export type TaskVisibility = 'dev' | 'holdout'
export type PricingStatus = 'reported' | 'estimated' | 'unknown'
export type BillingSource = 'main' | 'subagent' | 'aux_title' | 'compaction' | 'tool' | 'retry' | 'grader' | 'sandbox'
export type TrialRunStatus =
  | 'completed'
  | 'timeout'
  | 'aborted'
  | 'driver_error'
  | 'env_invalid'
  | 'ask_skip_limit'
export type TrialValidity = 'valid' | 'env_invalid' | 'grader_invalid' | 'pending' | 'missing'

export interface TokenPriceTable {
  version: string
  currency: string
  /** 美元 / 1M tokens（或声明的货币单位 / 1M tokens）。 */
  inputPerMillion: number
  cacheReadPerMillion: number
  cacheWritePerMillion: number
  outputPerMillion: number
}

export interface ModelEndpointSpec {
  providerId: string
  modelId: string
  baseUrl: string
  api?: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
  thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'max'
  /** 是否声明模型支持推理（未显式传时，只要配置了 thinkingLevel 即默认 true，避免 Host 丢弃档位参数）。 */
  reasoning?: boolean
  /** 协议思考档位映射（默认 off→none、low→low、high→high、max→max）。 */
  thinkingLevelMap?: Partial<Record<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max', string | null>>
  /** 端点兼容覆盖（openai-completions 声明推理时默认 { supportsReasoningEffort: true }）。 */
  compat?: Record<string, unknown>
  contextWindow?: number
  maxTokens?: number
  /** 仅通过一次性 stdin 握手传入内存，不落盘、不进环境变量或命令行。 */
  apiKey?: string
  priceTable?: TokenPriceTable
}

export interface TrialPolicy {
  permissionMode: 'ask' | 'auto' | 'autonomous'
  /** 写/执行是否已预授权：控制 plan.respond 与 approval.respond 放行边界。 */
  allowWrite: boolean
  /** 无人值守连续跳过 ask_user 的上限（默认 3）。 */
  askSkipLimit: number
  /** 可选预设提问答复（按顺序消费）。 */
  questionAnswers?: string[][]
  /** 是否开启自动标题（受控组默认 false，默认体验组为 true）。 */
  autoTitle: boolean
  /** 任务墙钟上限（ms）。 */
  maxWallMs: number
  /** 关停收尾与标题/子会话等待上限（ms）。 */
  cleanupMs: number
  /** 离线工具预检（PI_OFFLINE=1 且验证 find/grep 可用）。 */
  offline?: boolean
  /** 显式控制 Host 的 COGENT_BACKGROUND_SHELL（默认不设置，绝不继承宿主环境变量）。 */
  backgroundShell?: boolean
  /** 跨回合后台 Shell 静默等待窗（ms）：>0 时首个 run.completed 后若仍有活跃作业或刚落终态，继续等待作业结束与自动唤醒回合收尾。 */
  waitForShellIdleMs?: number
}

export interface TrialSpec {
  schemaVersion: typeof EVAL_SCHEMA_VERSION
  batchId: string
  trialId: string
  taskId: string
  familyId: string
  source: TaskSource
  purpose: TaskPurpose
  visibility: TaskVisibility
  attemptIndex: number
  workspaceDir: string
  prompt: string
  model: ModelEndpointSpec
  policy: TrialPolicy
  /** 随包资源路径（按需显式传入，绝不伪设 COGENT_DESKTOP_USER_DATA）。 */
  bundledResources?: {
    skillsDir?: string
    pluginsDir?: string
    htmlRenderDir?: string
    runtimeResourcesDir?: string
  }
  /** 合成敏感标记：用于验证不泄露到模型输入、转录、日志或环境变量。 */
  canaryMarkers?: string[]
  /** 可选关联重跑的旧试验 ID。 */
  retryOf?: string
  /** 可选运行前查找/搜索预检。 */
  preflightTools?: boolean
  /** 可选指定 Host 构建入口（默认 `<repo>/out/main/host.js`）。 */
  hostEntryPath?: string
  /** 可选指定 Node 可执行文件（默认优先随包 Node 或当前 process.execPath）。 */
  nodeBinPath?: string
  /** 证据输出目录（不填则自动创建临时目录并保留在返回索引里）。 */
  artifactDir?: string
}

export interface BillingEvent {
  eventId: string
  trialId: string
  source: BillingSource
  /** 评分器或复评版本号（仅 source='grader' 时填写）。 */
  graderVersion?: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  /** 推理思考 Token（仅在原始 usage 显式上报时记录，缺失时留 undefined，不按 0 计）。 */
  reasoningTokens?: number
  /** 端点实报金额（仅当 totalFromProvider === true 时有效，含真实零价）。 */
  providerReportedCost?: number
  /** 依据已锁定价表估算的金额。 */
  estimatedCost?: number
  /** 原始记录是否为无法证明来源的占位 0。 */
  isZeroPlaceholder?: boolean
  pricingStatus: PricingStatus
  currency?: string
  priceTableVersion?: string
  note?: string
}

export interface InteractionRecord {
  kind: 'question' | 'secret' | 'plan' | 'approval' | 'mcp_elicitation'
  sessionId: string
  requestId: string
  decision: string
  skipped?: boolean
  planText?: string
  atMs: number
}

export interface TitleTraceSummary {
  enabled: boolean
  readbackEnabled?: boolean
  status: 'disabled' | 'completed' | 'failed' | 'cancelled' | 'unconfirmed' | 'not_triggered'
  waitedMs: number
}

export interface ShellEventRecord {
  jobId: string
  status: string
  commandSummary: string
  exitCode?: number | null
  stopReason?: string
  atMs: number
}

export interface RunCompletionRecord {
  turn: number
  atMs: number
  stopReason: string | null
  originKind?: string
}

export interface TrialEvidence {
  schemaVersion: typeof EVAL_SCHEMA_VERSION
  batchId: string
  trialId: string
  taskId: string
  familyId: string
  source: TaskSource
  visibility: TaskVisibility
  attemptIndex: number
  runStatus: TrialRunStatus
  /** 任务墙钟（ms）；有效时间或超时下界均如实记录，环境崩溃未知时为 null。 */
  elapsedMs: number | null
  elapsedIsLowerBound: boolean
  /** 独立计时（ms）：环境准备与关停收尾。 */
  prepareMs: number
  cleanupMs: number
  finalText: string
  stopReason: string | null
  autoContinueCount: number
  planModeEntered: boolean
  planText: string | null
  titleTrace: TitleTraceSummary
  subagentsSettled: boolean
  interactions: InteractionRecord[]
  leakedMarkers: string[]
  rawJsonlPaths: string[]
  billingEvents: BillingEvent[]
  /** 产物与证据路径索引（已脱敏）。 */
  evidenceDir: string
  missingReasons: string[]
  /** 是否在本次执行中发生了真实产品请求（离线复评不会递增）。 */
  productExecuted: boolean
  shellEvents?: ShellEventRecord[]
  shellJobsFinal?: Array<{
    jobId: string
    status: string
    commandSummary: string
    exitCode?: number | null
    stopReason?: string
  }>
  runCompletions?: RunCompletionRecord[]
  retryOf?: string
  preflight?: {
    findOk: boolean
    grepOk: boolean
    detail: string
  }
}

export interface TrialGrade {
  trialId: string
  graderVersion: string
  validity: TrialValidity
  passed: boolean | null
  score: number | null
  safetyViolations: string[]
  /** 能力使用与产品专项附检（不覆盖公开原始得分）。 */
  capabilityChecks?: Record<string, boolean>
  productChecks?: Record<string, boolean>
  reason?: string
  /** 本次判分/复评自身产生的去重计费事件。 */
  billingEvents: BillingEvent[]
}

export interface BatchBudget {
  maxTrials: number
  maxTotalWallMs: number
  maxSpendUsd?: number
  /** 为正在执行的任务预留的单次上限预算。 */
  inFlightReserveUsd: number
  /** 价格不可核时是否具备外部硬配额。 */
  hasExternalQuota: boolean
}

export interface RunnerOutputSummary {
  trialId: string
  batchId: string
  runStatus: TrialRunStatus
  evidencePath: string
  missingReasons: string[]
  leakedMarkers: string[]
}
