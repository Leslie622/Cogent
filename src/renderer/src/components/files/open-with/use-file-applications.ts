/** 打开方式查询：文件标签激活时预取（同 zcode 在目标变化时查询），菜单打开复用结果。
 *  查询失败才在下次打开菜单时重试；成功结果（含空列表）跟当前租约走，切换文件即失效。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FileApplicationInfo } from '@shared/file-view-methods'

interface State {
  key: string
  apps: FileApplicationInfo[]
  status: 'idle' | 'loading' | 'ready' | 'failed'
}

const EMPTY: FileApplicationInfo[] = []

/** immediate：已知用户正在等结果（如刚展开的按需菜单）时跳过切目标防抖，租约就绪即查询。 */
export function useFileApplications(leaseId: string | null, active = true, immediate = false): {
  apps: FileApplicationInfo[]
  loading: boolean
  refresh: () => void
} {
  const key = leaseId ?? ''
  const request = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [state, setState] = useState<State>({ key: '', apps: EMPTY, status: 'idle' })
  const stateRef = useRef(state)
  stateRef.current = state

  const load = useCallback(() => {
    if (leaseId === null) return
    const id = ++request.current
    // 重试时保留已有结果，避免菜单项闪回为空。
    setState(previous => ({ key, apps: previous.key === key ? previous.apps : EMPTY, status: 'loading' }))
    void window.cogent.fileViewsRequest('fileViews.openWithApps', { leaseId }).then(
      (result) => {
        if (request.current !== id) return
        // 旧壳可能回不含 apps 的结果：按无关联处理，不能把 undefined 传进菜单。
        setState({ key, apps: Array.isArray(result.apps) ? result.apps : EMPTY, status: 'ready' })
      },
      () => { if (request.current === id) setState({ key, apps: EMPTY, status: 'failed' }) }
    )
  }, [key, leaseId])

  useEffect(() => {
    if (leaseId === null) {
      request.current += 1
      setState({ key: '', apps: EMPTY, status: 'idle' })
      return
    }
    if (!active) {
      if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
      // 仅中断未落定的在途请求；同一租约已成功拿到的关联保留，切回标签不再重复拉起 PowerShell。
      if (stateRef.current.key !== key || stateRef.current.status === 'loading') {
        request.current += 1
        setState(previous => previous.key === key && previous.status === 'loading' ? { key, apps: previous.apps, status: 'idle' } : previous)
      }
      return
    }
    if (stateRef.current.key === key && stateRef.current.status !== 'idle') return
    // 快速切换标签时不为此起一串 PowerShell：稍后再查，切走即取消。
    if (immediate) {
      load()
      return () => { if (stateRef.current.key !== key || stateRef.current.status === 'loading') request.current += 1 }
    }
    timer.current = setTimeout(load, 150)
    return () => {
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = null
      if (stateRef.current.key !== key || stateRef.current.status === 'loading') request.current += 1
    }
  }, [leaseId, active, key, load, immediate])

  const current = state.key === key
  return {
    apps: current ? state.apps : EMPTY,
    loading: current && state.status === 'loading',
    // 仅在尚未完成或上一次失败后重查：成功（包括系统确实没有关联）不因切换/重开菜单反复打 PowerShell。
    refresh: () => {
      if (current && (state.status === 'loading' || state.status === 'ready')) return
      // 菜单打开时用户已在等结果：取消防抖，立即查询。
      if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
      load()
    }
  }
}
