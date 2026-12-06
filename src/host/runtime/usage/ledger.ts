/**
 * 用量账本（派生 SQLite，可重建）：单 worker 独占写。
 * 表：sessions（标题/项目/修订）、requests（每次请求一行）、timings（首字耗时，可选）。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { UsageFilters, UsageRequestRow } from '../../../protocol'

const APPLICATION_ID = 0x43475531

export interface UsageSessionMeta {
  sessionId: string
  title: string
  projectId?: string
}

interface RequestDbRow extends UsageRequestRow {
  projectId: string | null
  title: string
  ttft: number | null
}

export class UsageLedger {
  private db: DatabaseSync
  private batching = false
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    try {
      const app = this.db.prepare('PRAGMA application_id').get() as { application_id: number }
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()
      if (app.application_id !== APPLICATION_ID && (app.application_id !== 0 || tables.length > 0)) throw new Error('用量账本文件不属于 Cogent')
      this.db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, revision TEXT NOT NULL, title TEXT NOT NULL, project_id TEXT);
        CREATE TABLE IF NOT EXISTS requests(
          session_id TEXT NOT NULL, entry_id TEXT NOT NULL, ts INTEGER NOT NULL,
          kind TEXT NOT NULL, provider TEXT, model TEXT,
          input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
          cost_total REAL NOT NULL, cost_from_provider INTEGER NOT NULL, stop_reason TEXT,
          duration_ms INTEGER, prompt_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL,
          omitted INTEGER NOT NULL, project_id TEXT,
          PRIMARY KEY(session_id, entry_id)
        );
        CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
        CREATE TABLE IF NOT EXISTS timings(session_id TEXT NOT NULL, ts INTEGER NOT NULL, ttft_ms INTEGER NOT NULL, PRIMARY KEY(session_id, ts));`)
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

  remove(id: string): void {
    this.batch(() => {
      this.db.prepare('DELETE FROM timings WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM requests WHERE session_id=?').run(id)
      this.db.prepare('DELETE FROM sessions WHERE id=?').run(id)
    })
  }

  sync(meta: UsageSessionMeta, revision: string, rows: readonly UsageRequestRow[]): void {
    this.batch(() => {
      this.db.prepare('DELETE FROM requests WHERE session_id=?').run(meta.sessionId)
      const insert = this.db.prepare(`INSERT INTO requests(
        session_id, entry_id, ts, kind, provider, model, input, output, cache_read, cache_write,
        cost_total, cost_from_provider, stop_reason, duration_ms, prompt_tokens, context_window, omitted, project_id
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      for (const row of rows) {
        insert.run(
          meta.sessionId, row.entryId, row.ts, row.kind, row.provider, row.model, row.input, row.output,
          row.cacheRead, row.cacheWrite, row.cost, row.costFromProvider ? 1 : 0, row.stopReason,
          row.durationMs, row.promptTokens, row.contextWindow, row.omitted ? 1 : 0, meta.projectId ?? null
        )
      }
      this.db.prepare('INSERT INTO sessions(id, revision, title, project_id) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,title=excluded.title,project_id=excluded.project_id')
        .run(meta.sessionId, revision, meta.title, meta.projectId ?? null)
    })
  }

  /** 范围内请求行（含标题/项目）；omitted 行由调用方决定是否保留。 */
  rowsBetween(from: number, to: number, filters: UsageFilters, includeOmitted: boolean): RequestDbRow[] {
    const where = ['r.ts >= ?', 'r.ts <= ?']
    const params: Array<string | number> = [from, to]
    if (filters.provider !== undefined) { where.push('r.provider = ?'); params.push(filters.provider) }
    if (filters.model !== undefined) { where.push('r.model = ?'); params.push(filters.model) }
    if (filters.projectId !== undefined) { where.push('r.project_id = ?'); params.push(filters.projectId) }
    if (!includeOmitted) where.push('r.omitted = 0')
    const rows = this.db.prepare(`SELECT r.*, s.title, t.ttft_ms AS ttft FROM requests r JOIN sessions s ON s.id = r.session_id LEFT JOIN timings t ON t.session_id = r.session_id AND t.ts = r.ts WHERE ${where.join(' AND ')} ORDER BY r.ts ASC`).all(...params) as Array<Record<string, unknown>>
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      entryId: String(row.entry_id),
      ts: Number(row.ts),
      kind: String(row.kind),
      provider: text(row.provider),
      model: text(row.model),
      input: Number(row.input),
      output: Number(row.output),
      cacheRead: Number(row.cache_read),
      cacheWrite: Number(row.cache_write),
      cost: Number(row.cost_total),
      costFromProvider: Number(row.cost_from_provider) === 1,
      stopReason: text(row.stop_reason),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      promptTokens: Number(row.prompt_tokens),
      contextWindow: Number(row.context_window),
      omitted: Number(row.omitted) === 1,
      projectId: text(row.project_id),
      title: String(row.title),
      ttft: row.ttft === null ? null : Number(row.ttft)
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
