/** 只投影所属工作区的可分享标签。采样无需挂载标签或向网页发请求。 */
import { create } from 'zustand'
import {
  isWorkspacePanelOpen, WORKSPACE_PAGE_LIMIT, WORKSPACE_SUMMARY_LIMIT, workspaceJsonBytes,
  type WorkspaceStatus, type WorkspaceStatusPage, type WorkspaceStatusTab
} from '@shared/workspace-context'
import type { HomeSession } from '@/stores/home'
import { useUiStore } from '@/stores/ui'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'

const preferenceKey = (scope: string): string => `cogent.workspace-sharing.${scope}`
const readSharing = (scope: string): boolean => {
  try {
    const value = localStorage.getItem(preferenceKey(scope))
    return value === null || value === 'on'
  } catch { return false }
}
export const useWorkspaceSharing = create<{ preferences: ReadonlyMap<string, boolean> }>(() => ({ preferences: new Map() }))
export const workspaceSharing = (scope: string): boolean => useWorkspaceSharing.getState().preferences.get(scope) ?? readSharing(scope)
const sharingLifetimes = new Map<string, AbortController>()

export function freezeWorkspaceSharing(scope: string): () => boolean {
  if (!workspaceSharing(scope)) return () => false
  const lifetime = sharingLifetimes.get(scope) ?? new AbortController()
  sharingLifetimes.set(scope, lifetime)
  return () => !lifetime.signal.aborted
}

function revokeSharing(scope: string): void {
  sharingLifetimes.get(scope)?.abort()
  sharingLifetimes.delete(scope)
}

export function setWorkspaceSharing(scope: string, enabled: boolean): void {
  if (!enabled) revokeSharing(scope)
  useWorkspaceSharing.setState(state => ({ preferences: new Map(state.preferences).set(scope, enabled) }))
  try { localStorage.setItem(preferenceKey(scope), enabled ? 'on' : 'off') }
  catch { /* 当前窗口仍执行设置。 */ }
  if (!enabled && !scope.startsWith('draft:')) void window.cogent.workspaceContext?.revoke(scope).catch(() => {})
}

const revisions = new Map<string, { content: string; number: number }>()
export function forgetWorkspaceSharing(scope: string): void {
  revokeSharing(scope)
  const preferences = new Map(useWorkspaceSharing.getState().preferences)
  preferences.delete(scope)
  useWorkspaceSharing.setState({ preferences })
  revisions.delete(scope)
  try { localStorage.removeItem(preferenceKey(scope)) } catch { /* 存储不可用。 */ }
}

export function workspaceScope(session: HomeSession): string {
  return session.kind === 'chat' ? session.chatId : `draft:${session.draftId ?? 'default'}`
}

export function migrateWorkspaceSharing(from: string, to: string): void {
  if (!workspaceSharing(from)) setWorkspaceSharing(to, false)
  else {
    const lifetime = sharingLifetimes.get(from)
    sharingLifetimes.delete(from)
    if (lifetime !== undefined) sharingLifetimes.set(to, lifetime)
  }
  forgetWorkspaceSharing(from)
}

