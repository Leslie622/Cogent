/** 工作区状态的桌面专用契约。普通会话 RPC 不接受桌面身份。 */
export const WORKSPACE_SUMMARY_LIMIT = { items: 8, bytes: 2048 } as const
export const WORKSPACE_PAGE_LIMIT = { items: 32, bytes: 8192 } as const
export const WORKSPACE_QUERY_TIMEOUT = 2000
export const WORKSPACE_RUN_BYTES = 64 * 1024
export const WORKSPACE_STATUS_TOOL = 'workspace_status'

const tabKinds = ['start', 'files', 'file', 'diff', 'attachment', 'subagent', 'browser', 'mcp-app'] as const
const panels = ['visible', 'collapsed', 'background', 'hidden', 'unknown'] as const
const failures = ['disabled', 'unavailable', 'timeout', 'cancelled', 'changed'] as const

export interface WorkspaceStatusTab {
  id: string
  kind: typeof tabKinds[number]
  title: string
  loading?: boolean
}

export interface WorkspaceStatusPage {
  status: 'ok' | 'empty'
  observedAt: number
  revision: number
  panel: typeof panels[number]
  selectedTabId: string | null
  visibleTabId: string | null
  total: number
  omitted: number
  tabs: WorkspaceStatusTab[]
}

export type WorkspaceStatus = WorkspaceStatusPage | { status: typeof failures[number] }
export interface WorkspaceStatusRequest {
  requestId: string
  bindingId: string
  sessionId: string
  offset: number
  revision?: number
}
export interface WorkspaceStatusResult { requestId: string; value: WorkspaceStatus }
export interface WorkspaceStatusCancellation { requestId: string }
export interface DesktopWorkspaceInput {
  bindingId: string
  snapshot: WorkspaceStatus
}
export type DesktopSubmissionStatus =
  | { status: 'accepted'; runId: string; turnId: string; directoryIds?: string[] }
  | { status: 'missing' | 'unknown' }

export interface WorkspaceContextEvents {
  'workspace.status.request': WorkspaceStatusRequest
  'workspace.status.cancel': WorkspaceStatusCancellation
  'workspace.status.closed': { bindingId: string }
}

export const workspaceJsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
export const isWorkspaceId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,100}$/.test(value)
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function isWorkspaceStatusRequest(value: unknown): value is WorkspaceStatusRequest {
  if (value === null || typeof value !== 'object') return false
  const p = value as Partial<WorkspaceStatusRequest>
  return isWorkspaceId(p.requestId) && isWorkspaceId(p.bindingId) && isWorkspaceId(p.sessionId) &&
    nonnegative(p.offset) && (p.revision === undefined || nonnegative(p.revision))
}

export function parseWorkspaceStatus(value: unknown, limit: { items: number; bytes: number } = WORKSPACE_PAGE_LIMIT): WorkspaceStatus | undefined {
  if (typeof value !== 'object' || value === null || !('status' in value)) return
  if (failures.some(status => value.status === status)) return { status: value.status } as WorkspaceStatus
  if (value.status !== 'ok' && value.status !== 'empty') return
  const p = value as Partial<WorkspaceStatusPage>
  if (!nonnegative(p.observedAt) || !nonnegative(p.revision) || !nonnegative(p.total) || !nonnegative(p.omitted) ||
      p.panel === undefined || !panels.includes(p.panel) || !Array.isArray(p.tabs) || p.tabs.length > limit.items ||
      (p.selectedTabId !== null && !isWorkspaceId(p.selectedTabId)) || (p.visibleTabId !== null && !isWorkspaceId(p.visibleTabId)) ||
      p.tabs.length > p.total || p.omitted > p.total - p.tabs.length ||
      (p.status === 'empty') !== (p.total === 0) || (p.visibleTabId !== null && p.panel !== 'visible')) return
  const tabs: WorkspaceStatusTab[] = []
  for (const raw of p.tabs as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return
    const t = raw as Partial<WorkspaceStatusTab>
    if (!isWorkspaceId(t.id) || tabs.some(tab => tab.id === t.id) ||
        t.kind === undefined || !tabKinds.includes(t.kind) || typeof t.title !== 'string' || t.title.length > 320 ||
        (t.loading !== undefined && typeof t.loading !== 'boolean')) return
    tabs.push({ id: t.id, kind: t.kind, title: t.title, ...(t.loading !== undefined && { loading: t.loading }) })
  }
  const result: WorkspaceStatus = {
    status: value.status, observedAt: p.observedAt, revision: p.revision, panel: p.panel,
    selectedTabId: p.selectedTabId, visibleTabId: p.visibleTabId, total: p.total, omitted: p.omitted, tabs
  }
  if (workspaceJsonBytes(result) <= limit.bytes) return result
}
