/** search领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */


// ———— 会话搜索 ————

export interface MessageSource { id: string; start: number; end: number }

export interface SearchRange { start: number; end: number }

export interface SearchQuery {
  query: string
  projectId?: string
  includeArchived?: boolean
  sessionId?: string
  limit?: number
  cursor?: string
}

export interface SearchSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  projectId?: string
  archivedAt?: number
}

export interface SearchHit {
  key: string
  role: 'user' | 'assistant'
  snippet: string
  ranges: SearchRange[]
  anchor: { sourceId: string; offset: number; referenceId?: string }
}

export interface SearchResult {
  session: SearchSession
  titleRanges: SearchRange[]
  hits: SearchHit[]
  moreHits: boolean
}

export interface SearchPage {
  items: SearchResult[]
  nextCursor?: string
  /** 来源损坏时仍返回其他聊天，明确说明结果不完整。 */
  issues: Array<{ sessionId: string; message: string }>
}

export interface SessionSearchMethods {
  'session.search': { params: SearchQuery; result: SearchPage }
  'session.search.rebuild': { params: Record<string, never>; result: { ok: true } }
}
