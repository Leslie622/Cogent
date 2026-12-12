/**
 * 主窗口系统材质（Windows Acrylic）的启用判定与 GPU 合成状态的就绪等待。
 *
 * Acrylic 由 DWM 按半透明合成窗口，前提是 Chromium 真的在用 GPU 合成。「硬件加速」
 * 设置只是用户意图：无显卡的虚拟机、未接显示适配器的远程桌面主机上开关虽为开，
 * Chromium 仍回落软件合成（gpu_compositing = disabled_software），此时垫材质、
 * body 透明会得到透明异常的窗口。故在系统版本与总开关之外再核对实际 GPU 合成状态。
 *
 * 状态不能启动即读：ready 时查到的是早于 GPU 就绪的缺省值，有独显的开发机同样先读到
 * disabled_software（见 docs/测试用例/多标签工作区.md）。读到 enabled 即可确认（缺省值不是
 * enabled）；读到其他值须等 GPU 进程回报完整信息、更新事件停歇后才可信。
 *
 * 纯逻辑与 electron 薄壳拆分，便于单元测试无需 mock electron（同 app-paths.ts）。
 * 判定结果只经 `--cogent-backdrop=1` 传给主窗口 preload，窗口创建后不再变更：
 * 运行中 GPU 合成因驱动故障降级为软件时不会自动撤材质，重启应用后按新状态判定。
 */
import type { App, Details } from 'electron'

export interface AcrylicEnvironment {
  platform: NodeJS.Platform
  osRelease: string
  /** 「Chrome 硬件加速」是否开启（用户意图，不等于实际在用 GPU） */
  hardwareAcceleration: boolean
}

/** 仅 Windows 11 22H2+（build ≥ 22621）且开启硬件加速时具备垫系统 Acrylic 的前置条件。 */
export function isAcrylicCandidate(environment: AcrylicEnvironment): boolean {
  if (!environment.hardwareAcceleration || environment.platform !== 'win32') return false
  const [major = 0, , build = 0] = environment.osRelease.split('.').map((part) => Number.parseInt(part, 10))
  return major > 10 || (major === 10 && build >= 22621)
}

/** 前置条件成立且 GPU 合成实际启用；Win10、macOS、Linux、关闭硬件加速与软件合成的环境均为 false。 */
export function supportsAcrylicBackdrop(environment: AcrylicEnvironment & { gpuCompositing: string | undefined }): boolean {
  return isAcrylicCandidate(environment) && environment.gpuCompositing === 'enabled'
}

export interface GpuCompositingSource {
  /** 当前 gpu_compositing；尚不可读时返回 undefined */
  read(): string | undefined
  /** GPU 进程回报完整信息后兑现；取不到时拒绝 */
  complete(): Promise<unknown>
  onGpuInfoUpdate(listener: () => void): () => void
  onGpuProcessGone(listener: () => void): () => void
}

export interface GpuCompositingTiming {
  /** GPU 进程回报完整信息后，留给尾随的 feature status 更新的时间 */
  afterCompleteMs: number
  /** 更新事件停歇多久后视为稳定 */
  quietMs: number
  /** 等待上限：GPU 进程起不来时不无限拖住主窗口创建 */
  maxMs: number
}

/**
 * 产品用的等待节奏。2026-12-11 在无显卡的 Windows 虚拟机实测（Electron 40.9.3）：
 * ready 后 60–80ms `getGPUInfo('complete')` 兑现，`gpu-info-update` 共 7 次、首末相隔约 160ms，
 * 且都不早于 ready —— 故等待从 ready 后发起不会漏事件，complete 之后再留 150ms 接住尾随更新。
 */
export const GPU_COMPOSITING_TIMING: GpuCompositingTiming = { afterCompleteMs: 150, quietMs: 600, maxMs: 1500 }

/**
 * 取可信的 GPU 合成状态：开始等待或任一次更新事件中读到 enabled 立即收口；否则依次在 GPU 进程
 * 回报完整信息（再等 afterCompleteMs）、更新事件停歇 quietMs、GPU 进程退出、超过 maxMs 时按当前值收口。
 */
export function awaitGpuCompositing(source: GpuCompositingSource, timing: GpuCompositingTiming): Promise<string | undefined> {
  return new Promise((resolve) => {
    const cleanups: (() => void)[] = []
    const timers = new Set<NodeJS.Timeout>()
    let quiet: NodeJS.Timeout | undefined
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      for (const cleanup of cleanups) cleanup()
      clearTimeout(quiet)
      for (const timer of timers) clearTimeout(timer)
      resolve(source.read())
    }
    const later = (delay: number): void => {
      timers.add(setTimeout(finish, delay))
    }
    cleanups.push(source.onGpuInfoUpdate(() => {
      if (source.read() === 'enabled') {
        finish()
        return
      }
      clearTimeout(quiet)
      quiet = setTimeout(finish, timing.quietMs)
    }))
    cleanups.push(source.onGpuProcessGone(finish))
    // GPU 信息早于本等待就绪的环境（启动慢时 ready 晚于首个更新事件）不必再等
    if (source.read() === 'enabled') {
      finish()
      return
    }
    source.complete().then(
      () => { if (!settled) later(timing.afterCompleteMs) },
      () => { /* 取不到完整信息时由 quiet / maxMs 兜底，不在此处收口 */ }
    )
    later(timing.maxMs)
  })
}

/** electron 薄壳：把 app 的 GPU 相关接口收窄成 awaitGpuCompositing 需要的形状。 */
export function appGpuCompositingSource(app: Pick<App, 'getGPUFeatureStatus' | 'getGPUInfo' | 'on' | 'off'>): GpuCompositingSource {
  return {
    read: () => app.getGPUFeatureStatus().gpu_compositing,
    complete: () => app.getGPUInfo('complete'),
    onGpuInfoUpdate: (listener) => {
      app.on('gpu-info-update', listener)
      return () => { app.off('gpu-info-update', listener) }
    },
    onGpuProcessGone: (listener) => {
      const handler = (_event: unknown, details: Details): void => {
        if (details.type === 'GPU') listener()
      }
      app.on('child-process-gone', handler)
      return () => { app.off('child-process-gone', handler) }
    }
  }
}
