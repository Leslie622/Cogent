/**
 * 对话里活计时的共用挂钟：工作行（run-trace.tsx）与子智能体的行、卡、交付头、状态条都从这里取 `now`，
 * 避免渲染期直接调用 `Date.now()`，也避免各处各写一份计时器、走字不一致。
 * 仅在 `active` 为真时刷新，步长随小数精度（liveStepMs）；隐藏标签页时暂停定时器，切回可见或获焦立即对齐。
 */
import { useEffect, useState } from 'react'
import { useAppearanceStore } from '@/stores/appearance'
import type { DurationPrecision } from '@/lib/format-duration'

/**
 * 步长不能比读数的刻度粗：粗了末位数字就只剩定时器相位可变，看上去是死的
 * （2026-12-07「百分位不走」排障定论：100ms 步长下 2 位小数的读数每次恰跳 0.10，百分位整段不动）。
 * 2 位小数按 20ms —— 刻度 10ms 细于屏幕一帧（约 16ms），再快也画不出来；
 * 1 位小数与整秒按 100ms —— 1 位小数的刻度正是 100ms；整秒本可 1s，但定时器相位会让秒界
 * 恒定迟到，100ms 让秒界准时（工作行 2026-11-11 的结论，各处一视同仁）。
 */
function liveStepMs(precision: DurationPrecision): number {
  return precision >= 2 ? 20 : 100
}

export function useLiveNow(active: boolean): number {
  const precision = useAppearanceStore((state) => state.durationPrecision)
  const stepMs = liveStepMs(precision)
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
