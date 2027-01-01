import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { extractSessionUsage, extractUsage } from '../../../src/host/runtime/usage/extract'
import { UsageLedger } from '../../../src/host/runtime/usage/ledger'
import { buildSessionsResult } from '../../../src/host/runtime/usage/sessions-overview'
import type { UsageRequestRow } from '../../../src/protocol'

const row = (entryId: string, ts: number, overrides: Partial<UsageRequestRow> = {}): UsageRequestRow => ({
  sessionId: '', entryId, ts, kind: 'main', provider: 'demo', model: 'm',
  input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.01, costFromProvider: false,
  stopReason: 'stop', durationMs: 1000, promptTokens: 100, contextWindow: 2000, omitted: false,
  ...overrides
})

describe('extractUsage', () => {
  it('提取主对话、工具用量与 usage 条目，并标记重试省略', () => {
    const entries = [
      { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-05T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-05T00:00:01.000Z', message: { role: 'assistant', content: [], api: 'openai', provider: 'demo', model: 'm', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } }, stopReason: 'stop', timestamp: 2 } },
      { type: 'message', id: 't1', parentId: 'a1', timestamp: '2026-12-05T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [], isError: false, timestamp: 3, usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      { type: 'usage', id: 'x1', parentId: 't1', timestamp: '2026-12-05T00:00:03.000Z', kind: 'aux_title', provider: 'demo', model: 'm', usage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      { type: 'context_edit', id: 'e1', parentId: 'x1', timestamp: '2026-12-05T00:00:04.000Z', targetId: 'a1', replacement: null }
    ] as never
    const rows = extractUsage('s1', entries, { 'demo/m': 2000 })
    expect(rows.map((r) => r.kind)).toEqual(['main', 'tool', 'aux_title'])
    expect(rows[0]?.omitted).toBe(true)
    expect(rows[0]?.contextWindow).toBe(2000)
  })

  it('提取提示、工具/技能调用、思考档、活跃时段与实际返回模型', () => {
    const entries = [
      { type: 'thinking_level_change', id: 'th1', parentId: null, timestamp: '2026-12-07T02:00:00.000Z', thinkingLevel: 'high' },
      { type: 'message', id: 'u1', parentId: 'th1', timestamp: '2026-12-07T02:00:10.000Z', message: { role: 'user', content: '帮我调研', timestamp: 1 } },
      { type: 'message', id: 'u_cont', parentId: 'u1', timestamp: '2026-12-07T02:00:20.000Z', message: { role: 'user', content: '[cogent:continue]\n<system-reminder>x</system-reminder>', timestamp: 2, cogentHostOrigin: { version: 1, kind: 'continue' } } },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u_cont',
        timestamp: '2026-12-07T02:01:20.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
            { type: 'toolCall', id: 'c2', name: 'skill', arguments: { name: 'pdf-tools' } },
            { type: 'toolCall', id: 'c3', name: 'read', arguments: { path: '/skills/legacy-skill/SKILL.md' } }
          ],
          api: 'openai',
          provider: 'deepseek',
          model: 'deepseek-chat',
          responseModel: 'deepseek-chat-sg',
          usage: { input: 50, output: 20, cacheRead: 100, cacheWrite: 0, totalTokens: 170, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
          stopReason: 'toolUse',
          timestamp: 3
        }
      },
      // 间隔 10 分钟 (> 5 min)，不计入活跃时长
      { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-12-07T02:11:20.000Z', message: { role: 'user', content: '继续', timestamp: 4 } },
      // 子会话宿主通知不得计为用户提示词（间隔 > 5 min 不改变上方 80_000 活跃时长断言）
      { type: 'message', id: 'u_sub', parentId: 'u2', timestamp: '2026-12-07T02:25:00.000Z', message: { role: 'user', content: '[cogent:subagent]\n<system-reminder>done</system-reminder>', timestamp: 5, cogentHostOrigin: { version: 1, kind: 'subagent', names: ['worker'] } } }
    ] as never
    const out = extractSessionUsage('s1', entries, { 'deepseek/deepseek-chat': 64000 })
    expect(out.thinkingLevel).toBe('high')
    expect(out.prompts).toHaveLength(2)
    expect(out.tools.map((t) => [t.name, t.count])).toEqual([['bash', 1], ['skill', 1], ['read', 1]])
    expect(out.skills.map((s) => [s.name, s.count])).toEqual([['pdf-tools', 1], ['legacy-skill', 1]])
    expect(out.requests[0]?.requestedModel).toBe('deepseek-chat')
    expect(out.requests[0]?.model).toBe('deepseek-chat-sg')
    expect(out.requests[0]?.contextWindow).toBe(64000)
    expect(out.active.reduce((sum, a) => sum + a.activeMs, 0)).toBe(80_000)
  })

  it('用户手输 [cogent:*] 前缀与 <system-reminder> 示例不带结构化来源时正常计入提示词', () => {
    const entries = [
      { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-07T02:00:00.000Z', message: { role: 'user', content: '[cogent:continue] 用户提问', timestamp: 1 } },
      { type: 'message', id: 'u2', parentId: 'u1', timestamp: '2026-12-07T02:00:05.000Z', message: { role: 'user', content: '[cogent:subagent] 用户提问', timestamp: 2 } },
      { type: 'message', id: 'u3', parentId: 'u2', timestamp: '2026-12-07T02:00:10.000Z', message: { role: 'user', content: '<system-reminder>用户粘贴的标签</system-reminder>', timestamp: 3 } }
    ] as never
    const out = extractSessionUsage('s-plain', entries, {})
    expect(out.prompts.map((p) => p.entryId)).toEqual(['u1', 'u2', 'u3'])
  })

  it('子会话选项给条目加前缀、映射 kind=subagent 并跳过用户提示与活跃时长', () => {
    const entries = [
      { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-07T02:00:00.000Z', message: { role: 'user', content: '[来自智能体 main 的消息]\n任务', timestamp: 1 } },
      {
        type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-07T02:00:10.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'a.ts' } }],
          api: 'openai', provider: 'demo', model: 'm',
          usage: { input: 30, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
          stopReason: 'stop', timestamp: 2
        }
      }
    ] as never
    const out = extractSessionUsage('parent-1', entries, { 'demo/m': 8000 }, {
      entryIdPrefix: 'child-9:',
      mainKind: 'subagent',
      includePrompts: false,
      includeActive: false
    })
    expect(out.requests).toHaveLength(1)
    expect(out.requests[0]).toMatchObject({ sessionId: 'parent-1', entryId: 'child-9:a1', kind: 'subagent', contextWindow: 8000 })
    expect(out.prompts).toEqual([])
    expect(out.active).toEqual([])
    expect(out.tools.map((t) => [t.name, t.count])).toEqual([['read', 1]])
  })
})

