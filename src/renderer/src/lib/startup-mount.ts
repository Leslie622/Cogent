/** 首帧机会与有界启动兜底竞争一次提交，隐藏 WebContents 不依赖动画帧。 */
export interface MountScheduler {
  hidden: boolean
  requestFrame(callback: () => void): number
  cancelFrame(id: number): void
  setTimer(callback: () => void, delay: number): number
  clearTimer(id: number): void
}
export function scheduleStartupMount(mount: () => void, scheduler: MountScheduler): () => void {
  let finished = false
  let second: number | undefined
  const cleanup = (): void => {
    scheduler.cancelFrame(first)
    if (second !== undefined) scheduler.cancelFrame(second)
    scheduler.clearTimer(timer)
  }
  const commit = (): void => {
    if (finished) return
    finished = true
    cleanup()
    mount()
  }
  const timer = scheduler.setTimer(commit, scheduler.hidden ? 0 : 100)
  const first = scheduler.requestFrame(() => { if (!finished) second = scheduler.requestFrame(commit) })
  return () => { finished = true; cleanup() }
}
