/** 纯图形文件加载占位（方案 A）：垂直居中展示文件类型图标并沿 SVG 轮廓做 GPU 合成斜向扫光，不输出任何可见文案。
 *  前 180ms 保持不可见以消除快文件闪现；同标签同文件多阶段接力时续接原计时与扫光相位，不中途闪断。 */
import { useEffect, useState, type CSSProperties } from 'react'
import { cn } from 'cn'

export const FILE_LOADING_DELAY_MS = 180
const LOADING_HANDOFF_MS = 80
const LOADING_CYCLE_MS = 2000

interface LoadingSession {
  startedAt: number
  activeCount: number
  endedAt: number
}

const loadingSessions = new Map<string, LoadingSession>()

function sessionKey(scopeKey: string | undefined, path: string | undefined): string | null {
  if (scopeKey === undefined || scopeKey === '') return null
  const raw = (path ?? '').replaceAll('\\', '/')
  const base = raw.slice(raw.lastIndexOf('/') + 1).toLowerCase()
  return `${scopeKey}\0${base}`
}

/** 读取同标签同文件当前加载已持续时长（供 OfficeFrame 跨 iframe 透传给沙箱文档续接相位）。 */
export function readFileLoadingElapsed(scopeKey: string | undefined, path: string | undefined): number | undefined {
  const key = sessionKey(scopeKey, path)
  if (key === null) return undefined
  const entry = loadingSessions.get(key)
  if (entry === undefined) return undefined
  const now = performance.now()
  if (entry.activeCount === 0 && now - entry.endedAt > LOADING_HANDOFF_MS) return undefined
  return Math.max(0, Math.round(now - entry.startedAt))
}

/** 仅用于单测在用例间重置共享计时表。 */
export function resetFileLoadingClock(): void {
  loadingSessions.clear()
}

function resolveTiming(key: string | null, initialElapsedMs: number | undefined): { startedAt: number; delayMs: number; phaseMs: number } {
  const now = performance.now()
  if (initialElapsedMs !== undefined && Number.isFinite(initialElapsedMs) && initialElapsedMs >= 0) {
    const elapsed = Math.round(initialElapsedMs)
    return {
      startedAt: now - elapsed,
      delayMs: Math.max(0, FILE_LOADING_DELAY_MS - elapsed),
      phaseMs: -(elapsed % LOADING_CYCLE_MS)
    }
  }
  if (key !== null) {
    const existing = loadingSessions.get(key)
    const continuing = existing !== undefined && (existing.activeCount > 0 || now - existing.endedAt <= LOADING_HANDOFF_MS)
    if (continuing) {
      const elapsed = Math.max(0, Math.round(now - existing.startedAt))
      return {
        startedAt: existing.startedAt,
        delayMs: Math.max(0, FILE_LOADING_DELAY_MS - elapsed),
        phaseMs: -(elapsed % LOADING_CYCLE_MS)
      }
    }
  }
  return { startedAt: now, delayMs: FILE_LOADING_DELAY_MS, phaseMs: 0 }
}

export interface FileLoadingIconProps {
  lightSrc: string
  darkSrc?: string
  label: string
  iconName?: string
  path?: string
  scopeKey?: string
  initialElapsedMs?: number
  className?: string
}

export function FileLoadingIcon({ lightSrc, darkSrc, label, iconName, path, scopeKey, initialElapsedMs, className }: FileLoadingIconProps) {
  const key = sessionKey(scopeKey, path)
  const [timing] = useState(() => resolveTiming(key, initialElapsedMs))

  useEffect(() => {
    if (key === null) return
    const now = performance.now()
    let entry = loadingSessions.get(key)
    if (entry === undefined || (entry.activeCount === 0 && now - entry.endedAt > LOADING_HANDOFF_MS)) {
      entry = { startedAt: timing.startedAt, activeCount: 0, endedAt: 0 }
      loadingSessions.set(key, entry)
    }
    entry.activeCount += 1
    if (loadingSessions.size > 64) {
      for (const [entryKey, value] of loadingSessions) {
        if (value.activeCount === 0 && now - value.endedAt > 10_000) loadingSessions.delete(entryKey)
      }
    }
    return () => {
      const current = loadingSessions.get(key)
      if (current === undefined) return
      current.activeCount = Math.max(0, current.activeCount - 1)
      if (current.activeCount === 0) current.endedAt = performance.now()
    }
  }, [key, timing.startedAt])

  const containerStyle = timing.delayMs > 0
    ? ({ '--file-loading-delay': `${timing.delayMs}ms` } as CSSProperties)
    : undefined

  const iconStyle = {
    '--file-loading-icon-light': `url("${lightSrc}")`,
    '--file-loading-icon-dark': `url("${darkSrc ?? lightSrc}")`,
    ...(timing.phaseMs !== 0 ? { '--file-loading-phase': `${timing.phaseMs}ms` } : {})
  } as CSSProperties

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      data-file-loading=""
      data-file-icon={iconName}
      data-file-loading-delay={timing.delayMs}
      style={containerStyle}
      className={cn('flex items-center justify-center p-6 select-none', timing.delayMs > 0 && 'file-loading-delayed', className)}
    >
      <span aria-hidden="true" className="file-loading-icon" style={iconStyle}>
        <span className="file-loading-base" />
        <span className="file-loading-mask">
          <span className="file-loading-sheen" />
        </span>
      </span>
    </div>
  )
}
