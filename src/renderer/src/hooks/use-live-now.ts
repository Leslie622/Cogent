/**
 * 对话里活计时的共用挂钟：工作行（run-trace.tsx）与子智能体的行、卡、交付头、状态条都从这里取 `now`，
 * 避免渲染期直接调用 `Date.now()`，也避免各处各写一份计时器、走字不一致。
 * 仅在 `active` 为真时按 100ms（10Hz）刷新，配合 `liveDurationPrecision` 最多展示到 0.1 秒；
 * 隐藏标签页时暂停定时器，切回可见或获焦立即对齐。
 */
import { useEffect, useState } from 'react'

/** 活计时固定按 100ms（10Hz）步进，既让 0.1 秒与整秒边界准时跳字，又避免 20ms（50Hz）高频重绘过快跳动 */
const LIVE_STEP_MS = 100

export function useLiveNow(active: boolean): number {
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
        timer = window.setInterval(() => setNow(Date.now()), LIVE_STEP_MS)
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
  }, [active])

  return now
}
