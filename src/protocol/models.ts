/** models领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */


/**
 * provider 摘要：凭据状态用布尔位表达，key 明文不出**引擎**（引擎协议侧边界）。
 * 注意全链路口径（2026-11-08 产品决策）：壳侧另有 credentials:get 按 provider
 * 单取明文供设置页回显 —— 引擎不回流 ≠ 宿主不回流，两侧边界勿混。
 */
export interface ProviderSummary {
  id: string
  name: string
  keyConfigured: boolean
  /** 自定义 provider（custom/ 前缀，用户在设置页添加） */
  custom?: boolean
}

/** 思考等级映射表（pi Model.thinkingLevelMap 同构）：string = 启用并下发该协议值；null = 显式禁用 */
export type ThinkingLevelMap = Partial<Record<ThinkingLevelWithOff, string | null>>

/** OpenAI-compatible 思考请求格式（pi OpenAICompletionsCompat.thinkingFormat 子集） */
export type ThinkingFormat =
  | 'openai'
  | 'openrouter'
  | 'deepseek'
  | 'together'
  | 'baseten'
  | 'zai'
  | 'qwen'
  | 'qwen-chat-template'
  | 'chat-template'
  | 'string-thinking'
  | 'ant-ling'

/** 模型摘要（models.list 返回；模型选择下拉的数据源） */
export interface ModelSummary {
  /** 有效的搜索能力声明，独立于账号授权。 */
  supportsWebSearch?: boolean
  input?: Array<'text' | 'image'>
  id: string
  name: string
  /** 所属 provider id（如 'anthropic' / 'openai'） */
  provider: string
  /** 是否支持推理（thinking） */
  reasoning: boolean
  /**
   * 该模型真实支持的思考力度档（含 'off'；pi getSupportedThinkingLevels 判定，
   * 源头是 pi 目录按端点手工标定的 thinkingLevelMap）。UI 滑杆按此渲染/置灰，
   * 切模型时据此 clamp —— 避免"选了 medium 实际下发 high"的静默降级。
   */
  thinkingLevels: ThinkingLevelWithOff[]
  /** 原始思考档位映射（供设置页编辑内置/自定义模型时无损回显） */
  thinkingLevelMap?: ThinkingLevelMap
  /** 当前模型生效的兼容覆盖（供设置页回显） */
  compat?: ProviderCompatDef
  contextWindow: number
  maxTokens: number
  /**
   * 是否用户添加（目录外新增/自定义供应商注册）；缺省 false = pi 目录原生。
   * UI 据此区分"默认模型 vs 自定义模型"：默认模型编辑时锁 id（目录身份不可
   * 改，只能调配置）；显示层一律用 id（2026-11-10 定调），name 不参与呈现。
   */
  userDefined?: boolean
  /**
   * 有效压缩触发阈值占窗口比（0–1，完备化批次 R1）：引擎按 model.compaction
   * 覆盖代入触发公式对 contextWindow 解出（max(50%, min(ratio, 1−floor/ctx))）。
   * 指示器预警线直接画它 —— 小窗模型触发线显著前移（20K 窗 ≈59%），引擎侧
   * 真值随目录下发，消灭 renderer 侧 0.9 常量双处镜像。窗口缺数据（≤0）的
   * 怪模型不带，渲染端回落 0.9。
   */
  compactionThresholdRatio?: number
}

export interface ModelsListResult {
  models: ModelSummary[]
  /**
   * 引擎侧的默认模型（provider + id 双键，2026-11-10 additive）：宿主用它替代
   * 自己复制一份默认模型常量 —— 复制无机制保证一致，漂移后回填偏好会指向
   * 不可用模型。老引擎缺省 = 宿主自行取 models[0]。
   */
  defaultModel?: { provider: string; id: string }
}

/**
 * 思考等级（pi ThinkingLevel 的子集；off 是"关闭思考"，不属于"支持的等级"，
 * 故 ModelDef.thinkingLevels 选档集不含它 —— off 的可用性走 thinkingLevelMap
 * 默认规则，不归用户选档管）。
 * 引擎按选中集构建 thinkingLevelMap：选中的等级原值透传，未选中的置 null（显式不支持）。
 */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 完整档位（含 'off' = 关闭思考）：支持档枚举（thinkingLevels）与 agent.submit 值域共用 */
