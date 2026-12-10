/**
 * 上下文数据取数：打开时拉一次；视图开着期间 context.updated / compaction.completed /
 * run.completed 到达后 300ms 节流重取（历史快照 at 不自动刷新）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SessionContextResult } from '@/env.d'
import { onEngineEvent } from '@/lib/engine-events'

interface State {
  data: SessionContextResult | null
  loading: boolean
  error: string | null
}

export function useContextOverview(sessionId: string | null, enabled: boolean, at: string | null) {
  const [state, setState] = useState<State>({ data: null, loading: false, error: null })
  const generation = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cache = useRef(new Map<string, SessionContextResult>())
  const lastSession = useRef<string | null>(null)

  const load = useCallback(async () => {
    if (sessionId === null) return
    const mine = ++generation.current
    const key = `${sessionId}\u0000${at ?? ''}`
    setState((current) => ({ ...current, loading: true, error: null }))
    try {
      const data = await window.cogent.engineRequest('session.context', {
        sessionId,
        ...(at !== null ? { at } : {})
      })
      if (mine === generation.current) {
        cache.current.set(key, data)
        setState({ data, loading: false, error: null })
      }
    } catch (error) {
      if (mine === generation.current) {
        setState((current) => ({ data: current.data, loading: false, error: error instanceof Error ? error.message : String(error) }))
      }
    }
  }, [sessionId, at])

  // 同一会话重开/切历史快照保留上次画面并后台刷新，避免每次点击都闪骨架；
  // 只有换会话且没有缓存时才清空。按 sessionId + at 缓存，回看过的快照即时呈现。
  useLayoutEffect(() => {
    if (!enabled || sessionId === null) return
    const key = `${sessionId}\u0000${at ?? ''}`
    if (lastSession.current !== sessionId) {
      lastSession.current = sessionId
      setState({ data: cache.current.get(key) ?? null, loading: true, error: null })
    } else {
      const cached = cache.current.get(key)
      setState((current) => ({ data: cached ?? current.data, loading: true, error: null }))
    }
    void load()
  }, [enabled, sessionId, at, load])

  useEffect(() => {
    if (!enabled || sessionId === null || at !== null) return
    return onEngineEvent((event) => {
      if (event.method !== 'context.updated' && event.method !== 'compaction.completed' && event.method !== 'run.completed' && event.method !== 'session.selectionApplied') return
      if ('sessionId' in event.params && event.params.sessionId !== sessionId) return
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = null
        void load()
      }, 300)
    })
  }, [enabled, sessionId, at, load])

  useEffect(() => () => {
    generation.current += 1
    if (timer.current !== null) clearTimeout(timer.current)
  }, [])

  return { ...state, reload: load }
}
