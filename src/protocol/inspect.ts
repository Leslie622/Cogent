/** inspect领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */


export interface InspectEntriesParams {
  sessionId: string
}

export interface InspectEntriesResult {
  /** 按 seq 升序；首条 seq > 0 即更早条目已被 ring 滚动丢弃 */
  entries: InspectEntrySummary[]
}

export interface InspectEntryParams {
  sessionId: string
  seq: number
}

// ———— 运行时控制台（inspect 域，2026-11-10）————
//
// 学习导向的观测通道：把引擎每一步底层动作（厂商请求体 / SSE 分片 / 引擎循环 /
// 工具执行）以"摘要事件 + 按需详情"两段式暴露给宿主的控制台 UI。
// 设计动机（与聊天事件的分野）：聊天事件（run.*/message.*）服务对话 UI，只暴露
// 用户可读的投影；inspect 域服务"想看引擎内部怎么跑"的学习场景，暴露的是
// 尽可能原始的底层形状 —— 两者数据同源但形态不同，不共用事件。

/**
 * 观测条目类型。五层结构（UI 据此分色/过滤，也是学习路径的解剖层次）：
 * - 会话层 run.*：一次 agent.submit 的完整生命周期；
 * - 提示词 system.prompt：本轮请求实际生效的系统提示词全文；
 * - 引擎层 turn.*：pi Agent 循环的轮次边界（一 run 内可多轮 = 工具循环）；
 * - 接口层 api.*：pi→厂商的原始 HTTP 往返（请求体 / 响应头 / SSE 分片聚合）；
 * - 工具层 tool.*：工具执行的参数与结果；
 * - 审批层 approval.*：审批往返审计对（asked/decided 成对，放行也留痕，
 *   钩子座 4d —— read 类不经审批域，不产生条目）。
 */
export type InspectEntryKind =
  | 'run.started'
  | 'run.configured'
  | 'run.completed'
  | 'run.failed'
  | 'system.prompt'
  | 'turn.started'
  | 'turn.completed'
  | 'context.edited'
  | 'api.request'
  | 'api.response'
  | 'api.stream'
  | 'tool.started'
  | 'tool.completed'
  | 'tool.progress'
  | 'approval.asked'
  | 'approval.decided'
  | 'skill.loaded'
  | 'mcpApps.opened'
  | 'mcpApps.closed'
  | 'mcpApps.toolCall'
  | 'mcpApps.pageToolCall'
  | 'document.imported'
  | 'title.started'
  | 'title.finished'
  | 'retry.state'

/**
 * 观测条目摘要（时间线一行）。刻意小体积：控制台未打开时引擎也在实时推送，
 * 摘要是常流，完整 payload 走 inspect.entry 按需拉取 —— 否则长对话的请求体
 * （几百 KB 上下文）会把 stdio 事件流打爆。
 */
export interface InspectEntrySummary {
  /** 会话内单调递增序号（inspect.entry 的取详情键） */
  seq: number
  /** 事件时刻（Unix 毫秒） */
  ts: number
  kind: InspectEntryKind
  /** 所属 run 序号（第几次 agent.submit，从 1 起）；时间线按它分组折叠 */
  run: number
  /** 一行摘要（时间线主文案） */
  title: string
  /** 键值对概览（时间线次级信息 + 详情面板顶部表格共用源） */
  overview?: Array<{ label: string; value: string }>
  /** 是否有可按需拉取的详情（api.request 的请求体、system.prompt 的全文…） */
  hasDetail: boolean
}

/** 观测条目详情：命名数据块（详情面板按块分 Tab/分节渲染） */
export interface InspectEntryDetail {
  seq: number
  /** 块名即渲染标签；json 块引擎侧已 pretty-print，text 块原样文本 */
  blocks: Array<{ name: string; format: 'json' | 'text'; content: string }>
  /** 请求观测投影引用的完整二进制闭包；复制/导出详情时一并携带，无临时路径。 */
  binary?: InspectBinaryBlob[]
}

export interface InspectBinaryBlob { sha256: string; bytes: number; base64: string }
