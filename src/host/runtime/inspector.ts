/**
 * 运行时控制台记录器（SessionInspector）—— 会话级观测数据的采集与留存。
 *
 * 定位（协议形状见 protocol/inspect 的 inspect 域；UI 消费端在 renderer 控制台窗口）：
 * 引擎每个底层动作（厂商请求 / SSE 分片 / 引擎轮次 / 工具执行）沉淀为一条
 * "摘要 + 按需详情"的观测条目；摘要经 notify('inspect.event') 实时外推，
 * 详情留内存等 inspect.entry 按需取。分离是刻意的：控制台没打开记录也照常进行
 * （打开能回看刚才的运行），而几百 KB 的请求体不进事件流（stdio 一行一帧，
 * 大载荷会把正常事件挤成慢流）。
 *
 * 数据从哪来（pi 原生观测口子，零魔改）：
 * - AgentOptions.onPayload / onResponse / onProviderStreamEvent：厂商 HTTP 往返
 *   三段 —— 发送前一刻的原生请求体（system/messages/tools/采样参数原样）、
 *   响应头、归一化**之前**的 SSE 分片。这是"接口层"条目的全部来源；
 * - SessionManager.translateEvent 旁路：pi AgentEvent 的 turn/run/tool 边界
 *   （"引擎层/会话层/工具层"条目）。归一化流式 delta（message_update）刻意
 *   不逐条记：原始层有 api.stream、归一化聚合有 turn.completed 的消息详情，
 *   再逐条记 delta 只剩噪音。
 *
 * 内存纪律（学习工具不能变成内存炸弹）：
 * - 摘要 / 详情各自环形上限，超限丢最老（详情被丢后 inspect.entry 报"已滚动丢弃"）；
 * - 单个详情块截断上限（长对话请求体可达几百 KB）；
 * - SSE 分片回调是高频路径，只存引用不序列化（pi 契约分片对象只读，引用安全），
 *   冲刷成条目时才一次性序列化。
 *
 * 尽力观测语义（唯一防御位，同 persist() 的外部世界行，约定.md §1.1）：
 * 记录挂在 pi 的请求路径与事件回调上，观测自身的故障（如载荷不可序列化）
 * 绝不许炸掉用户的一次对话 —— safeStringify 内部兜底记 stderr，其余逻辑
 * （数组推送 / notify）与既有代码同待遇不再包 try。
 */
import type { InspectBinaryBlob, InspectEntryDetail, InspectEntryKind, InspectEntrySummary, RetryTelemetrySnapshot, SubagentOrigin } from '../../protocol'
import type { InspectRecord } from '../storage'
import type { ProviderResponse } from '@earendil-works/pi-ai'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { projectInspectPayload } from './inspect-payload'
import type { RequestMediaObservation } from './attachments/request-media-seat'
import {
  sanitizeWebPayloadForInspect,
  sanitizeWebStreamChunksForInspect,
  sanitizeWebToolArgs,
  sanitizeWebToolResultForInspect,
  sanitizeWebTurnSnapshotForInspect
} from './web/redact'

/** 一轮的终态快照（pi AssistantMessage 的投影口径）：主会话与子会话的 turnCompleted 共用 */
export interface TurnSnapshot {
  model: string
  provider: string
  api: string
  stopReason: string
  rawStopReason?: string
  /** 请求的思考档（pi loop 回盖到消息：config.reasoning ?? 'off'） */
  thinkingLevel?: string
  /** 端点实际使用的原生力度档（如 openai 的 low/medium/high） */
  providerThinkingLevel?: string
  durationMs?: number
  /** 终态内容块（pi AssistantMessage.content 原样）：轨迹图按块类型数思考/正文/工具调用 */
  content?: ReadonlyArray<{ type: string; text?: string; thinking?: string }>
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning?: number
    totalTokens: number
    cost: { total: number; totalFromProvider?: boolean }
  }
  diagnostics?: unknown[]
}

/** 一轮内容块的规模（轨迹图节点副标题的数据源）：按块类型累字符数，不做截断 */
function contentScale(message: TurnSnapshot): Array<{ label: string; value: string }> {
  const content = message.content
  if (content === undefined) return []
  let thinking = 0
  let text = 0
  let tools = 0
  for (const block of content) {
    if (block.type === 'thinking') thinking += block.thinking?.length ?? 0
    else if (block.type === 'text') text += block.text?.length ?? 0
    else if (block.type === 'toolCall') tools += 1
  }
  return [
    { label: '思考', value: `${thinking.toLocaleString()} 字符` },
    { label: '正文', value: `${text.toLocaleString()} 字符` },
    { label: '工具调用', value: String(tools) }
  ]
}

