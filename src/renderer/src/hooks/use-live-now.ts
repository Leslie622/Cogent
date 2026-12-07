/**
 * 仅在 `active` 为真时刷新挂钟时间戳，避免渲染期直接调用 `Date.now()`。
 * 带小数精度（durationPrecision > 0）时与 RunTrace 工作行一致按 100ms 刷新，
 * 避免 0.01s 读数每秒跳一拍导致「卡住」错觉；隐藏标签页时暂停定时器，切回可见或获焦立即对齐。
 */
import { useEffect, useState } from 'react'
import { useAppearanceStore } from '@/stores/appearance'

export function useLiveNow(active: boolean, intervalMs?: number): number {
  const precision = useAppearanceStore((state) => state.durationPrecision)
  const stepMs = intervalMs ?? (precision > 0 ? 100 : 1000)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    let timer: number | undefined
    const refresh = (): void => {
      if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
      if (!document.hidden) {
        setNow(Date.now())
        timer = window.setInterval(() => setNow(Date.now()), stepMs)
      }
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      if (timer !== undefined) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [active, stepMs])

  return now
}
