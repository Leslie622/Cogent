/**
 * 用量账本（派生 SQLite，可重建）：单 worker 独占写。
 * 表：sessions、requests、timings（保留实时首字计时）、
 * session_prompts、session_tools、session_skills、session_active。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { UsageFilters, UsageRequestRow } from '../../../protocol'
import type {
  ExtractedSessionUsage,
  UsageActiveRow,
  UsagePromptRow,
  UsageSkillRow,
  UsageToolRow
} from './extract'

const APPLICATION_ID = 0x43475531
const SCHEMA_VERSION = 2

export interface UsageSessionMeta {
  sessionId: string
  title: string
  projectId?: string
  projectName?: string
  workspaceCwd?: string
}

export interface SessionMetaRow {
  id: string
  title: string
  projectId: string | null
  projectName: string | null
  workspaceCwd: string | null
  thinkingLevel: string | null
  lastTs: number
}

export interface RequestDbRow extends UsageRequestRow {
  requestedModel: string | null
  projectId: string | null
  projectName: string | null
  workspaceCwd: string | null
  title: string
  ttft: number | null
}

function buildWhere(
  alias: string,
  from: number,
  to: number,
  filters: UsageFilters,
  extra: string[] = []
): { clause: string; params: Array<string | number> } {
  const where = [`${alias}.ts >= ?`, `${alias}.ts <= ?`, ...extra]
  const params: Array<string | number> = [from, to]
  if (filters.provider !== undefined) { where.push(`${alias}.provider = ?`); params.push(filters.provider) }
  if (filters.model !== undefined) {
    where.push(`(${alias}.model = ? OR ${alias}.requested_model = ?)`)
    params.push(filters.model, filters.model)
  }
  if (filters.projectId !== undefined) { where.push('s.project_id = ?'); params.push(filters.projectId) }
  return { clause: where.join(' AND '), params }
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

export class UsageLedger {
  private db: DatabaseSync
  private batching = false

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    try {
      const app = this.db.prepare('PRAGMA application_id').get() as { application_id: number }
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()
      if (app.application_id !== APPLICATION_ID && (app.application_id !== 0 || tables.length > 0)) {
        throw new Error('用量账本文件不属于 Cogent')
      }
      const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      if (version < SCHEMA_VERSION) {
        // 派生表可重建；保留 timings（实时采样的首字耗时无法从 JSONL 回填）。
        this.db.exec(`
          DROP TABLE IF EXISTS session_active;
          DROP TABLE IF EXISTS session_skills;
          DROP TABLE IF EXISTS session_tools;
          DROP TABLE IF EXISTS session_prompts;
          DROP TABLE IF EXISTS requests;
          DROP TABLE IF EXISTS sessions;
        `)
      }
      this.db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION};
        PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS sessions(
          id TEXT PRIMARY KEY, revision TEXT NOT NULL, title TEXT NOT NULL,
          project_id TEXT, project_name TEXT, workspace_cwd TEXT,
          thinking_level TEXT, last_ts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS requests(
          session_id TEXT NOT NULL, entry_id TEXT NOT NULL, ts INTEGER NOT NULL,
          kind TEXT NOT NULL, provider TEXT, model TEXT, requested_model TEXT,
          input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
          cost_total REAL NOT NULL, cost_from_provider INTEGER NOT NULL, stop_reason TEXT,
          duration_ms INTEGER, prompt_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL,
          omitted INTEGER NOT NULL, project_id TEXT,
          PRIMARY KEY(session_id, entry_id)
        );
        CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
        CREATE TABLE IF NOT EXISTS timings(
          session_id TEXT NOT NULL, ts INTEGER NOT NULL, ttft_ms INTEGER NOT NULL,
          PRIMARY KEY(session_id, ts)
        );
        CREATE TABLE IF NOT EXISTS session_prompts(
          session_id TEXT NOT NULL, entry_id TEXT NOT NULL, ts INTEGER NOT NULL,
          provider TEXT, model TEXT, requested_model TEXT,
          PRIMARY KEY(session_id, entry_id)
        );
        CREATE INDEX IF NOT EXISTS session_prompts_ts ON session_prompts(ts);
        CREATE TABLE IF NOT EXISTS session_tools(
          session_id TEXT NOT NULL, ts INTEGER NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL,
          provider TEXT, model TEXT, requested_model TEXT
        );
        CREATE INDEX IF NOT EXISTS session_tools_ts ON session_tools(ts);
        CREATE TABLE IF NOT EXISTS session_skills(
          session_id TEXT NOT NULL, ts INTEGER NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL,
          provider TEXT, model TEXT, requested_model TEXT
        );
        CREATE INDEX IF NOT EXISTS session_skills_ts ON session_skills(ts);
        CREATE TABLE IF NOT EXISTS session_active(
          session_id TEXT NOT NULL, ts INTEGER NOT NULL, active_ms INTEGER NOT NULL,
          provider TEXT, model TEXT, requested_model TEXT
        );
        CREATE INDEX IF NOT EXISTS session_active_ts ON session_active(ts);`)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  private batch(operation: () => void): void {
    if (this.batching) { operation(); return }
    this.db.exec('BEGIN IMMEDIATE')
    this.batching = true
    try {
      operation()
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 事务已被 SQLite 结束 */ }
      throw error
    } finally {
      this.batching = false
    }
  }

  revision(id: string): string | undefined {
    return (this.db.prepare('SELECT revision FROM sessions WHERE id=?').get(id) as { revision: string } | undefined)?.revision
  }

  updateMeta(meta: UsageSessionMeta): void {
    this.db.prepare(
      `UPDATE sessions SET title=?, project_id=?, project_name=?, workspace_cwd=?
       WHERE id=? AND (title IS NOT ? OR project_id IS NOT ? OR project_name IS NOT ? OR workspace_cwd IS NOT ?)`
    ).run(
      meta.title, meta.projectId ?? null, meta.projectName ?? null, meta.workspaceCwd ?? null,
      meta.sessionId,
      meta.title, meta.projectId ?? null, meta.projectName ?? null, meta.workspaceCwd ?? null
    )
  }

  remove(id: string): void {
    this.batch(() => {
      this.db.prepare('DELETE FROM timings WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM session_active WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM session_skills WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM session_tools WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM session_prompts WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM requests WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM sessions WHERE id=?').run(id)
    })
  }

  sync(meta: UsageSessionMeta, revision: string, rows: readonly UsageRequestRow[]): void {
    const lastTs = rows.reduce((max, row) => Math.max(max, row.ts), 0)
    this.syncSession(meta, revision, {
      requests: [...rows],
      prompts: [],
      tools: [],
      skills: [],
      active: [],
      thinkingLevel: null,
      lastTs
    })
  }

  syncSession(meta: UsageSessionMeta, revision: string, data: ExtractedSessionUsage): void {
    this.batch(() => {
      this.db.prepare('DELETE FROM requests WHERE session_id=?').run(meta.sessionId)
      this.db.prepare('DELETE FROM session_prompts WHERE session_id=?').run(meta.sessionId)
      this.db.prepare('DELETE FROM session_tools WHERE session_id=?').run(meta.sessionId)
      this.db.prepare('DELETE FROM session_skills WHERE session_id=?').run(meta.sessionId)
      this.db.prepare('DELETE FROM session_active WHERE session_id=?').run(meta.sessionId)

      const insertReq = this.db.prepare(`INSERT INTO requests(
        session_id, entry_id, ts, kind, provider, model, requested_model, input, output, cache_read, cache_write,
        cost_total, cost_from_provider, stop_reason, duration_ms, prompt_tokens, context_window, omitted, project_id
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      for (const row of data.requests) {
        insertReq.run(
          meta.sessionId, row.entryId, row.ts, row.kind, row.provider, row.model, row.requestedModel ?? row.model,
          row.input, row.output, row.cacheRead, row.cacheWrite, row.cost, row.costFromProvider ? 1 : 0, row.stopReason,
          row.durationMs, row.promptTokens, row.contextWindow, row.omitted ? 1 : 0, meta.projectId ?? null
        )
      }

      const insertPrompt = this.db.prepare('INSERT INTO session_prompts(session_id, entry_id, ts, provider, model, requested_model) VALUES(?,?,?,?,?,?)')
      for (const p of data.prompts) {
        insertPrompt.run(meta.sessionId, p.entryId, p.ts, p.provider, p.model, p.requestedModel)
      }

      const insertTool = this.db.prepare('INSERT INTO session_tools(session_id, ts, name, count, provider, model, requested_model) VALUES(?,?,?,?,?,?,?)')
      for (const t of data.tools) {
        insertTool.run(meta.sessionId, t.ts, t.name, t.count, t.provider, t.model, t.requestedModel)
      }

      const insertSkill = this.db.prepare('INSERT INTO session_skills(session_id, ts, name, count, provider, model, requested_model) VALUES(?,?,?,?,?,?,?)')
      for (const s of data.skills) {
        insertSkill.run(meta.sessionId, s.ts, s.name, s.count, s.provider, s.model, s.requestedModel)
      }

      const insertActive = this.db.prepare('INSERT INTO session_active(session_id, ts, active_ms, provider, model, requested_model) VALUES(?,?,?,?,?,?)')
      for (const a of data.active) {
        insertActive.run(meta.sessionId, a.ts, a.activeMs, a.provider, a.model, a.requestedModel)
      }

      this.db.prepare(
        `INSERT INTO sessions(id, revision, title, project_id, project_name, workspace_cwd, thinking_level, last_ts)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           revision=excluded.revision,
           title=excluded.title,
           project_id=excluded.project_id,
           project_name=excluded.project_name,
           workspace_cwd=excluded.workspace_cwd,
           thinking_level=excluded.thinking_level,
           last_ts=excluded.last_ts`
      ).run(
        meta.sessionId, revision, meta.title,
        meta.projectId ?? null, meta.projectName ?? null, meta.workspaceCwd ?? null,
        data.thinkingLevel, data.lastTs
      )
    })
  }

  sessionMetaMap(): Map<string, SessionMetaRow> {
    const rows = this.db.prepare('SELECT id, title, project_id, project_name, workspace_cwd, thinking_level, last_ts FROM sessions').all() as Array<Record<string, unknown>>
    const map = new Map<string, SessionMetaRow>()
    for (const row of rows) {
      const id = String(row.id)
      map.set(id, {
        id,
        title: String(row.title),
        projectId: textOrNull(row.project_id),
        projectName: textOrNull(row.project_name),
        workspaceCwd: textOrNull(row.workspace_cwd),
        thinkingLevel: textOrNull(row.thinking_level),
        lastTs: Number(row.last_ts)
      })
    }
    return map
  }

  /** 范围内请求行（含标题/项目）；omitted 行由调用方决定是否保留。 */
  rowsBetween(from: number, to: number, filters: UsageFilters, includeOmitted: boolean): RequestDbRow[] {
    const { clause, params } = buildWhere('r', from, to, filters, includeOmitted ? [] : ['r.omitted = 0'])
    const rows = this.db.prepare(
      `SELECT r.*, s.title, s.project_id AS session_project_id, s.project_name, s.workspace_cwd, t.ttft_ms AS ttft
       FROM requests r
       JOIN sessions s ON s.id = r.session_id
       LEFT JOIN timings t ON t.session_id = r.session_id AND t.ts = r.ts
       WHERE ${clause}
       ORDER BY r.ts ASC`
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      entryId: String(row.entry_id),
      ts: Number(row.ts),
      kind: String(row.kind),
      provider: textOrNull(row.provider),
      model: textOrNull(row.model),
      requestedModel: textOrNull(row.requested_model),
      input: Number(row.input),
      output: Number(row.output),
      cacheRead: Number(row.cache_read),
      cacheWrite: Number(row.cache_write),
      cost: Number(row.cost_total),
      costFromProvider: Number(row.cost_from_provider) === 1,
      stopReason: textOrNull(row.stop_reason),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      promptTokens: Number(row.prompt_tokens),
      contextWindow: Number(row.context_window),
      omitted: Number(row.omitted) === 1,
      projectId: textOrNull(row.session_project_id),
      projectName: textOrNull(row.project_name),
      workspaceCwd: textOrNull(row.workspace_cwd),
      title: String(row.title),
      ttft: row.ttft === null ? null : Number(row.ttft)
    }))
  }

  promptsBetween(from: number, to: number, filters: UsageFilters): UsagePromptRow[] {
    const { clause, params } = buildWhere('p', from, to, filters)
    const rows = this.db.prepare(
      `SELECT p.session_id, p.entry_id, p.ts, p.provider, p.model, p.requested_model
       FROM session_prompts p
       JOIN sessions s ON s.id = p.session_id
       WHERE ${clause}
       ORDER BY p.ts ASC`
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      entryId: String(row.entry_id),
      ts: Number(row.ts),
      provider: textOrNull(row.provider),
      model: textOrNull(row.model),
      requestedModel: textOrNull(row.requested_model)
    }))
  }

  toolsBetween(from: number, to: number, filters: UsageFilters): UsageToolRow[] {
    const { clause, params } = buildWhere('t', from, to, filters)
    const rows = this.db.prepare(
      `SELECT t.session_id, t.ts, t.name, t.count, t.provider, t.model, t.requested_model
       FROM session_tools t
       JOIN sessions s ON s.id = t.session_id
       WHERE ${clause}`
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      ts: Number(row.ts),
      name: String(row.name),
      count: Number(row.count),
      provider: textOrNull(row.provider),
      model: textOrNull(row.model),
      requestedModel: textOrNull(row.requested_model)
    }))
  }

  skillsBetween(from: number, to: number, filters: UsageFilters): UsageSkillRow[] {
    const { clause, params } = buildWhere('sk', from, to, filters)
    const rows = this.db.prepare(
      `SELECT sk.session_id, sk.ts, sk.name, sk.count, sk.provider, sk.model, sk.requested_model
       FROM session_skills sk
       JOIN sessions s ON s.id = sk.session_id
       WHERE ${clause}`
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      ts: Number(row.ts),
      name: String(row.name),
      count: Number(row.count),
      provider: textOrNull(row.provider),
      model: textOrNull(row.model),
      requestedModel: textOrNull(row.requested_model)
    }))
  }

  activeBetween(from: number, to: number, filters: UsageFilters): UsageActiveRow[] {
    const { clause, params } = buildWhere('a', from, to, filters)
    const rows = this.db.prepare(
      `SELECT a.session_id, a.ts, a.active_ms, a.provider, a.model, a.requested_model
       FROM session_active a
       JOIN sessions s ON s.id = a.session_id
       WHERE ${clause}`
    ).all(...params) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      ts: Number(row.ts),
      activeMs: Number(row.active_ms),
      provider: textOrNull(row.provider),
      model: textOrNull(row.model),
      requestedModel: textOrNull(row.requested_model)
    }))
  }

  /** 首字耗时（按会话 + 请求时间戳）；事件侧随时可写，不依赖条目 id。 */
  recordTiming(sessionId: string, ts: number, ttftMs: number): void {
    this.db.prepare('INSERT OR REPLACE INTO timings(session_id, ts, ttft_ms) VALUES(?,?,?)')
      .run(sessionId, ts, Math.max(0, Math.round(ttftMs)))
  }

  /** 范围内有请求的会话数（只用于 first-run 进度提示）。 */
  sessionCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n)
  }

  sessionIds(): string[] {
    return (this.db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>).map((row) => row.id)
  }
}