/** 一轮终态的 overview 键值行（turn.completed 与子会话的同名条目共用） */
function turnOverview(message: TurnSnapshot): Array<{ label: string; value: string }> {
  return [
    { label: '模型', value: message.model },
    { label: 'Provider', value: `${message.provider}（${message.api}）` },
    ...(message.thinkingLevel !== undefined
      ? [
          {
            label: '思考力度',
            // 原生档与请求档不一致时并列展示（thinkingLevelMap 重映射的痕迹）
            value:
              message.providerThinkingLevel !== undefined && message.providerThinkingLevel !== message.thinkingLevel
                ? `${message.thinkingLevel}（原生: ${message.providerThinkingLevel}）`
                : message.thinkingLevel
          }
        ]
      : []),
    { label: '停止原因', value: message.rawStopReason !== undefined ? `${message.stopReason}（原生: ${message.rawStopReason}）` : message.stopReason },
    ...contentScale(message),
    { label: '输入 tokens', value: message.usage.input.toLocaleString() },
    { label: '输出 tokens', value: message.usage.output.toLocaleString() },
    ...(message.usage.cacheRead > 0 ? [{ label: '缓存读', value: message.usage.cacheRead.toLocaleString() }] : []),
    ...(message.usage.cacheWrite > 0 ? [{ label: '缓存写', value: message.usage.cacheWrite.toLocaleString() }] : []),
    ...(message.usage.reasoning !== undefined ? [{ label: '其中思考', value: message.usage.reasoning.toLocaleString() }] : []),
    { label: '总 tokens', value: message.usage.totalTokens.toLocaleString() },
    {
      label: '成本',
      value: `${message.usage.cost.totalFromProvider === true ? '' : '≈ '}$${message.usage.cost.total.toFixed(6)}`
    },
    ...(message.durationMs !== undefined ? [{ label: '耗时', value: `${message.durationMs} ms` }] : []),
    ...(message.diagnostics !== undefined && message.diagnostics.length > 0
      ? [{ label: '诊断', value: `${message.diagnostics.length} 条（见详情）` }]
      : [])
  ]
}

/** 子会话条目的来源行（overview 前两行；不改条目 schema —— 来源只走键值位） */
function subagentSource(origin: SubagentOrigin): Array<{ label: string; value: string }> {
  return [
    { label: '来源', value: `子智能体 ${origin.name}（${origin.type}）` },
    { label: '激活', value: `#${origin.activationSeq}` }
  ]
}
/** 辅助请求独立捕获 run，不能在迟到收尾时读取已经前进的主回合编号。 */
export interface TitleTrace {
  run: number
  requestId: string
  startedAt: number
  model: { provider: string; id: string }
  priced: boolean
}

/** 摘要环形上限（条）。一 run 约 5~10 条，500 条 ≈ 最近几十次对话 */
const MAX_ENTRIES = 500
/** 详情环形上限（条）。详情是大头（每条可达几百 KB），上限显著低于摘要 */
const MAX_DETAILS = 150
/** 单个详情块截断上限（字符）。超长上下文的请求体到此为止，尾部标记截断 */
const MAX_BLOCK_CHARS = 300_000

/**
 * 审批裁决词 → 时间线文案（approvalDecided 用）。词表是 session.ts 判定
 * 分支的枚举面，呈现映射收在这里 —— 加分支时同步补词（缺词回退原词，
 * 不炸时间线）。
 */
const VERDICT_LABELS: Record<string, string> = {
  plan: '拦截（计划模式）',
  auto: '放行（auto 档）',
  autonomous: '放行（自主档）',
  'always-workspace': '放行（工作区规则）',
  'user-allow': '用户允许',
  'user-deny': '用户拒绝',
  'always-workspace-user': '用户允许并记工作区规则',
  aborted: '中止',
  settled: '收尾'
}

/** 摘要产出回调：SessionManager 注入（包成 notify('inspect.event')） */
export type InspectEmit = (entry: InspectEntrySummary) => void

/** 详情块（record 内部用；protocol InspectEntryDetail.blocks 的构造形状） */
interface DetailBlock {
  name: string
  format: 'json' | 'text'
  content: string
}

/**
 * 序列化 + 截断。兜底 catch 的理由见文件头"尽力观测"：载荷是厂商 SDK 的请求
 * 对象，理论上可序列化（它自己要上 wire），但观测不该赌这个。
 */
function safeStringify(value: unknown): string {
  // undefined 入参单查（JSON.stringify(undefined) 运行时回 undefined 但签名是 string，
  // 类型上查不出来 —— 在输入侧查才诚实）
  if (value === undefined) return 'undefined'
  try {
    const text = JSON.stringify(value, null, 2)
    return text.length > MAX_BLOCK_CHARS ? `${text.slice(0, MAX_BLOCK_CHARS)}\n…[已截断，原始 ${text.length} 字符]` : text
  } catch (error) {
    process.stderr.write(`[host] inspector 载荷不可序列化: ${(error as Error).message}\n`)
    return '(不可序列化)'
  }
}

export class SessionInspector {
  private seq = 0
  private run = 0
  /** 当前 run 内的轮次计数（工具循环一 run 多轮；时间线分组内的 turn 编号） */
  private runTurns = 0
  private summaries: InspectEntrySummary[] = []
  private details = new Map<number, InspectEntryDetail>()
  private readonly binary = new Map<string, { blob: InspectBinaryBlob; refs: number }>()
  private readonly binaryRefs = new Map<number, string[]>()
  /**
   * 进行中 API 调用的分片聚合态：onPayload 开档，冲刷点（turn 边界 / 下一请求 /
   * run 结束）关档成条。分片高频到达（一秒多拍），逐拍记条目只会淹没时间线，
   * 聚合成一条"共 N 片 + 逐片详情"才可读。
   */
  private streamAgg: { requestTs: number; firstChunkAt?: number; chunks: unknown[]; count: number } | null = null
  /**
   * 子会话（子会话座）的分片聚合：按子会话各开一档。父会话与在跑的子会话可能同时流式，
   * 共用一份 buffer 会把两边的分片混进同一条 SSE 条目 —— 各自的档在自己的轮次收尾时冲刷。
   */
  private readonly childStreams = new Map<string, { requestTs: number; firstChunkAt?: number; chunks: unknown[]; count: number }>()
  private readonly mediaProjections = new Map<string, RequestMediaObservation>()