function safeTitle(raw: string, fallback: string): string {
  const title = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\b(?:https?|file|ftp):[^\s]+|(?:^|\s)www\.[^\s]+/gi, ' [地址]')
    .replace(/(?:[a-z]:[\\/]|\\\\|(?:^|[\s"'(])~?\/)[^\s]+/gi, ' [路径]')
    .replace(/\b(?:password|token|api[_-]?key|secret)\s*[:=]\s*\S+/gi, '[已隐藏]')
    .trim()
  const characters = Array.from(title)
  return (characters.length > 80 ? characters.slice(0, 79).join('') + '…' : title) || fallback
}

function describe(tab: WorkspaceTab): WorkspaceStatusTab | undefined {
  let title: string
  switch (tab.kind) {
    case 'start': title = '新标签页'; break
    case 'files': title = '文件列表'; break
    case 'subagent': title = '子任务'; break
    case 'browser': {
      if (tab.privateGroupId !== undefined) return
      let host = '网页'
      try {
        const url = new URL(tab.url)
        if (['http:', 'https:'].includes(url.protocol) && url.hostname) host = url.hostname
      } catch { /* 空页或正在导航。 */ }
      const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\/\S+$|^www\.\S+$/i.test(tab.title.trim())
      title = safeTitle(tab.title === tab.url || looksLikeUrl ? '' : tab.title, host)
      break
    }
    case 'file':
    case 'diff':
    case 'attachment': title = safeTitle(tab.title.split(/[\\/]/).at(-1) ?? '', '文件'); break
    default: title = safeTitle(tab.title, '交互面板')
  }
  return { id: tab.id, kind: tab.kind, title, ...(tab.kind === 'browser' && tab.loading !== undefined && { loading: tab.loading }) }
}

type Sampling = { mode: 'summary'; preferred?: readonly string[] } | { mode: 'live'; offset: number; revision?: number }
export function observeWorkspace(scopeId: string, options: Sampling, windowVisible: boolean | 'unknown' = !document.hidden): WorkspaceStatus {
  if (!workspaceSharing(scopeId)) return { status: 'disabled' }
  const { scopes, activeScopeId, autoCollapsed } = useWorkspaceStore.getState()
  const scope = Object.hasOwn(scopes, scopeId) ? scopes[scopeId] : undefined
  if (scope === undefined) return { status: 'unavailable' }
  const view = useUiStore.getState().view
  const inChat = view === 'home' || view === 'settings'
  const panel: WorkspaceStatusPage['panel'] = scopeId !== activeScopeId || !inChat ? 'background'
    : windowVisible === 'unknown' ? 'unknown'
      : !windowVisible ? 'hidden'
        : isWorkspacePanelOpen(inChat, scope.collapsed, autoCollapsed) ? 'visible' : 'collapsed'
  const all = scope.tabs.flatMap(tab => describe(tab) ?? [])
  const counts = new Map<string, number>()
  for (const tab of all) counts.set(tab.title, (counts.get(tab.title) ?? 0) + 1)
  const seen = new Map<string, number>()
  for (const tab of all) {
    const title = tab.title
    if ((counts.get(title) ?? 0) < 2) continue
    const occurrence = (seen.get(title) ?? 0) + 1
    seen.set(title, occurrence)
    const suffix = ' · ' + occurrence
    tab.title = Array.from(title).slice(0, 80 - suffix.length).join('') + suffix
  }
  const selectedTabId = all.some(tab => tab.id === scope.activeId) ? scope.activeId : null
  const visibleTabId = panel === 'visible' ? selectedTabId : null
  const total = all.length
  if (options.mode === 'live' && options.offset > total) return { status: 'changed' }
  const state = { panel, selectedTabId, visibleTabId, total }
  let revision = 0
  if (options.mode === 'live') {
    const content = JSON.stringify([state, all])
    const old = revisions.get(scopeId)
    revision = (old?.number ?? 0) + Number(old?.content !== content)
    if (old?.content !== content) revisions.set(scopeId, { content, number: revision })
    if (options.revision !== undefined && options.revision !== revision) return { status: 'changed' }
  }
  const output: WorkspaceStatusPage = {
    status: total === 0 ? 'empty' : 'ok', observedAt: Date.now(), revision,
    ...state, omitted: total, tabs: []
  }
  const limit = options.mode === 'summary' ? WORKSPACE_SUMMARY_LIMIT : WORKSPACE_PAGE_LIMIT
  const priority = options.mode === 'summary' ? new Set([visibleTabId, ...(options.preferred ?? []), selectedTabId]) : undefined
  const offset = options.mode === 'live' ? options.offset : 0
  const byId = new Map(all.map(tab => [tab.id, tab]))
  const candidates = priority === undefined ? all.slice(offset)
    : [...Array.from(priority).flatMap(id => id === null ? [] : byId.get(id) ?? []), ...all.filter(tab => !priority.has(tab.id))]
  output.omitted -= offset
  for (const tab of candidates) {
    if (output.tabs.length >= limit.items) break
    output.tabs.push(tab)
    output.omitted--
    if (workspaceJsonBytes(output) <= limit.bytes) continue
    output.tabs.pop()
    output.omitted++
    if (options.mode === 'live') break
    if (priority?.has(tab.id)) {
      output.tabs.push({ ...tab, title: Array.from(tab.title).slice(0, 24).join('') })
      output.omitted--
      if (workspaceJsonBytes(output) > limit.bytes) { output.tabs.pop(); output.omitted++ }
    }
  }
  if (priority !== undefined) {
    const chosen = new Map(output.tabs.map(tab => [tab.id, tab]))
    output.tabs = all.flatMap(tab => chosen.get(tab.id) ?? [])
  }
  return output
}

export function subscribeWorkspaceStatus(): (() => void) | undefined {
  const api = window.cogent.workspaceContext
  if (api === undefined) return
  return api.onStatusRequest((request, visible) => {
    const value = observeWorkspace(request.sessionId, { mode: 'live', offset: request.offset, revision: request.revision }, visible)
    void api.statusResult({ requestId: request.requestId, value }).catch(() => {})
  })
}
