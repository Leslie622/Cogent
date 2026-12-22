/**
 * 会话用量概览聚合（纯计算，worker 与单测共用）：
 * 基于 UsageLedger 的 requests / session_prompts / session_tools / session_skills / session_active，
 * 计算 6 项 KPI、日/周趋势、7×24 时段热图、项目与模型分布、最耗会话、会话形态、常用 Skills 与 Tool 使用。
 */
import type {
  UsageFilters,
  UsageSessionBreakdownItem,
  UsageSessionDayPoint,
  UsageSessionRow,
  UsageSessionShape,
  UsageSessionSkillStat,
  UsageSessionToolStat,
  UsageSessionToolWeek,
  UsageSessionsOverview,
  UsageSessionsParams,
  UsageSessionsResult
} from '../../../protocol'
import type { RequestDbRow, SessionMetaRow, UsageLedger } from './ledger'

const DAY_MS = 86_400_000
const TOP_SESSIONS_LIMIT = 8
const RECENT_SESSIONS_LIMIT = 200
const TOP_TOOLS_LIMIT = 12
const TOP_SKILLS_LIMIT = 10

const SHAPE_EDGES = {
  messages: [1, 6, 16, 31, 61, 121],
  minutes: [1, 6, 16, 31, 61, 121],
  autonomy: [0, 1, 3, 6, 11, 21]
} as const