  constructor(
    private emit: InspectEmit,
    /**
     * 落盘尾部记录（重启回看）：恢复摘要/详情与 seq/run 计数 —— 新 run 接续
     * 历史编号（重启后 Run #4 而非又从 #1 来），seq 同理，与控制台已载条目无缝衔接
     */
    seed: InspectRecord[] = [],
    /** 落盘钩子（InspectStore.append 注入）；缺省 = 纯内存模式 */
    private persist?: (record: InspectRecord) => void
  ) {
    this.summaries = seed.map((r) => r.e)
    for (const r of seed) {
      if (r.d !== undefined) this.retainDetail(r.d)
    }
    while (this.details.size > MAX_DETAILS) this.dropDetail(Math.min(...this.details.keys()))
    this.seq = this.summaries.reduce((max, e) => Math.max(max, e.seq), 0)
    this.run = this.summaries.reduce((max, e) => Math.max(max, e.run), 0)
  }

  // ———— 会话层 ————

  /** submit 同步受理即分配观测 run，准备期失败不能串到上一轮；这里记录请求配置。 */
  runStarted(userText: string, systemPrompt: string, thinkingLevel?: string): void {
    this.run += 1
    this.runTurns = 0
    const preview = userText.trim().slice(0, 24) || '(空)'
    this.record('run.started', `run #${this.run} · “${preview}”`, [
      { label: '请求思考力度', value: thinkingLevel ?? '沿用当前/模型默认' }
    ])
    // 每个 run 都记（而非只记首个）：AGENTS.md/工具集在会话中途可能变化，
    // 分组内”本轮实际生效的提示词”独立成行才可对照；体积由详情环形上限兜住
    this.record(
      'system.prompt',
      `系统提示词 · ${systemPrompt.length.toLocaleString()} 字符`,
      [{ label: '长度', value: `${systemPrompt.length.toLocaleString()} 字符` }],
      [{ name: '提示词全文', format: 'text', content: systemPrompt }]
    )
  }

  /** 模型与档位实际应用后独立记录生效值，不把受理时的请求值冒充运行配置。 */
  runConfigured(thinkingLevel: string): void {
    this.record('run.configured', '运行配置已应用', [{ label: '实际思考力度', value: thinkingLevel }])
  }

  /**
   * 回合前动态段装配完成后记录真实生效的完整系统提示词（含 <cwd> 与各具名段）。
   * 若与 runStarted 时的静态预览相同则不重复记条。
   */
  systemPromptRendered(systemPrompt: string): void {
    const latest = this.summaries.findLast((entry) => entry.run === this.run && entry.kind === 'system.prompt')
    if (latest !== undefined && this.details.get(latest.seq)?.blocks[0]?.content === systemPrompt) return
    this.record(
      'system.prompt',
      `完整系统提示词（含动态段）· ${systemPrompt.length.toLocaleString()} 字符`,
      [{ label: '长度', value: `${systemPrompt.length.toLocaleString()} 字符` }],
      [{ name: '完整提示词全文', format: 'text', content: systemPrompt }]
    )
  }

  /** run 成功收尾（agent_end 无 errorMessage 时；streaming = 协议侧累积口径） */
  runCompleted(streaming: {
    text: string
    thinking: string
    usage?: { totalTokens: number; totalCost?: number; totalCostFromProvider?: boolean }
    durationMs?: number
    model?: string
    stopReason?: string
  }): void {
    this.flushStream()
    const overview: Array<{ label: string; value: string }> = [
      { label: '轮次', value: String(this.runTurns) },
      { label: '回复', value: `${(streaming.text || streaming.thinking).length.toLocaleString()} 字符` },
      ...(streaming.usage
        ? [
            { label: '总 tokens', value: streaming.usage.totalTokens.toLocaleString() },
            ...(streaming.usage.totalCost !== undefined
              ? [
                  {
                    label: '总成本',
                    // ≈ 前缀 = 目录估价而非端点实报（协议 MessageUsage 同口径）
                    value: `${streaming.usage.totalCostFromProvider ? '' : '≈ '}$${streaming.usage.totalCost.toFixed(6)}`
                  }
                ]
              : [])
          ]
        : []),
      ...(streaming.durationMs !== undefined ? [{ label: '模型耗时', value: `${streaming.durationMs} ms` }] : []),
      ...(streaming.model !== undefined ? [{ label: '模型', value: streaming.model }] : []),
      ...(streaming.stopReason !== undefined ? [{ label: '停止原因', value: streaming.stopReason }] : [])
    ]
    this.record('run.completed', `run 完成 · ${this.runTurns} 轮`, overview)
  }

