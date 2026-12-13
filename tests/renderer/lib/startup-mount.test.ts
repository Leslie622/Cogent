/** 隐藏态没有 rAF 时仍挂载；动画帧与兜底竞争只能提交一次。 */
import { expect, it, vi } from 'vitest'
import { scheduleStartupMount, type MountScheduler } from '@/lib/startup-mount'

function fixture(hidden = false) {
  let next = 0
  const frames = new Map<number, () => void>()
  const timers = new Map<number, { callback: () => void; delay: number }>()
  const scheduler: MountScheduler = {
    hidden,
    requestFrame(callback) { const id = ++next; frames.set(id, callback); return id },
    cancelFrame(id) { frames.delete(id) },
    setTimer(callback, delay) { const id = ++next; timers.set(id, { callback, delay }); return id },
    clearTimer(id) { timers.delete(id) }
  }
  return { scheduler, frames, timers }
}
it('隐藏预加载不等待首帧，定时提交后取消全部帧', () => {
  const { scheduler, frames, timers } = fixture(true)
  const mount = vi.fn()
  scheduleStartupMount(mount, scheduler)
  const timer = [...timers.values()][0]
  expect(timer.delay).toBe(0)
  timer.callback()
  expect(mount).toHaveBeenCalledOnce()
  expect(frames.size).toBe(0)
  expect(timers.size).toBe(0)
})
it('可见窗先给双帧机会，完成后迟到兜底不能重复挂载', () => {
  const { scheduler, frames, timers } = fixture()
  const mount = vi.fn()
  scheduleStartupMount(mount, scheduler)
  const lateTimer = [...timers.values()][0].callback
  const first = [...frames.values()][0]; frames.clear(); first()
  expect(mount).not.toHaveBeenCalled()
  const second = [...frames.values()][0]; frames.clear(); second()
  lateTimer()
  expect(mount).toHaveBeenCalledOnce()
})
it('表面可见但合成停滞时仍在预算内挂载，迟到帧不重入', () => {
  const { scheduler, frames, timers } = fixture()
  const mount = vi.fn()
  scheduleStartupMount(mount, scheduler)
  const lateFrame = [...frames.values()][0]
  const timer = [...timers.values()][0]
  expect(timer.delay).toBe(100)
  timer.callback(); lateFrame()
  expect(frames.size).toBe(0)
  expect(mount).toHaveBeenCalledOnce()
})
it('热替换撤销尚未提交的挂载', () => {
  const { scheduler, timers } = fixture()
  const mount = vi.fn()
  const cancel = scheduleStartupMount(mount, scheduler)
  const late = [...timers.values()][0].callback
  cancel(); late()
  expect(mount).not.toHaveBeenCalled()
})
