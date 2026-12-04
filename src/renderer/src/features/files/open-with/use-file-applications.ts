/** 打开方式查询：文件标签激活时预取（同 zcode 在目标变化时查询），菜单打开复用结果。
 *  查询失败才在下次打开菜单时重试；成功结果（含空列表）跟当前租约走，切换文件即失效。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FileApplicationInfo } from '@shared/file-view-methods'

interface State {
  key: string
  apps: FileApplicationInfo[]
  loading: boolean
  failed: boolean
}

const EMPTY: FileApplicationInfo[] = []

export function useFileApplications(leaseId: string | null): {
  apps: FileApplicationInfo[]
  loading: boolean
  refresh: () => void
} {
  const key = leaseId ?? ''
  const request = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [state, setState] = useState<State>({ key: '', apps: EMPTY, loading: false, failed: false })
  const load = useCallback(() => {
    if (leaseId === null) return
    const id = ++request.current
    // 重试时保留已有结果，避免菜单项闪回为空。
    setState(previous => ({ key, apps: previous.key === key ? previous.apps : EMPTY, loading: true, failed: false }))
    void window.cogent.fileViewsRequest('fileViews.openWithApps', { leaseId }).then(
      (result) => {
        if (request.current !== id) return
        // 旧壳可能回不含 apps 的结果：按无关联处理，不能把 undefined 传进菜单。
        setState({ key, apps: Array.isArray(result.apps) ? result.apps : EMPTY, loading: false, failed: false })
      },
      () => { if (request.current === id) setState({ key, apps: EMPTY, loading: false, failed: true }) }
    )
  }, [key, leaseId])

  useEffect(() => {
    if (leaseId === null) {
      request.current += 1
      setState({ key: '', apps: EMPTY, loading: false, failed: false })
      return
    }
    // 快速切换标签时不为此起一串 PowerShell：稍后再查，切走即取消。
    timer.current = setTimeout(load, 150)
    return () => {
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = null
      request.current += 1
    }
  }, [leaseId, load])

  const current = state.key === key
  return {
    apps: current ? state.apps : EMPTY,
    loading: current && state.loading,
    // 仅在上一次失败后重查：成功（包括系统确实没有关联）不因打开菜单反复打 PowerShell。
    refresh: () => {
      if (current && (state.loading || !state.failed)) return
      // 菜单打开时用户已在等结果：取消防抖，立即查询。
      if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
      load()
    }
  }
}