  /** run 失败收尾（agent_end 带 errorMessage，含用户主动 abort） */
  runFailed(message: string): void {
    this.flushStream()
    this.record(
      'run.failed',
      'run 失败',
      [{ label: '原因', value: message.slice(0, 120) }],
      [{ name: '完整错误', format: 'text', content: message }]
    )
  }

  // ———— 引擎层 ————

  titleStarted(model: TitleTrace['model'], input: string, priced: boolean): TitleTrace {
    const trace: TitleTrace = { run: this.run, requestId: crypto.randomUUID(), startedAt: Date.now(), model, priced }
    this.record('title.started', `生成会话标题 · ${model.id}`, [
      { label: '请求标识', value: trace.requestId }, { label: 'Provider', value: model.provider }
    ], [{ name: '标题素材', format: 'text', content: input }], trace.run)
    return trace
  }

  titleFinished(trace: TitleTrace, status: 'completed' | 'failed' | 'cancelled', result: string, message?: AssistantMessage): void {
    const usage = message?.usage
    this.record('title.finished', `会话标题 · ${{ completed: '完成', failed: '失败', cancelled: '取消' }[status]}`, [
      { label: '请求标识', value: trace.requestId },
      { label: '模型', value: `${trace.model.provider} / ${trace.model.id}` },
      { label: '耗时', value: `${Date.now() - trace.startedAt} ms` },
      { label: status === 'completed' ? '标题' : '原因', value: result },
      ...(usage !== undefined ? [
        { label: '输入 tokens', value: String(usage.input) },
        { label: '输出 tokens', value: String(usage.output) },
        { label: '总 tokens', value: String(usage.totalTokens) },
        { label: '成本', value: usage.cost.totalFromProvider === true ? `$${usage.cost.total.toFixed(6)}`
          : trace.priced ? `≈ $${usage.cost.total.toFixed(6)}` : '未知（端点未报告价格）' }
      ] : [])
    ], [{ name: '辅助请求结果（不计入聊天用量）', format: 'json', content: safeStringify({ status, result, message }) }], trace.run)
  }

  turnStarted(): void {
    this.runTurns += 1
    // 上一轮分片若未在 turn_end 冲掉（异常路径），在下一轮请求前兜底补冲
    this.flushStream()
    this.record('turn.started', `turn ${this.runTurns} 开始`)
  }
  mediaProjected(metrics: RequestMediaObservation & { childSessionId?: string }): void {
    // 临时请求副本没有编辑历史；归入本次轮终详情，避免时间线虚报context.edited。
    this.mediaProjections.set(metrics.childSessionId ?? '', metrics)
  }

  private takeMediaProjection(key = ''): { overview: Array<{ label: string; value: string }>; blocks: DetailBlock[] } {
    const metrics = this.mediaProjections.get(key)
    this.mediaProjections.delete(key)
    if (metrics === undefined) return { overview: [], blocks: [] }
    return { overview: [
      { label: '会话保留图片', value: String(metrics.sessionRetainedImages) },
      { label: '请求投影图片', value: String(metrics.requestSentImages) },
      { label: '最终载荷图片', value: metrics.finalPayloadImages === undefined ? '未观测' : String(metrics.finalPayloadImages) },
      { label: '临时省略', value: String(metrics.temporarilyOmittedImages) },
      { label: '原因', value: metrics.omittedReasons.join(' / ') || '无（完整发送）' },
      { label: '持久编辑', value: '无；原始会话图片保留' }
    ], blocks: [{ name: '本次请求媒体投影（区别于完整会话上下文）', format: 'json', content: safeStringify(metrics) }] }
  }

  contextGovernance(metrics: { foldedImages: number; savedImageBytes: number; rewrittenPrefix: boolean; planningMs: number; contextTokensBefore: number; contextTokensAfter: number; estimateSource?: string; visionTokensUncertain?: boolean }): void {
    this.record('context.edited', `上下文替换 · 折叠 ${metrics.foldedImages} 张旧预览`, [
      { label: '图片字节节省', value: String(metrics.savedImageBytes) },
      { label: '估算上下文', value: `${metrics.contextTokensBefore} → ${metrics.contextTokensAfter}` },
      { label: '规划耗时', value: `${metrics.planningMs.toFixed(2)} ms` },
      { label: '前缀缓存', value: metrics.rewrittenPrefix ? '历史前缀已改写；需对照后续请求缓存命中与耗时' : '未改写' }
    ], [{ name: '上下文治理观测（不把token估算当作冷重算收益）', format: 'json', content: safeStringify(metrics) }])
  }

  /**
   * turn 结束：pi 的 AssistantMessage 在此已是终态（usage/stopReason/diagnostics
   * 齐），是"引擎层看到的本轮结果"的最佳快照点；详情给归一化后完整消息，
   * 与 api.stream 的原始分片形成归一化前后的两相对照。
   */
  turnCompleted(message: TurnSnapshot): void {
    this.flushStream()
    const media = this.takeMediaProjection()
    this.record(
      'turn.completed',
      `turn ${this.runTurns} · ${message.stopReason}`,
      [...turnOverview(message), ...media.overview],
      [{ name: 'assistant 消息（pi 归一化终态）', format: 'json', content: safeStringify(sanitizeWebTurnSnapshotForInspect(message)) }, ...media.blocks]
    )
  }