export type ThinkingLevelWithOff = 'off' | ThinkingLevel

/**
 * 用户自定义模型定义（内置供应商 override 与自定义供应商 modelDefs 共用）。
 * 与 pi Model 的对应：引擎侧补默认值构建（contextWindow/maxTokens 兜底 128k/32k，
 * input 缺省 ['text']，reasoning 缺省 false，cost 全 0 —— 用户端点的计费对外不可知）。
 * pi 的输入模态只有 text | image（视频/PDF 无对应字段），故只列这两项。
 */
export interface ModelDef {
  /** 未设置时按已适配的官方通道判断。声明本身不授予搜索权限。 */
  supportsWebSearch?: boolean
  /** 模型 id（provider 内唯一；请求体 model 字段的值） */
  id: string
  /** 显示名；缺省 = id */
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  /** 模型支持思考/推理（pi 会按 thinkingLevel 附带 reasoning 参数） */
  reasoning?: boolean
  /** 支持的思考等级子集（旧版兼容字段）；新编辑统一写 thinkingLevelMap */
  thinkingLevels?: ThinkingLevel[]
  /** 思考档位映射（含 off 三态与各档协议值，优先于 thinkingLevels） */
  thinkingLevelMap?: ThinkingLevelMap
  /**
   * 压缩参数覆盖 —— 盘上兼容字段：压缩内核 = pi（触发线 pi reserve 制，
   * 引擎按窗口自适应，见 runtime/compaction.ts piTriggerRatio），本覆盖
   * pi 不读、引擎不消费，仅为旧盘上数据保留。调压缩行为的正道：pi
   * settings（compaction.reserveTokens/keepRecentTokens）。
   */
  compaction?: CompactionParamsOverride
  /**
   * 思考预算（token 按档位）：推理模型的思考硬钳制，防小窗
   * 输出预算被思考吃光（死锁复盘的第四环）。字段全可选，缺省跟 pi 内建
   * 预算表。设置 UI 收在「高级」折叠。
   */
  thinkingBudgets?: ThinkingBudgetsOverride
  /** 模型级端点兼容覆盖（逐字段覆盖 provider 级 compat） */
  compat?: ProviderCompatDef
}

/**
 * 压缩触发参数的用户覆盖（ModelDef.compaction 的形状）—— 盘上兼容字段：
 * pi 不读（触发线 = ctx − reserve，reserve 按窗口自适应）；仅为旧盘上
 * 数据兼容保留。生效公式见 runtime/compaction.ts piTriggerRatio。
 */
export interface CompactionParamsOverride {
  /** 占比触发线 (0,1] */
  thresholdRatio?: number
  /** 绝对余量下限（token） */
  roomFloorTokens?: number
}

/**
 * 思考预算（token，按档位）：自托管 openai 系端点（vLLM/Qwen/
 * DashScope/SGLang/llama.cpp）的硬钳制 —— 引擎按当前思考档取预算并夹到
 * 输出余量（pi clampThinkingBudgetToAnswerRoom，答案保底 1024）。pi
 * ThinkingBudgets 的协议镜像；xhigh/max 档 pi 侧归 high（clampReasoning）。
 * 下发到请求体的字段名由 provider 的 compat.thinkingTokenBudgetField 决定。
 */
export interface ThinkingBudgetsOverride {
  minimal?: number
  low?: number
  medium?: number
  high?: number
}

/**
 * provider 级兼容覆盖：面向懂端点用户的高级面（设置页「高级」
 * 折叠），字段与 pi OpenAICompletionsCompat 同名直通 —— 未设置时 pi 按
 * baseUrl 自动探测。仅 openai 系方言消费（anthropic 走官方 budget_tokens，
 * 不经此面）。
 */
