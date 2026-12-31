/** web 领域的零依赖 wire 契约：工具结果投影与主进程→Host 内部端口同步帧形状。 */

export type WebResultKind = 'fetch' | 'search'
export type WebResultStatus = 'ok' | 'partial' | 'empty' | 'error' | 'blocked'
export type WebFetchScope = 'public' | 'private' | 'loopback'

/**
 * 网页抓取 / 搜索工具的有界展示投影（实时 tool.completed 与历史 ToolCallRecord 同形）。
 * 只携带脱敏后的目标与状态元数据，不保存正文、原始查询、请求头或代理凭据。
 */
export interface WebToolResult {
  kind: WebResultKind
  /** 实际提供方 ID（M0 本机匿名抓取固定为 'local-http'） */
  provider: string
  /** 已脱敏的目标 URL 或查询摘要 */
  target: string
  status: WebResultStatus
  httpStatus?: number
  /** 本次抓取命中的网络范围（用于内网/本机提示正文可能随会话发给当前模型） */
  scope?: WebFetchScope
  /** 网页源码、搜索结果超限或上游未完整返回 */
  sourceTruncated?: boolean
  /** 提取后的正文是否已在内联预算（24,000 字符）处截断 */
  inlineTruncated?: boolean
  /** 完整提取正文是否已转存到受控会话产物目录 */
  spilled?: boolean
  /** 简短状态说明或拒绝原因（已最小化，不含敏感正文） */
  reason?: string
  /** 搜索调用发出的查询条数（不包含原始查询文本） */
  queryCount?: number
  /** 实际已发出执行的查询条数 */
  executedQueries?: number
  /** 供应商回执报告的服务端搜索尝试次数（如 DeepSeek web_search_requests，含失败） */
  serverSearchCount?: number
  /** 已发出查询中未回报服务端搜索尝试次数的条数（用于避免将部分求和冒充完整总数） */
  serverSearchCountMissing?: number
  /** 供应商回执报告的服务端成功搜索次数（如 DeepSeek tool_search，成功且返回至少 1 条结果） */
  serverSearchSuccessCount?: number
  /** 已发出查询中未回报服务端成功搜索次数的条数 */
  serverSearchSuccessCountMissing?: number
  /** 批量查询中是否存在部分失败或预算截断 */
  partialFailure?: boolean
  /** 因预算不足、取消或发出前拦截而未执行的查询条数 */
  unexecutedCount?: number
  /** 安全展示的来源链接（如最终跳转网址或搜索引用） */
  sources?: Array<{ url: string; title?: string }>
}

/** 实时和历史摘要与工具行共用，避免把搜索结果描述为已读网页。 */
export function webStatusLabel(web: Pick<WebToolResult, 'kind' | 'status'>): string {
  const search = web.kind === 'search'
  switch (web.status) {
    case 'ok': return search ? '仅摘要' : '已读正文'
    case 'partial': return search ? '部分结果' : '部分读取'
    case 'empty': return search ? '无结果' : '无正文'
    case 'blocked': return '已阻止'
    case 'error': return search ? '搜索失败' : '读取失败'
  }
}

/** Main 在受信 initialize 握手中下发的内部受保护端口快照（按 generationId 与 seq 防旧代重放）。 */
export interface InternalEndpointsSnapshot {
  generationId: string
  seq: number
  ports: number[]
}

/** Main 在运行期经私有 stdio 增量同步的内部受保护端口变更。 */
export interface InternalEndpointDelta {
  generationId: string
  seq: number
  op: 'add' | 'remove'
  port: number
}

export interface WebInternalMethods {
  'internal.endpoints.update': { params: InternalEndpointDelta; result: { ok: true; applied: boolean } }
}