  // ———— 子会话（子会话座）：挂在父会话的同一条时间线上，来源写在 overview 的键值位 ————

  /** 一次子会话激活的开始（child-bridge 装配完成后调）：引擎层条目，不冒充父会话的 run 边界 */
  subagentStarted(origin: SubagentOrigin, info: { background: boolean; model?: string }): void {
    this.record(
      'turn.started',
      `子会话 ${origin.name} · 激活 #${origin.activationSeq} 开始`,
      [
        ...subagentSource(origin),
        { label: '运行形态', value: info.background ? '后台（不阻塞父回合）' : '前台（父回合内等待）' },
        ...(info.model !== undefined ? [{ label: '模型', value: info.model }] : [])
      ]
    )
  }

  /** 子会话的厂商请求体（pi onPayload）：标题与来源行标明它来自哪个子会话 */
  subagentApiRequest(origin: SubagentOrigin, payload: unknown, model: { provider: string; id: string; api: string }): void {
    this.flushStream()
    const projected = this.requestPayload(payload), body = projected.body
    this.childStreams.set(origin.childSessionId, { requestTs: Date.now(), chunks: [], count: 0 })
    this.record(
      'api.request',
      `POST ${model.provider} · ${model.id} · 子会话 ${origin.name}`,
      [
        ...subagentSource(origin),
        { label: 'API 方言', value: model.api },
        { label: '请求体', value: `${body.length.toLocaleString()} 字符` }
      ],
      [{ name: projected.name, format: 'json', content: body }], this.run, projected.binary
    )
  }

  /** 子会话的响应头 */
  subagentApiResponse(origin: SubagentOrigin, response: ProviderResponse): void {
    this.record(
      'api.response',
      `HTTP ${response.status} · 子会话 ${origin.name}`,
      [...subagentSource(origin), { label: '状态', value: String(response.status) }],
      [{ name: '响应头', format: 'json', content: safeStringify(response.headers) }]
    )
  }

  /** 子会话的 SSE 分片：只攒进它自己的档，轮次收尾时冲刷 */
  subagentStreamChunk(origin: SubagentOrigin, data: unknown): void {
    let agg = this.childStreams.get(origin.childSessionId)
    if (agg === undefined) {
      agg = { requestTs: Date.now(), chunks: [], count: 0 }
      this.childStreams.set(origin.childSessionId, agg)
    }
    if (agg.firstChunkAt === undefined) agg.firstChunkAt = Date.now()
    agg.count++
    if (agg.chunks.length < 512) agg.chunks.push(data)
  }

  /** 子会话的一轮收尾（child-bridge 的 turn_end）：冲刷该子会话的分片档，记本轮的模型与用量 */
  subagentTurn(origin: SubagentOrigin, message: TurnSnapshot): void {
    this.flushChildStream(origin)
    const media = this.takeMediaProjection(origin.childSessionId)
    this.record(
      'turn.completed',
      `子会话 ${origin.name} · ${message.stopReason}`,
      [...subagentSource(origin), ...turnOverview(message), ...media.overview],
      [{ name: 'assistant 消息（pi 归一化终态）', format: 'json', content: safeStringify(sanitizeWebTurnSnapshotForInspect(message)) }, ...media.blocks]
    )
  }

  /** 一次子会话激活的收尾（服务在落定后调）：flush 残留分片，状态与用量各一行 */
  subagentSettled(origin: SubagentOrigin, info: { status: string; turns: number; durationMs: number; totalTokens?: number }): void {
    this.flushChildStream(origin)
    this.mediaProjections.delete(origin.childSessionId)
    this.record(
      'turn.completed',
      `子会话 ${origin.name} · 激活 #${origin.activationSeq} 结束`,
      [
        ...subagentSource(origin),
        { label: '状态', value: info.status },
        { label: '轮次', value: String(info.turns) },
        ...(info.totalTokens !== undefined ? [{ label: '总 tokens', value: info.totalTokens.toLocaleString() }] : []),
        { label: '耗时', value: `${info.durationMs} ms` }
      ]
    )
  }

  private flushChildStream(origin: SubagentOrigin): void {
    const agg = this.childStreams.get(origin.childSessionId)
    this.childStreams.delete(origin.childSessionId)
    if (agg !== undefined) this.recordStream(agg, origin)
  }

  // ———— 接口层（pi hooks，全部立即快照）————

  /** 厂商请求体（发送前一刻的原生 JSON）：立即序列化存档，SDK 后续动对象也不受影响 */
  apiRequest(payload: unknown, model: { provider: string; id: string; api: string }): void {
    this.flushStream()
    const projected = this.requestPayload(payload), body = projected.body
    this.streamAgg = { requestTs: Date.now(), chunks: [], count: 0 }
    this.record(
      'api.request',
      `POST ${model.provider} · ${model.id}`,
      [
        { label: 'Provider', value: model.provider },
        { label: 'API 方言', value: model.api },
        { label: '模型', value: model.id },
        { label: '请求体', value: `${body.length.toLocaleString()} 字符` }
      ],
      [{ name: projected.name, format: 'json', content: body }], this.run, projected.binary
    )
  }