export interface ProviderCompatDef {
  /** 思考参数格式（未设时 pi 按 baseUrl 自动探测） */
  thinkingFormat?: ThinkingFormat
  /** 是否支持 reasoning_effort 字段 */
  supportsReasoningEffort?: boolean
  /** 是否支持 developer role（替代 system） */
  supportsDeveloperRole?: boolean
  /** 思考预算的请求体字段名（自托管方言三选）；缺省不发预算字段 */
  thinkingTokenBudgetField?: 'thinking_budget' | 'thinking_budget_tokens' | 'thinking_token_budget'
  /** thinkingTokenBudgetField 的简写：置 true 等价 'thinking_token_budget' */
  supportsThinkingTokenBudget?: boolean
  /** max_tokens 字段名（部分网关只认其一） */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  /** AnthropicMessages 强制使用 adaptive thinking + output_config.effort */
  forceAdaptiveThinking?: boolean
  /** AnthropicMessages 是否接受 temperature 字段 */
  supportsTemperature?: boolean
}

/** 端点模型自动发现入参 */
export interface ModelsDiscoverParams {
  providerId?: string
  baseUrl: string
  apiFormat?: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
  apiKey?: string
}

/** 端点自动发现到的单条模型候选 */
export interface DiscoveredModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  reasoning?: boolean
  thinkingLevelMap?: ThinkingLevelMap
}

export interface ModelsDiscoverResult {
  models: DiscoveredModel[]
}

/**
 * 自定义 provider 定义（OpenAI-compatible / Anthropic-compatible 端点：中转站/网关/Ollama）。
 * 引擎侧经 createProvider 注入；key 不在本定义里（走 credentials.set 单独管理）。
 * 字段纪律（只增不破）：三个开关/过滤字段全是 optional，老宿主不带即走默认行为。
 */
export interface CustomProviderDef {
  /** `custom/<slug>` 形式，与内置 provider id 空间隔离 */
  id: string
  name: string
  baseUrl: string
  /** 模型 id 列表（端点上可用的模型，用户自填）—— 简写形式；完整定义走 modelDefs */
  models: string[]
  /** 模型完整定义（带上下文/输出/模态/推理）；与 models 合并注册，同 id 时本字段优先 */
  modelDefs?: ModelDef[]
  /**
   * 端点的 API 方言（决定引擎用哪套请求实现）。缺省 'openai-completions'
   * （最通用的兼容方言）。baseUrl 拼法随方言：openai 系两方言走官方 OpenAI
   * SDK，只在 baseUrl 后拼 /chat/completions 或 /responses —— baseUrl 要带
   * /v1；anthropic-messages 走官方 Anthropic SDK，自拼 /v1/messages ——
   * baseUrl 填根地址。部分网关按路由放行模型权限（2026-11-10 实测：同一
   * key+模型仅 /v1/responses 可用），三方言即三套可选端点路径。
   */
  apiFormat?: 'openai-completions' | 'openai-responses' | 'anthropic-messages'
  /** 禁用模型（models/modelDefs 的子集）：sync 时不注册进 provider，目录/下拉自然不出现 —— 可逆开关的数据面 */
  disabledModels?: string[]
  /** 整 provider 禁用：保留定义不注册（再启用即恢复），区别于 deleteProvider 的彻底移除 */
  disabled?: boolean
  /**
   * 端点兼容覆盖（高级面）：字段与 pi OpenAICompletionsCompat
   * 同名直通，作用于本 provider 全部模型（pi 上游 models.json 的
   * ProviderConfig.compat 同位）。仅 openai 系方言消费；未设置时 pi 按
   * baseUrl 自动探测
   */
  compat?: ProviderCompatDef
}

/**
 * 内置 provider 的本地调整（覆盖通道）：baseUrl 换中转/代理 + 模型增删。
 * baseUrl 空串 = 沿用官方端点（保留必填兼容既有载荷）；models = 用户新增模型
 * （与 pi 目录并存，id 冲突时覆盖目录同名项）；disabledModels = 目录里禁掉的模型。
 */
export interface ProviderOverrideDef {
  providerId: string
  baseUrl: string
  models?: ModelDef[]
  disabledModels?: string[]
}

export interface ProvidersCustomSyncParams {
  providers: CustomProviderDef[]
  overrides: ProviderOverrideDef[]
}

export interface ProvidersCustomSyncResult {
  synced: number
}
