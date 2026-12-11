/**
 * 系统材质（Acrylic）启用判定与 GPU 合成状态就绪等待的回归（纯逻辑，无需 mock Electron）。
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GPU_COMPOSITING_TIMING,
  appGpuCompositingSource,
  awaitGpuCompositing,
  isAcrylicCandidate,
  supportsAcrylicBackdrop,
  type GpuCompositingSource
} from '../../../src/electron/main/window-backdrop'

const WINDOWS_11 = '10.0.22631'
const windows = { platform: 'win32' as const, osRelease: WINDOWS_11, hardwareAcceleration: true }

describe('系统材质前置条件', () => {
  it('仅 Windows 11 22H2+ 且开启硬件加速时成立', () => {
    expect(isAcrylicCandidate(windows)).toBe(true)
    expect(isAcrylicCandidate({ ...windows, osRelease: '10.0.22621' })).toBe(true)
    expect(isAcrylicCandidate({ ...windows, osRelease: '11.0.1' })).toBe(true)
    expect(isAcrylicCandidate({ ...windows, osRelease: '10.0.22620' })).toBe(false)
    expect(isAcrylicCandidate({ ...windows, osRelease: '10.0.19045' })).toBe(false)
    expect(isAcrylicCandidate({ ...windows, hardwareAcceleration: false })).toBe(false)
    expect(isAcrylicCandidate({ ...windows, platform: 'darwin' })).toBe(false)
    expect(isAcrylicCandidate({ ...windows, platform: 'linux' })).toBe(false)
  })

  it('前置条件成立还要 GPU 合成实际启用：软件合成、关闭与尚未读到均不垫材质', () => {
    expect(supportsAcrylicBackdrop({ ...windows, gpuCompositing: 'enabled' })).toBe(true)
    expect(supportsAcrylicBackdrop({ ...windows, gpuCompositing: 'disabled_software' })).toBe(false)
    expect(supportsAcrylicBackdrop({ ...windows, gpuCompositing: 'disabled_off' })).toBe(false)
    expect(supportsAcrylicBackdrop({ ...windows, gpuCompositing: undefined })).toBe(false)
    // 硬件加速开关关闭时 Chromium 不会报 enabled；即便读到也不能越过总开关
    expect(supportsAcrylicBackdrop({ ...windows, hardwareAcceleration: false, gpuCompositing: 'enabled' })).toBe(false)
    expect(supportsAcrylicBackdrop({ ...windows, platform: 'linux', gpuCompositing: 'enabled' })).toBe(false)
  })
})

/** 可控的完整信息回包：由用例决定何时兑现或拒绝。 */
function deferred() {
  let resolve!: (value: undefined) => void
  let reject!: (error: Error) => void
  const promise = new Promise<undefined>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function fakeSource(initial: string | undefined) {
  const updates: (() => void)[] = []
  const gone: (() => void)[] = []
  let status = initial
  let completeRequests = 0
  const complete = deferred()
  const source: GpuCompositingSource = {
    read: () => status,
    complete: () => {
      completeRequests += 1
      return complete.promise
    },
    onGpuInfoUpdate: (listener) => {
      updates.push(listener)
      return () => { updates.splice(updates.indexOf(listener), 1) }
    },
    onGpuProcessGone: (listener) => {
      gone.push(listener)
      return () => { gone.splice(gone.indexOf(listener), 1) }
    }
  }
  return {
    source,
    update: (next: string) => {
      status = next
      for (const listener of [...updates]) listener()
    },
    gpuGone: () => { for (const listener of [...gone]) listener() },
    completeNow: () => complete.resolve(undefined),
    failComplete: () => complete.reject(new Error('complete 不可用')),
    completeRequests: () => completeRequests,
    listeners: () => updates.length + gone.length
  }
}

const TIMING = { afterCompleteMs: 150, quietMs: 600, maxMs: 1500 }

/** 记录 Promise 是否已收口，便于断言「此刻还没结束」。 */
function track(promise: Promise<string | undefined>) {
  const state = { settled: false, value: undefined as string | undefined }
  void promise.then((value) => {
    state.settled = true
    state.value = value
  })
  return state
}

describe('GPU 合成状态的就绪等待', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('开始等待时已是 enabled 则立即收口，不请求完整信息（启动慢时 ready 晚于首个更新事件）', async () => {
    const fake = fakeSource('enabled')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    await vi.advanceTimersByTimeAsync(0)
    expect(state).toMatchObject({ settled: true, value: 'enabled' })
    expect(fake.completeRequests()).toBe(0)
    expect(fake.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('任一次读到 enabled 立即收口，不等 GPU 进程回报完整信息', async () => {
    const fake = fakeSource('disabled_software')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    await vi.advanceTimersByTimeAsync(0)
    expect(state.settled).toBe(false)
    fake.update('enabled')
    await vi.advanceTimersByTimeAsync(0)
    expect(state).toMatchObject({ settled: true, value: 'enabled' })
    expect(fake.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('软件合成：GPU 进程回报完整信息后再留出尾随更新窗口才判定', async () => {
    const fake = fakeSource('disabled_software')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    fake.update('disabled_software')
    fake.completeNow()
    await vi.advanceTimersByTimeAsync(TIMING.afterCompleteMs - 1)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state).toMatchObject({ settled: true, value: 'disabled_software' })
  })

  it('完整信息之后尾随的更新把状态翻成 enabled 时立即按 enabled 收口', async () => {
    const fake = fakeSource('disabled_software')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    fake.update('disabled_software')
    fake.completeNow()
    await vi.advanceTimersByTimeAsync(100)
    fake.update('enabled')
    await vi.advanceTimersByTimeAsync(0)
    expect(state).toMatchObject({ settled: true, value: 'enabled' })
  })

  it('取不到完整信息：更新事件停歇满 quietMs 才判定，新事件重新计时', async () => {
    const fake = fakeSource('disabled_software')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    fake.update('disabled_software')
    await vi.advanceTimersByTimeAsync(500)
    fake.update('disabled_software')
    await vi.advanceTimersByTimeAsync(TIMING.quietMs - 1)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state).toMatchObject({ settled: true, value: 'disabled_software' })
  })

  it('GPU 进程始终不回报也不更新：到 maxMs 按当前读到的值收口，不无限等待', async () => {
    const fake = fakeSource(undefined)
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    await vi.advanceTimersByTimeAsync(TIMING.maxMs - 1)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state).toMatchObject({ settled: true, value: undefined })
    expect(fake.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('GPU 进程退出立即收口，此时不可能是硬件合成', async () => {
    const fake = fakeSource('disabled_software')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    fake.gpuGone()
    await vi.advanceTimersByTimeAsync(0)
    expect(state).toMatchObject({ settled: true, value: 'disabled_software' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('完整信息请求被拒绝时由 quiet / maxMs 兜底，不产生未处理拒绝', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const fake = fakeSource('disabled_software')
      const state = track(awaitGpuCompositing(fake.source, TIMING))
      fake.failComplete()
      fake.update('disabled_software')
      await vi.advanceTimersByTimeAsync(TIMING.quietMs)
      expect(state).toMatchObject({ settled: true, value: 'disabled_software' })
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('收口后不残留监听与定时器，迟到的完整信息与更新不再改变结果', async () => {
    const fake = fakeSource('disabled_software')
    const state = track(awaitGpuCompositing(fake.source, TIMING))
    await vi.advanceTimersByTimeAsync(TIMING.maxMs)
    expect(state.value).toBe('disabled_software')
    fake.completeNow()
    fake.update('enabled')
    fake.gpuGone()
    await vi.advanceTimersByTimeAsync(TIMING.maxMs * 2)
    expect(state).toMatchObject({ settled: true, value: 'disabled_software' })
    expect(fake.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('产品节奏：完整信息后的窗口短于事件停歇与总上限', () => {
    expect(GPU_COMPOSITING_TIMING.afterCompleteMs).toBeLessThan(GPU_COMPOSITING_TIMING.quietMs)
    expect(GPU_COMPOSITING_TIMING.quietMs).toBeLessThanOrEqual(GPU_COMPOSITING_TIMING.maxMs)
  })
})

describe('electron 薄壳 appGpuCompositingSource', () => {
  function fakeApp(status: string) {
    const emitter = new EventEmitter()
    const getGPUInfo = vi.fn(() => new Promise<unknown>(() => {}))
    const app = {
      getGPUFeatureStatus: () => ({ gpu_compositing: status }),
      getGPUInfo,
      on: emitter.on.bind(emitter),
      off: emitter.off.bind(emitter)
    }
    return { app, emitter, getGPUInfo }
  }
  const cast = (app: ReturnType<typeof fakeApp>['app']) =>
    app as unknown as Parameters<typeof appGpuCompositingSource>[0]

  it('读取 gpu_compositing，完整信息走 getGPUInfo("complete")', () => {
    const { app, getGPUInfo } = fakeApp('enabled')
    const source = appGpuCompositingSource(cast(app))
    expect(source.read()).toBe('enabled')
    void source.complete()
    expect(getGPUInfo).toHaveBeenCalledWith('complete')
  })

  it('GPU 信息更新原样转给监听者，取消订阅后不再收到', () => {
    const { app, emitter } = fakeApp('disabled_software')
    const source = appGpuCompositingSource(cast(app))
    const listener = vi.fn()
    const off = source.onGpuInfoUpdate(listener)
    emitter.emit('gpu-info-update')
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    emitter.emit('gpu-info-update')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(emitter.listenerCount('gpu-info-update')).toBe(0)
  })

  it('子进程退出只在类型为 GPU 时通知，其他类型忽略', () => {
    const { app, emitter } = fakeApp('disabled_software')
    const source = appGpuCompositingSource(cast(app))
    const listener = vi.fn()
    const off = source.onGpuProcessGone(listener)
    emitter.emit('child-process-gone', {}, { type: 'Utility', reason: 'clean-exit', exitCode: 0 })
    emitter.emit('child-process-gone', {}, { type: 'Renderer', reason: 'crashed', exitCode: 1 })
    expect(listener).not.toHaveBeenCalled()
    emitter.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    expect(emitter.listenerCount('child-process-gone')).toBe(0)
  })
})