  /** 响应头到达（体被消费前）：独立成条，详情为响应头表 */
  apiResponse(response: ProviderResponse): void {
    this.record(
      'api.response',
      `HTTP ${response.status}`,
      [{ label: '状态', value: String(response.status) }],
      [{ name: '响应头', format: 'json', content: safeStringify(response.headers) }]
    )
  }

  /** SSE 分片（归一化前）：高频回调只攒引用，冲刷点才序列化（见 streamAgg 注释） */
  apiStreamChunk(data: unknown): void {
    if (this.streamAgg === null) this.streamAgg = { requestTs: Date.now(), chunks: [], count: 0 }
    if (this.streamAgg.firstChunkAt === undefined) this.streamAgg.firstChunkAt = Date.now()
    this.streamAgg.count++
    if (this.streamAgg.chunks.length < 512) this.streamAgg.chunks.push(data)
  }

  /** 聚合态 → 一条 api.stream 条目；NDJSON 是解析后事件的存档格式，并非 wire 字节。 */
  private flushStream(): void {
    const agg = this.streamAgg
    this.streamAgg = null
    if (agg !== null) this.recordStream(agg, undefined)
  }

  /** 聚合态 → 一条 api.stream 条目；childLabel 给定时是子会话的分片（来源写字、标题带名字）。NDJSON 是解析后事件的存档格式，并非 wire 字节 */
  private recordStream(agg: { requestTs: number; firstChunkAt?: number; chunks: unknown[]; count: number }, childLabel: { name: string; activationSeq: number } | undefined): void {
    if (agg.chunks.length === 0) return
    const firstDelay = agg.firstChunkAt !== undefined ? agg.firstChunkAt - agg.requestTs : undefined
    let content = ''
    for (const chunk of sanitizeWebStreamChunksForInspect(agg.chunks)) {
      let text: string
      try { text = String(JSON.stringify(chunk)) }
      catch { text = '(不可序列化分片)' }
      const remaining = MAX_BLOCK_CHARS - content.length
      if (remaining <= 0) break
      content += text.slice(0, remaining) + '\n'
    }
    if (agg.count > agg.chunks.length || content.length >= MAX_BLOCK_CHARS) content += '\n…[SSE观测已截断，模型输出和转录不受影响]'
    try {
      this.record(
        'api.stream',
        childLabel === undefined ? `SSE 分片 ×${agg.count}` : `SSE 分片 ×${agg.count} · 子会话 ${childLabel.name}`,
        [
          ...(childLabel !== undefined ? [{ label: '来源', value: `子智能体 ${childLabel.name}（激活 #${childLabel.activationSeq}）` }] : []),
          { label: '分片数', value: String(agg.count) },
          ...(firstDelay !== undefined ? [{ label: '首块延迟', value: `${firstDelay} ms` }] : [])
        ],
        [
          {
            name: '原始分片（归一化前，一行一条）',
            format: 'text',
            content: content.trimEnd()
          }
        ]
      )
    } catch (error) { process.stderr.write(`[host] SSE观测收尾失败：${error instanceof Error ? error.message : String(error)}\n`) }
  }

  // ———— 工具层 ————

  /**
   * 工具开始。info.callId 让轨迹图把并行执行的同名工具配成对（pi 默认
   * toolExecution: "parallel"，按名字配会串行错配）；info.summary 是模型
   * 这次调用的参数摘要（与聊天侧同一份 toolMeta.summarize），节点标题直接可读。
   */
  toolStarted(toolName: string, args: unknown, info?: { callId?: string; summary?: string }): void {
    // 键值位只在有值时才占位：老调用方（无 info）保持原来的无概览形状
    const overview = [
      ...(info?.summary !== undefined && info.summary !== '' ? [{ label: '调用', value: info.summary.slice(0, 160) }] : []),
      ...(info?.callId !== undefined ? [{ label: '调用标识', value: info.callId }] : [])
    ]
    this.record(
      'tool.started',
      `工具 · ${toolName}`,
      overview.length > 0 ? overview : undefined,
      [{ name: '调用参数', format: 'json', content: safeStringify(toolName.startsWith('app__') ? { omitted: '页面工具参数仅记录名称，选区正文不入 inspect' } : (toolName === 'web_fetch' || toolName === 'web_search' ? sanitizeWebToolArgs(args) : args)) }]
    )
  }

  toolCompleted(toolName: string, result: unknown, isError: boolean, durationMs?: number, info?: { callId?: string }): void {
    this.record(
      'tool.completed',
      `工具 ${isError ? '失败' : '完成'} · ${toolName}`,
      [
        { label: '结果', value: isError ? '错误' : '正常' },
        ...(durationMs !== undefined ? [{ label: '耗时', value: `${durationMs} ms` }] : []),
        ...(info?.callId !== undefined ? [{ label: '调用标识', value: info.callId }] : [])
      ],
      [{ name: '执行结果', format: 'json', content: safeStringify(toolName.startsWith('app__') ? { isError, omitted: '页面工具内容不入 inspect' } : (toolName === 'web_fetch' || toolName === 'web_search' ? sanitizeWebToolResultForInspect(result, isError) : result)) }]
    )
  }

  // ———— 审批层（钩子座 4d：asked/decided 审计对，docs/模块/钩子座.md）————