describe('UsageLedger', () => {
  it('存行、去重会话、按范围筛选并关联首字', () => {
    const ledger = new UsageLedger(':memory:')
    ledger.sync({ sessionId: 's1', title: '会话一', projectId: 'p1' }, 'rev1', [row('a1', 1000), row('a2', 2000, { omitted: true })])
    ledger.recordTiming('s1', 1000, 123)
    const all = ledger.rowsBetween(0, 3000, {}, true)
    expect(all).toHaveLength(2)
    expect(all[0]?.ttft).toBe(123)
    expect(ledger.rowsBetween(0, 3000, {}, false)).toHaveLength(1)
    expect(ledger.rowsBetween(0, 3000, { projectId: 'p1' }, true)).toHaveLength(2)
    expect(ledger.rowsBetween(0, 3000, { projectId: 'other' }, true)).toHaveLength(0)
    ledger.remove('s1')
    expect(ledger.rowsBetween(0, 3000, {}, true)).toHaveLength(0)
    ledger.close()
  })

  it('v1 库升级到 schema v2 时重置派生表同时保留实时 timings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-usage-upgrade-'))
    const dbPath = join(dir, 'v1.sqlite')
    try {
      const legacy = new DatabaseSync(dbPath)
      legacy.exec(`PRAGMA application_id=0x43475531; PRAGMA user_version=0;
        CREATE TABLE sessions(id TEXT PRIMARY KEY, revision TEXT NOT NULL, title TEXT NOT NULL, project_id TEXT);
        CREATE TABLE timings(session_id TEXT NOT NULL, ts INTEGER NOT NULL, ttft_ms INTEGER NOT NULL, PRIMARY KEY(session_id, ts));
        INSERT INTO sessions VALUES('s1', 'rev1', '旧会话', NULL);
        INSERT INTO timings VALUES('s1', 5000, 321);`)
      legacy.close()

      const upgraded = new UsageLedger(dbPath)
      expect(upgraded.revision('s1')).toBeUndefined()
      upgraded.sync({ sessionId: 's1', title: '旧会话' }, 'rev1', [row('a1', 5000)])
      expect(upgraded.rowsBetween(0, 10000, {}, true)[0]?.ttft).toBe(321)
      upgraded.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('buildSessionsResult', () => {
  it('聚合 KPI、多日趋势、按时段、最耗会话、形态、工具、技能与最近会话', () => {
    const ledger = new UsageLedger(':memory:')
    const day1 = new Date(2026, 11, 6, 10, 0).getTime()
    const day2 = new Date(2026, 11, 7, 14, 0).getTime()

    ledger.syncSession({ sessionId: 's1', title: '第一场', projectId: 'p1', projectName: 'Cogent' }, 'r1', {
      requests: [
        { ...row('a1', day1, { provider: 'deepseek', model: 'deepseek-sg', requestedModel: 'deepseek-v4', input: 300, output: 100, cacheRead: 600, cost: 0.2 }), sessionId: 's1' }
      ],
      prompts: [{ sessionId: 's1', entryId: 'u1', ts: day1 - 10_000, provider: 'deepseek', model: 'deepseek-sg', requestedModel: 'deepseek-v4' }],
      tools: [
        { sessionId: 's1', ts: day1, name: 'bash', count: 3, provider: 'deepseek', model: 'deepseek-sg', requestedModel: 'deepseek-v4' },
        { sessionId: 's1', ts: day1, name: 'mcp__t3__delegate', count: 1, provider: 'deepseek', model: 'deepseek-sg', requestedModel: 'deepseek-v4' }
      ],
      skills: [{ sessionId: 's1', ts: day1, name: 'pdf-tools', count: 2, provider: 'deepseek', model: 'deepseek-sg', requestedModel: 'deepseek-v4' }],
      active: [{ sessionId: 's1', ts: day1, activeMs: 120_000, provider: 'deepseek', model: 'deepseek-sg', requestedModel: 'deepseek-v4' }],
      thinkingLevel: 'high',
      lastTs: day1
    })

    ledger.syncSession({ sessionId: 's2', title: '第二场', projectId: 'p2', projectName: 'UKey' }, 'r2', {
      requests: [
        { ...row('a2', day2, { provider: 'anthropic', model: 'claude-sonnet', requestedModel: 'claude-sonnet', input: 100, output: 50, cacheRead: 50, cost: 0.05 }), sessionId: 's2' }
      ],
      prompts: [{ sessionId: 's2', entryId: 'u2', ts: day2 - 5_000, provider: 'anthropic', model: 'claude-sonnet', requestedModel: 'claude-sonnet' }],
      tools: [{ sessionId: 's2', ts: day2, name: 'read', count: 2, provider: 'anthropic', model: 'claude-sonnet', requestedModel: 'claude-sonnet' }],
      skills: [],
      active: [{ sessionId: 's2', ts: day2, activeMs: 60_000, provider: 'anthropic', model: 'claude-sonnet', requestedModel: 'claude-sonnet' }],
      thinkingLevel: 'medium',
      lastTs: day2
    })

    const full = buildSessionsResult(ledger, { from: day1 - 3600_000, to: day2 + 3600_000, filters: {} })
    expect(full.sessions.map((s) => s.sessionId)).toEqual(['s2', 's1'])
    expect(full.sessions[1]).toMatchObject({
      projectName: 'Cogent',
      model: 'deepseek-v4',
      servedModel: 'deepseek-sg',
      thinkingLevel: 'high'
    })
    expect(full.overview?.count).toBe(2)
    expect(full.overview?.medianTokens).toBe(200)
    expect(full.overview?.p90Tokens).toBe(1000)
    expect(full.overview?.totals.activeMs).toBe(180_000)
    expect(full.overview?.days).toHaveLength(2)
    expect(full.overview?.hours[0]?.[14]).toBe(60_000)
    expect(full.overview?.hours[6]?.[10]).toBe(120_000)
    expect(full.overview?.top.tokens.map((s) => s.sessionId)).toEqual(['s1', 's2'])
    expect(full.overview?.shape.messages.total).toBe(2)
    expect(full.overview?.tools.calls).toBe(6)
    expect(full.overview?.tools.top[0]).toMatchObject({ name: 'Bash', category: 'Bash', calls: 3 })
    expect(full.overview?.skills.top[0]).toMatchObject({ name: 'pdf-tools', calls: 2, sessions: 1 })

    // 套上 projectId 筛选时，projects 分布仍保留全部项目以便点击切换。
    const filtered = buildSessionsResult(ledger, { from: day1 - 3600_000, to: day2 + 3600_000, filters: { projectId: 'p1' } })
    expect(filtered.overview?.count).toBe(1)
    expect(filtered.overview?.projects.map((p) => p.label)).toEqual(['Cogent', 'UKey'])
    ledger.close()
  })
})
