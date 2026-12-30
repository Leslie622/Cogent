/** 工作区状态的桌面专用契约。普通会话 RPC 不接受桌面身份。 */
export const WORKSPACE_SUMMARY_LIMIT = { items: 8, bytes: 2048 } as const
export const WORKSPACE_PAGE_LIMIT = { items: 32, bytes: 8192 } as const
export const WORKSPACE_QUERY_TIMEOUT = 2000
export const WORKSPACE_RUN_BYTES = 64 * 1024
export const WORKSPACE_STATUS_TOOL = 'workspace_status'

export const WORKSPACE_STATUS_SOURCES = ['workspace', 'im3', 'external'] as const
export type WorkspaceStatusSource = typeof WORKSPACE_STATUS_SOURCES[number]
export const WORKSPACE_IM3_CONTAINERS = ['main', 'tabs-window', 'popup', 'dialog'] as const
export type WorkspaceIm3Container = typeof WORKSPACE_IM3_CONTAINERS[number]
export const WORKSPACE_EXTERNAL_BROWSERS = ['chrome', 'edge', 'electron'] as const
export type WorkspaceExternalBrowser = typeof WORKSPACE_EXTERNAL_BROWSERS[number]
export const WORKSPACE_EXTERNAL_CONNECTIONS = ['extension', 'isolated', 'direct'] as const
export type WorkspaceExternalConnection = typeof WORKSPACE_EXTERNAL_CONNECTIONS[number]

const tabKinds = ['start', 'files', 'file', 'diff', 'attachment', 'subagent', 'shell', 'browser', 'mcp-app'] as const
const panels = ['visible', 'collapsed', 'background', 'hidden', 'unknown'] as const
const failures = ['disabled', 'unavailable', 'timeout', 'cancelled', 'changed'] as const

export interface WorkspaceStatusTab {
  id: string
  kind: typeof tabKinds[number]
  title: string
  loading?: boolean
  target?: string | null
  url?: string
  active?: boolean
  lastActiveAt?: number
  container?: WorkspaceIm3Container
  browser?: WorkspaceExternalBrowser
  profileId?: string
  profileLabel?: string
  connection?: WorkspaceExternalConnection
  windowFocused?: boolean
  groupId?: number
  openedAfterClick?: boolean
}

export interface WorkspaceStatusPage {
  status: 'ok' | 'empty'
  source?: WorkspaceStatusSource
  observedAt: number
  revision: number
  panel: typeof panels[number]
  selectedTabId: string | null
  visibleTabId: string | null
  visibleTarget?: string | null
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
  source?: WorkspaceStatusSource
}
export interface WorkspaceStatusResult { requestId: string; value: WorkspaceStatus }
export interface WorkspaceStatusCancellation { requestId: string }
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
    nonnegative(p.offset) && (p.revision === undefined || nonnegative(p.revision)) &&
    (p.source === undefined || WORKSPACE_STATUS_SOURCES.includes(p.source))
}