  /**
   * 审批询问：面板已弹出、挂起等用户裁决。只有走到 ask 的调用有此条目 ——
   * 放行类判定（read/plan/auto/规则）不询问，只落 decided（「放行也留痕」
   * 的 zcode 口径；read 类不经审批域，两类条目都没有）。
   */
  approvalAsked(info: {
    requestId: string
    toolName: string
    kind: string
    summary: string
    mode: string
    outsideRoots: boolean
  }): void {
    this.record(
      'approval.asked',
      `审批询问 · ${info.toolName}`,
      [
        { label: '类别', value: info.kind },
        { label: '摘要', value: info.summary },
        { label: '权限档', value: info.mode },
        ...(info.outsideRoots ? [{ label: '根外', value: '是' }] : [])
      ],
      [{ name: '请求标识', format: 'text', content: info.requestId }]
    )
  }

  /**
   * 审批裁决：全路径记录（放行/拦截/用户裁决/中止/收尾）。verdict 词表：
   * plan / auto / autonomous / always-workspace（规则放行）/ user-allow /
   * user-deny / always-workspace-user（本次允许并落规则）/ aborted /
   * settled。requestId 仅 ask 路径有（快路无询问，靠 toolName+时刻对账）。
   */
  approvalDecided(info: { toolName: string; verdict: string; requestId?: string; reason?: string }): void {
    this.record(
      'approval.decided',
      `审批${VERDICT_LABELS[info.verdict] ?? info.verdict} · ${info.toolName}`,
      [
        { label: '裁决', value: VERDICT_LABELS[info.verdict] ?? info.verdict },
        ...(info.reason !== undefined ? [{ label: '原因', value: info.reason.slice(0, 120) }] : [])
      ],
      info.requestId !== undefined
        ? [{ name: '请求标识', format: 'text', content: info.requestId }]
        : undefined
    )
  }

  /** 技能加载观测：模型经 skill 工具自主加载或用户显式实体展开共用记录点 */
  skillLoaded(info: {
    name: string
    trigger: 'tool' | 'explicit'
    origin: string
    /** 插件技能：来源插件安装身份（观测归因，不记正文） */
    pluginId?: string
    truncated?: boolean
    resourceCount?: number
  }): void {
    const triggerLabel = info.trigger === 'tool' ? '模型调用' : '用户显式'
    this.record(
      'skill.loaded',
      `技能加载 · ${info.name}`,
      [
        { label: '触发', value: triggerLabel },
        { label: '来源', value: info.pluginId !== undefined ? `插件 ${info.pluginId}` : info.origin },
        ...(info.resourceCount !== undefined && info.resourceCount > 0
          ? [{ label: '附带文件', value: `${info.resourceCount} 个` }]
          : []),
        ...(info.truncated === true ? [{ label: '截断', value: '已截断至 100KB' }] : [])
      ]
    )
  }

  mcpAppEvent(kind: 'mcpApps.opened' | 'mcpApps.closed' | 'mcpApps.toolCall' | 'mcpApps.pageToolCall' | 'document.imported', metadata: Record<string, string | number>): void {
    this.record(kind, kind, Object.entries(metadata).map(([label, value]) => ({ label, value: String(value).slice(0, 256) })))
  }

  // ———— 读取（inspect.entries / inspect.entry 的后端）————

  /** 摘要全量（seq 升序）；首条 seq > 0 = 更早条目已被环形丢弃 */
  entries(): InspectEntrySummary[] {
    return this.summaries
  }

  /**
   * 单条详情；undefined = seq 不存在或已被滚动丢弃（调用方转协议错误）。
   * 在册但无详情的条目（概览即全部，如 run.started/completed）回空块而非"不存在" ——
   * 条目存在与有没有详情是两回事，宿主对任何在册 seq 都该拿到合法响应（协议健壮性；
   * 老宿主没按 hasDetail 拦拉取时不至于吃到错误帧）
   */
  detail(seq: number): InspectEntryDetail | undefined {
    const stored = this.details.get(seq)
    if (stored !== undefined) {
      const refs = this.binaryRefs.get(seq)
      return refs === undefined ? stored : { ...stored, binary: refs.map(id => this.binary.get(id)!.blob) }
    }
    if (this.summaries.some((e) => e.seq === seq && !e.hasDetail)) return { seq, blocks: [] }
    return undefined
  }

  /** 原生联网搜索辅助请求脱敏观测：只记模型、状态、计数、耗时与用量，绝不落原始查询、密钥或正文。 */
  webSearchAux(info: {
    provider: string
    model: string
    status: string
    resultCount: number
    serverSearchCount?: number
    serverSearchSuccessCount?: number
    durationMs: number
    totalTokens?: number
    totalCost?: number
    reason?: string
    origin?: SubagentOrigin
  }): void {
    const overview: Array<{ label: string; value: string }> = [
      ...(info.origin !== undefined ? subagentSource(info.origin) : []),
      { label: 'Provider', value: info.provider },
      { label: '模型', value: info.model },
      { label: '状态', value: info.status },
      { label: '结果数', value: String(info.resultCount) },
      { label: '服务端搜索尝试次数', value: info.serverSearchCount !== undefined ? String(info.serverSearchCount) : '未知' },
      { label: '服务端成功搜索次数', value: info.serverSearchSuccessCount !== undefined ? String(info.serverSearchSuccessCount) : '未知' },
      { label: '总 tokens', value: info.totalTokens?.toLocaleString() ?? '未知' },
      { label: '估价', value: info.totalCost === undefined ? '未知' : `≈ $${info.totalCost.toFixed(6)}` },
      { label: '耗时', value: `${info.durationMs} ms` },
      ...(info.reason !== undefined && info.reason !== '' ? [{ label: '说明', value: info.reason.slice(0, 120) }] : [])
    ]
    this.record('tool.completed', `联网搜索辅助请求 · ${info.provider} · ${info.status}`, overview)
  }