export function dayKeyOf(ts: number): string {
  const date = new Date(ts)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function mondayKeyOf(ts: number): string {
  const date = new Date(ts)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
  return dayKeyOf(date.getTime())
}

function baseName(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

export function toolCategoryOf(name: string): string {
  switch (name) {
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
    case 'KillBash':
    case 'exec_command':
    case 'shell':
    case 'shell_command':
    case 'local_shell_call':
    case 'write_stdin':
    case 'unified_exec':
    case 'bash':
    case 'powershell':
      return 'Bash'
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'apply_patch':
    case 'edit':
    case 'str_replace':
      return 'Edit'
    case 'Read':
    case 'NotebookRead':
    case 'view_image':
    case 'read_file':
    case 'read_attachment':
    case 'view':
    case 'read':
      return 'Read'
    case 'Write':
    case 'write_file':
    case 'create':
    case 'write':
      return 'Write'
    case 'Glob':
    case 'LS':
    case 'list_dir':
    case 'glob':
    case 'find':
    case 'ls':
    case 'fffind':
      return 'Glob'
    case 'Grep':
    case 'grep':
    case 'grep_files':
    case 'search':
    case 'ffgrep':
      return 'Grep'
    case 'Task':
    case 'Agent':
    case 'TodoWrite':
    case 'todo_write':
    case 'ask_user':
    case 'request_secret':
    case 'enter_plan':
    case 'submit_plan':
    case 'update_plan':
    case 'spawn_agent':
    case 'send_input':
    case 'wait':
    case 'close_agent':
    case 'Workflow':
      return 'Task'
    case 'tool_search':
    case 'list_mcp_resources':
    case 'list_mcp_resource_templates':
    case 'read_mcp_resource':
      return 'Tool'
  }
  if (name.startsWith('mcp__') || name.startsWith('mcp_') || name.startsWith('app__')) {
    return 'Tool'
  }
  return 'Other'
}

function toolDisplayName(name: string, category: string): string {
  return name.toLowerCase() === category.toLowerCase() ? category : name
}

function projectIdentity(meta: { projectId: string | null; projectName: string | null; workspaceCwd: string | null }): {
  key: string
  label: string
  filterValue?: string
} {
  if (meta.projectId !== null && meta.projectId !== '') {
    const label = meta.projectName ?? (meta.workspaceCwd !== null && meta.workspaceCwd !== '' ? baseName(meta.workspaceCwd) : meta.projectId)
    return { key: `id:${meta.projectId}`, label, filterValue: meta.projectId }
  }
  if (meta.workspaceCwd !== null && meta.workspaceCwd !== '') {
    return { key: `cwd:${meta.workspaceCwd}`, label: baseName(meta.workspaceCwd) || meta.workspaceCwd }
  }
  return { key: 'none', label: '未归属' }
}

function nearestRank(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0
}

function buildShape(edges: readonly number[], values: readonly number[]): UsageSessionShape {
  const counts = new Array<number>(edges.length).fill(0)
  for (const value of values) {
    let idx = edges.length - 1
    while (idx > 0 && value < edges[idx]) idx -= 1
    counts[idx] += 1
  }
  return { edges: [...edges], counts, total: values.length }
}

function buildBreakdown(
  rows: readonly RequestDbRow[],
  mode: 'project' | 'model'
): UsageSessionBreakdownItem[] {
  const map = new Map<string, UsageSessionBreakdownItem>()
  for (const row of rows) {
    const tokens = row.input + row.output + row.cacheRead + row.cacheWrite
    const unpriced = !row.costFromProvider && row.cost === 0 && tokens > 0 ? 1 : 0
    if (mode === 'project') {
      const id = projectIdentity(row)
      const existing = map.get(id.key)
      if (existing !== undefined) {
        existing.tokens += tokens
        existing.cost += row.cost
        existing.unpriced += unpriced
      } else {
        map.set(id.key, {
          key: id.key,
          label: id.label,
          ...(id.filterValue !== undefined ? { filterValue: id.filterValue } : {}),
          tokens,
          cost: row.cost,
          unpriced
        })
      }
    } else {
      const modelName = row.requestedModel ?? row.model
      if (modelName === null || modelName === '') continue
      const existing = map.get(modelName)
      if (existing !== undefined) {
        existing.tokens += tokens
        existing.cost += row.cost
        existing.unpriced += unpriced
      } else {
        map.set(modelName, {
          key: modelName,
          label: modelName,
          filterValue: modelName,
          tokens,
          cost: row.cost,
          unpriced
        })
      }
    }
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label, 'zh-CN'))
}

interface SessionAccum {
  sessionId: string
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tokens: number
  cost: number
  unpriced: number
  peak: number
  window: number
  lastTs: number
  activeMs: number
  prompts: number
  replies: number
  toolCalls: number
  series: Array<{ t: number; tokens: number }>
  modelShares: Map<string, { provider: string | null; model: string | null; servedModel: string | null; tokens: number; isMain: boolean }>
}

function getOrCreateSession(map: Map<string, SessionAccum>, sessionId: string): SessionAccum {
  let acc = map.get(sessionId)
  if (acc !== undefined) return acc
  acc = {
    sessionId,
    requests: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens: 0,
    cost: 0,
    unpriced: 0,
    peak: 0,
    window: 0,
    lastTs: 0,
    activeMs: 0,
    prompts: 0,
    replies: 0,
    toolCalls: 0,
    series: [],
    modelShares: new Map()
  }
  map.set(sessionId, acc)
  return acc
}

export function buildSessionsResult(ledger: UsageLedger, params: UsageSessionsParams): UsageSessionsResult {
  const includeOmitted = params.includeRetryOmissions === true
  const rows = ledger.rowsBetween(params.from, params.to, params.filters, includeOmitted)
  const prompts = ledger.promptsBetween(params.from, params.to, params.filters)
  const tools = ledger.toolsBetween(params.from, params.to, params.filters)
  const skills = ledger.skillsBetween(params.from, params.to, params.filters)
  const active = ledger.activeBetween(params.from, params.to, params.filters)
  const metas = ledger.sessionMetaMap()

  const filtersWithoutProject: UsageFilters = {
    ...(params.filters.provider !== undefined ? { provider: params.filters.provider } : {}),
    ...(params.filters.model !== undefined ? { model: params.filters.model } : {})
  }
  const filtersWithoutModel: UsageFilters = {
    ...(params.filters.provider !== undefined ? { provider: params.filters.provider } : {}),
    ...(params.filters.projectId !== undefined ? { projectId: params.filters.projectId } : {})
  }
  const rowsForProjects = params.filters.projectId === undefined
    ? rows
    : ledger.rowsBetween(params.from, params.to, filtersWithoutProject, includeOmitted)
  const rowsForModels = params.filters.model === undefined
    ? rows
    : ledger.rowsBetween(params.from, params.to, filtersWithoutModel, includeOmitted)

  const sessionMap = new Map<string, SessionAccum>()
  let totalRequests = 0
  let totalInput = 0
  let totalOutput = 0
  let totalCacheRead = 0
  let totalCacheWrite = 0
  let totalTokens = 0
  let totalCost = 0
  let totalUnpriced = 0
  let totalActiveMs = 0
  let minTs = Number.POSITIVE_INFINITY

  const daySessions = new Map<string, Set<string>>()
  const dayData = new Map<string, UsageSessionDayPoint>()
  const activeDaysSet = new Set<string>()
  const noteDay = (day: string, sessionId: string): UsageSessionDayPoint => {
    let set = daySessions.get(day)
    if (set === undefined) { set = new Set(); daySessions.set(day, set) }
    set.add(sessionId)
    let point = dayData.get(day)
    if (point === undefined) {
      point = { day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, sessions: 0, messages: 0, activeMs: 0 }
      dayData.set(day, point)
    }
    return point
  }

  for (const row of rows) {
    const rowTokens = row.input + row.output + row.cacheRead + row.cacheWrite
    totalRequests += 1
    totalInput += row.input
    totalOutput += row.output
    totalCacheRead += row.cacheRead
    totalCacheWrite += row.cacheWrite
    totalTokens += rowTokens
    totalCost += row.cost
    const isUnpriced = !row.costFromProvider && row.cost === 0 && rowTokens > 0
    if (isUnpriced) totalUnpriced += 1
    if (row.ts > 0 && row.ts < minTs) minTs = row.ts

    const acc = getOrCreateSession(sessionMap, row.sessionId)
    acc.requests += 1
    acc.input += row.input
    acc.output += row.output
    acc.cacheRead += row.cacheRead
    acc.cacheWrite += row.cacheWrite
    acc.tokens += rowTokens
    acc.cost += row.cost
    if (isUnpriced) acc.unpriced += 1
    if (row.kind === 'main') acc.replies += 1
    if (row.ts > acc.lastTs) acc.lastTs = row.ts
    if (row.contextWindow > 0) {
      acc.peak = Math.max(acc.peak, (row.promptTokens / row.contextWindow) * 100)
      acc.window = row.contextWindow
    }
    acc.series.push({ t: row.ts, tokens: rowTokens })

    const reqModel = row.requestedModel ?? row.model
    const shareKey = `${row.provider ?? ''}\u0000${reqModel ?? ''}\u0000${row.model ?? ''}`
    const existingShare = acc.modelShares.get(shareKey)
    if (existingShare !== undefined) {
      existingShare.tokens += rowTokens
      if (row.kind === 'main') existingShare.isMain = true
    } else {
      acc.modelShares.set(shareKey, {
        provider: row.provider,
        model: reqModel,
        servedModel: row.model,
        tokens: rowTokens,
        isMain: row.kind === 'main'
      })
    }

    if (row.ts > 0) {
      const day = dayKeyOf(row.ts)
      activeDaysSet.add(day)
      const pt = noteDay(day, row.sessionId)
      pt.input += row.input
      pt.output += row.output
      pt.cacheRead += row.cacheRead
      pt.cacheWrite += row.cacheWrite
      pt.tokens += rowTokens
      pt.cost += row.cost
      if (row.kind === 'main') pt.messages += 1
    }
  }

  for (const prompt of prompts) {
    if (prompt.ts > 0 && prompt.ts < minTs) minTs = prompt.ts
    const acc = getOrCreateSession(sessionMap, prompt.sessionId)
    acc.prompts += 1
    if (prompt.ts > acc.lastTs) acc.lastTs = prompt.ts
    if (acc.modelShares.size === 0 && (prompt.requestedModel !== null || prompt.model !== null || prompt.provider !== null)) {
      const reqModel = prompt.requestedModel ?? prompt.model
      acc.modelShares.set(`${prompt.provider ?? ''}\u0000${reqModel ?? ''}\u0000${prompt.model ?? ''}`, {
        provider: prompt.provider,
        model: reqModel,
        servedModel: prompt.model,
        tokens: 0,
        isMain: true
      })
    }
    if (prompt.ts > 0) {
      const day = dayKeyOf(prompt.ts)
      activeDaysSet.add(day)
      noteDay(day, prompt.sessionId).messages += 1
    }
  }

  const hours = Array.from({ length: 7 }, () => new Array<number>(24).fill(0))
  for (const item of active) {
    totalActiveMs += item.activeMs
    if (item.ts > 0 && item.ts < minTs) minTs = item.ts
    const acc = getOrCreateSession(sessionMap, item.sessionId)
    acc.activeMs += item.activeMs
    if (item.ts > 0) {
      const date = new Date(item.ts)
      const wd = (date.getDay() + 6) % 7
      hours[wd][date.getHours()] += item.activeMs
      const day = dayKeyOf(item.ts)
      activeDaysSet.add(day)
      noteDay(day, item.sessionId).activeMs += item.activeMs
    }
  }

  const toolGroups = new Map<string, { calls: number; sessions: Set<string>; spellings: Map<string, number> }>()
  const catGroups = new Map<string, { calls: number; sessions: Set<string> }>()
  const weekTools = new Map<string, Record<string, number>>()
  const toolSessionsSet = new Set<string>()
  let totalToolCalls = 0

  for (const tool of tools) {
    totalToolCalls += tool.count
    toolSessionsSet.add(tool.sessionId)
    const acc = getOrCreateSession(sessionMap, tool.sessionId)
    acc.toolCalls += tool.count
    if (tool.ts > acc.lastTs) acc.lastTs = tool.ts

    const key = tool.name.toLowerCase()
    let tg = toolGroups.get(key)
    if (tg === undefined) {
      tg = { calls: 0, sessions: new Set(), spellings: new Map() }
      toolGroups.set(key, tg)
    }
    tg.calls += tool.count
    tg.sessions.add(tool.sessionId)
    tg.spellings.set(tool.name, (tg.spellings.get(tool.name) ?? 0) + tool.count)

    const cat = toolCategoryOf(tool.name)
    let cg = catGroups.get(cat)
    if (cg === undefined) {
      cg = { calls: 0, sessions: new Set() }
      catGroups.set(cat, cg)
    }
    cg.calls += tool.count
    cg.sessions.add(tool.sessionId)

    if (tool.ts > 0) {
      const mon = mondayKeyOf(tool.ts)
      let wk = weekTools.get(mon)
      if (wk === undefined) { wk = {}; weekTools.set(mon, wk) }
      wk[cat] = (wk[cat] ?? 0) + tool.count
    }
  }

  const skillGroups = new Map<string, { calls: number; sessions: Set<string>; last: string; projects: Map<string, { key: string; name: string; calls: number }> }>()
  let totalSkillCalls = 0
  for (const skill of skills) {
    totalSkillCalls += skill.count
    const acc = getOrCreateSession(sessionMap, skill.sessionId)
    if (skill.ts > acc.lastTs) acc.lastTs = skill.ts
    let sg = skillGroups.get(skill.name)
    if (sg === undefined) {
      sg = { calls: 0, sessions: new Set(), last: '', projects: new Map() }
      skillGroups.set(skill.name, sg)
    }
    sg.calls += skill.count
    sg.sessions.add(skill.sessionId)
    const day = skill.ts > 0 ? dayKeyOf(skill.ts) : ''
    if (day > sg.last) sg.last = day
    const meta = metas.get(skill.sessionId)
    if (meta !== undefined) {
      const pid = projectIdentity(meta)
      const proj = sg.projects.get(pid.key)
      if (proj !== undefined) proj.calls += skill.count
      else sg.projects.set(pid.key, { key: pid.key, name: pid.label, calls: skill.count })
    }
  }

  const sessionRows: UsageSessionRow[] = [...sessionMap.values()].map((acc) => {
    const meta: SessionMetaRow | undefined = metas.get(acc.sessionId)
    const shares = [...acc.modelShares.values()].sort((a, b) =>
      Number(b.isMain) - Number(a.isMain) || b.tokens - a.tokens
    )
    const primary = shares.at(0)
    const proj = meta !== undefined ? projectIdentity(meta) : { key: 'none', label: '未归属' }
    const lastTs = acc.lastTs > 0 ? acc.lastTs : (meta?.lastTs ?? 0)
    return {
      sessionId: acc.sessionId,
      title: meta?.title ?? '未命名会话',
      ...(meta?.projectId != null ? { projectId: meta.projectId } : {}),
      ...(meta !== undefined ? { projectName: proj.label } : {}),
      ...(meta?.workspaceCwd != null ? { cwd: meta.workspaceCwd } : {}),
      ...(primary?.provider != null ? { provider: primary.provider } : {}),
      ...(primary?.model != null ? { model: primary.model } : {}),
      ...(primary?.servedModel != null && primary.servedModel !== primary.model ? { servedModel: primary.servedModel } : {}),
      ...(meta?.thinkingLevel != null ? { thinkingLevel: meta.thinkingLevel } : {}),
      lastTs,
      activeMs: acc.activeMs,
      prompts: acc.prompts,
      replies: acc.replies,
      toolCalls: acc.toolCalls,
      requests: acc.requests,
      input: acc.input,
      output: acc.output,
      cacheRead: acc.cacheRead,
      cacheWrite: acc.cacheWrite,
      tokens: acc.tokens,
      cost: acc.cost,
      unpriced: acc.unpriced,
      peak: acc.window > 0 ? Math.round(acc.peak) : null,
      window: acc.window > 0 ? acc.window : null,
      series: acc.series.slice(-60)
    }
  })

  // 连续日历日序列（>= 2 天时前端绘制每日趋势 / 活动日历 / 每周趋势）。
  const days: UsageSessionDayPoint[] = []
  const effectiveFrom = params.from > 0 ? params.from : (Number.isFinite(minTs) ? minTs : 0)
  if (effectiveFrom > 0 && params.to >= effectiveFrom) {
    const cursor = new Date(effectiveFrom)
    cursor.setHours(0, 0, 0, 0)
    const end = new Date(params.to)
    end.setHours(0, 0, 0, 0)
    while (cursor.getTime() <= end.getTime() && days.length < 2000) {
      const key = dayKeyOf(cursor.getTime())
      const existing = dayData.get(key)
      days.push(existing !== undefined
        ? { ...existing, sessions: daySessions.get(key)?.size ?? 0 }
        : { day: key, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, sessions: 0, messages: 0, activeMs: 0 })
      cursor.setTime(cursor.getTime() + DAY_MS)
      cursor.setHours(0, 0, 0, 0)
    }
  }

  const spentTokens = sessionRows.map((s) => s.tokens).sort((a, b) => a - b)
  const topByTokens = [...sessionRows].filter((s) => s.tokens > 0).sort((a, b) => b.tokens - a.tokens).slice(0, TOP_SESSIONS_LIMIT)
  const topByCost = [...sessionRows].filter((s) => s.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, TOP_SESSIONS_LIMIT)
  const topByActive = [...sessionRows].filter((s) => (s.activeMs ?? 0) > 0).sort((a, b) => (b.activeMs ?? 0) - (a.activeMs ?? 0)).slice(0, TOP_SESSIONS_LIMIT)

  const messageCounts: number[] = []
  const minuteCounts: number[] = []
  const autonomyCounts: number[] = []
  for (const s of sessionRows) {
    const msgs = (s.prompts ?? 0) + (s.replies ?? 0)
    if (msgs > 0) {
      messageCounts.push(msgs)
      autonomyCounts.push(Math.floor((s.toolCalls ?? 0) / Math.max(1, s.prompts ?? 0)))
    }
    if ((s.activeMs ?? 0) > 0) {
      minuteCounts.push(Math.max(1, Math.round((s.activeMs ?? 0) / 60_000)))
    }
  }

  const toolTop: UsageSessionToolStat[] = [...toolGroups.values()]
    .map((tg) => {
      let bestName = ''
      let bestCount = -1
      for (const [spelling, count] of tg.spellings) {
        if (count > bestCount || (count === bestCount && spelling < bestName)) {
          bestName = spelling
          bestCount = count
        }
      }
      const category = toolCategoryOf(bestName)
      return { name: toolDisplayName(bestName, category), category, calls: tg.calls, sessions: tg.sessions.size }
    })
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
    .slice(0, TOP_TOOLS_LIMIT)

  const toolCategories: UsageSessionToolStat[] = [...catGroups.entries()]
    .map(([name, cg]) => ({ name, category: name, calls: cg.calls, sessions: cg.sessions.size }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))

  const toolWeeks: UsageSessionToolWeek[] = [...weekTools.entries()]
    .map(([start, calls]) => ({ start, calls }))
    .sort((a, b) => a.start.localeCompare(b.start))

  const skillTop: UsageSessionSkillStat[] = [...skillGroups.entries()]
    .map(([name, sg]) => ({
      name,
      calls: sg.calls,
      sessions: sg.sessions.size,
      last: sg.last,
      projects: [...sg.projects.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)).slice(0, 3)
    }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
    .slice(0, TOP_SKILLS_LIMIT)

  const overview: UsageSessionsOverview = {
    count: sessionRows.length,
    medianTokens: nearestRank(spentTokens, 0.5),
    p90Tokens: nearestRank(spentTokens, 0.9),
    totals: {
      requests: totalRequests,
      input: totalInput,
      output: totalOutput,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      tokens: totalTokens,
      cost: totalCost,
      unpriced: totalUnpriced,
      activeMs: totalActiveMs,
      activeDays: activeDaysSet.size
    },
    days,
    hours,
    projects: buildBreakdown(rowsForProjects, 'project'),
    models: buildBreakdown(rowsForModels, 'model'),
    top: { tokens: topByTokens, cost: topByCost, active: topByActive },
    shape: {
      messages: buildShape(SHAPE_EDGES.messages, messageCounts),
      minutes: buildShape(SHAPE_EDGES.minutes, minuteCounts),
      autonomy: buildShape(SHAPE_EDGES.autonomy, autonomyCounts)
    },
    tools: {
      calls: totalToolCalls,
      sessions: toolSessionsSet.size,
      top: toolTop,
      categories: toolCategories,
      weeks: toolWeeks
    },
    skills: {
      calls: totalSkillCalls,
      count: skillGroups.size,
      top: skillTop
    }
  }

  const recentSessions = [...sessionRows]
    .sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || b.tokens - a.tokens)
    .slice(0, RECENT_SESSIONS_LIMIT)

  return {
    sessions: recentSessions,
    pending: 0,
    overview
  }
}