/** target 字段只在可信 Main → Host 方向解析，Renderer 不能提供操作句柄。 */
export function parseWorkspaceStatus(value: unknown, limit: { items: number; bytes: number } = WORKSPACE_PAGE_LIMIT, includeTargets = false): WorkspaceStatus | undefined {
  if (typeof value !== 'object' || value === null || !('status' in value)) return
  if (failures.some(status => value.status === status)) return { status: value.status } as WorkspaceStatus
  if (value.status !== 'ok' && value.status !== 'empty') return
  const p = value as Partial<WorkspaceStatusPage>
  const source = p.source
  if (source !== undefined && (!includeTargets || !WORKSPACE_STATUS_SOURCES.includes(source))) return
  if (!nonnegative(p.observedAt) || !nonnegative(p.revision) || !nonnegative(p.total) || !nonnegative(p.omitted) ||
      p.panel === undefined || !panels.includes(p.panel) || !Array.isArray(p.tabs) || p.tabs.length > limit.items ||
      (p.selectedTabId !== null && !isWorkspaceId(p.selectedTabId)) || (p.visibleTabId !== null && !isWorkspaceId(p.visibleTabId)) ||
      p.tabs.length > p.total || p.omitted > p.total - p.tabs.length ||
      (p.status === 'empty') !== (p.total === 0) || (p.visibleTabId !== null && p.panel !== 'visible')) return
  const isIm3 = includeTargets && source === 'im3'
  const isExternal = includeTargets && source === 'external'
  const tabs: WorkspaceStatusTab[] = []
  for (const raw of p.tabs as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return
    const t = raw as Partial<WorkspaceStatusTab>
    if (!isWorkspaceId(t.id) || tabs.some(tab => tab.id === t.id) ||
        t.kind === undefined || !tabKinds.includes(t.kind) || typeof t.title !== 'string' || t.title.length > 320 ||
        (t.loading !== undefined && typeof t.loading !== 'boolean')) return
    if (includeTargets && t.target !== undefined && (t.kind !== 'browser' || !isPageTarget(t.target))) return
    if (isIm3 || isExternal) {
      if ((t.url !== undefined && (typeof t.url !== 'string' || t.url.length > 2048)) ||
          (t.active !== undefined && typeof t.active !== 'boolean') ||
          (t.lastActiveAt !== undefined && !nonnegative(t.lastActiveAt)) ||
          (t.container !== undefined && !WORKSPACE_IM3_CONTAINERS.includes(t.container))) return
    }
    if (isExternal) {
      if ((t.browser !== undefined && !WORKSPACE_EXTERNAL_BROWSERS.includes(t.browser)) ||
          (t.profileId !== undefined && (typeof t.profileId !== 'string' || t.profileId.length > 64)) ||
          (t.profileLabel !== undefined && (typeof t.profileLabel !== 'string' || t.profileLabel.length > 64)) ||
          (t.connection !== undefined && !WORKSPACE_EXTERNAL_CONNECTIONS.includes(t.connection)) ||
          (t.windowFocused !== undefined && typeof t.windowFocused !== 'boolean') ||
          (t.groupId !== undefined && (typeof t.groupId !== 'number' || !Number.isSafeInteger(t.groupId))) ||
          (t.openedAfterClick !== undefined && typeof t.openedAfterClick !== 'boolean')) return
    }
    tabs.push({
      id: t.id, kind: t.kind, title: t.title,
      ...(t.loading !== undefined && { loading: t.loading }),
      ...(includeTargets && t.target !== undefined && { target: t.target }),
      ...((isIm3 || isExternal) && t.url !== undefined && { url: t.url }),
      ...((isIm3 || isExternal) && t.active !== undefined && { active: t.active }),
      ...((isIm3 || isExternal) && t.lastActiveAt !== undefined && { lastActiveAt: t.lastActiveAt }),
      ...(isIm3 && t.container !== undefined && { container: t.container }),
      ...(isExternal && t.browser !== undefined && { browser: t.browser }),
      ...(isExternal && t.profileId !== undefined && { profileId: t.profileId }),
      ...(isExternal && t.profileLabel !== undefined && { profileLabel: t.profileLabel }),
      ...(isExternal && t.connection !== undefined && { connection: t.connection }),
      ...(isExternal && t.windowFocused !== undefined && { windowFocused: t.windowFocused }),
      ...(isExternal && t.groupId !== undefined && { groupId: t.groupId }),
      ...(isExternal && t.openedAfterClick !== undefined && { openedAfterClick: t.openedAfterClick })
    })
  }
  if (includeTargets && p.visibleTarget !== undefined && (!isPageTarget(p.visibleTarget) || (p.visibleTarget !== null && p.visibleTabId === null))) return
  const result: WorkspaceStatus = {
    status: value.status, observedAt: p.observedAt, revision: p.revision, panel: p.panel,
    selectedTabId: p.selectedTabId, visibleTabId: p.visibleTabId, total: p.total, omitted: p.omitted, tabs,
    ...(source !== undefined && { source }),
    ...(includeTargets && p.visibleTarget !== undefined && { visibleTarget: p.visibleTarget })
  }
  if (workspaceJsonBytes(result) <= limit.bytes) return result
}

const isPageTarget = (value: unknown) => value === null || typeof value === 'string' && /^page:[a-f0-9]{12}$/.test(value)