  /** M0a 脱敏重试分布埋点：仅记录分类、次数、计划/实际等待、部分输出与回退计数，不含响应头/错误原文/工具输入。 */
  retryTelemetry(snapshot: RetryTelemetrySnapshot, origin?: SubagentOrigin): void {
    const scopeLabel = snapshot.scope === 'compaction'
      ? `压缩(${snapshot.reason ?? 'unknown'})`
      : snapshot.scope === 'subagent'
        ? '子会话'
        : '对话'
    const outcomeLabel = snapshot.outcome === 'recovered' ? '已恢复' : snapshot.outcome === 'stopped' ? '已停止' : '失败'
    const overview: Array<{ label: string; value: string }> = [
      ...(origin !== undefined ? subagentSource(origin) : []),
      { label: '范围', value: scopeLabel },
      { label: '类别', value: snapshot.category },
      { label: '结果', value: outcomeLabel },
      { label: '重试次数', value: String(snapshot.retryCount) },
      { label: '计划等待', value: `${snapshot.plannedDelayMs} ms` },
      { label: '实际等待', value: `${snapshot.actualWaitMs} ms` },
      { label: '部分输出后重试', value: snapshot.partialOutputBeforeRetry ? '是' : '否' },
      ...(snapshot.compactionFallbackCount > 0 ? [{ label: '压缩回退默认', value: `${snapshot.compactionFallbackCount} 次` }] : [])
    ]
    this.record('retry.state', `重试 · ${scopeLabel} ${outcomeLabel}（${snapshot.retryCount} 次）`, overview)
  }

  // ———— 内部 ————

  private requestPayload(payload: unknown): { body: string; name: string; binary?: InspectBinaryBlob[] } {
    const sanitized = sanitizeWebPayloadForInspect(payload)
    if (process.env.COGENT_INSPECT_BINARY_PROJECTION !== '0') {
      try {
        const projection = projectInspectPayload(sanitized)
        if (projection.binary.length > 0) return {
          body: safeStringify({ observation: '请求观测投影；真实请求未修改', originalBytes: projection.originalBytes, payload: projection.value }),
          name: '请求观测投影（含原始字节数与SHA-256；二进制随详情闭包导出）', binary: projection.binary
        }
      } catch (error) { process.stderr.write(`[host] inspect 二进制投影回退: ${String(error)}\n`) }
    }
    return { body: safeStringify(sanitized), name: '请求体（厂商原生 JSON，含 system/messages/tools）' }
  }

  private retainDetail(detail: InspectEntryDetail): void {
    const { binary, ...plain } = detail
    this.details.set(detail.seq, plain)
    if (binary === undefined || binary.length === 0) return
    const refs = [...new Set(binary.map(blob => blob.sha256))]
    this.binaryRefs.set(detail.seq, refs)
    for (const blob of binary) {
      const current = this.binary.get(blob.sha256)
      if (current === undefined) this.binary.set(blob.sha256, { blob, refs: 1 })
      else current.refs++
    }
    while ([...this.binary.values()].reduce((sum, item) => sum + item.blob.bytes, 0) > 32 * 1024 ** 2 && this.details.size > 1) this.dropDetail(Math.min(...this.details.keys()))
  }

  private dropDetail(seq: number): void {
    this.details.delete(seq)
    for (const id of this.binaryRefs.get(seq) ?? []) {
      const current = this.binary.get(id)!
      if (--current.refs === 0) this.binary.delete(id)
    }
    this.binaryRefs.delete(seq)
  }

  private record(
    kind: InspectEntryKind,
    title: string,
    overview?: Array<{ label: string; value: string }>,
    blocks?: DetailBlock[],
    run: number = this.run,
    binary?: InspectBinaryBlob[]
  ): void {
    this.seq += 1
    const entry: InspectEntrySummary = {
      seq: this.seq,
      ts: Date.now(),
      kind,
      run,
      title,
      overview,
      hasDetail: blocks !== undefined
    }
    this.summaries.push(entry)
    if (this.summaries.length > MAX_ENTRIES) this.summaries.shift()
    let record: InspectRecord | undefined
    if (blocks !== undefined) {
      const detail: InspectEntryDetail = { seq: this.seq, blocks, ...(binary === undefined ? {} : { binary }) }
      this.retainDetail(detail)
      // Map 保持插入序，淘汰最老键。Math.min 展开写法比迭代器 next() 直白，
      // 淘汰触发在溢出后（低频），O(n) 可忽略
      if (this.details.size > MAX_DETAILS) this.dropDetail(Math.min(...this.details.keys()))
      record = { e: entry, d: detail }
    } else {
      record = { e: entry }
    }
    this.emit(entry)
    this.persist?.(record)
  }
}
