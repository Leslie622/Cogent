/** IM3 浏览器设置与页面预览墙开合态（单订阅源，供顶部栏按钮、设置页与 /im 命令共用）。 */
import { create } from 'zustand'
import type { BrowserSettingsPatch, BrowserSettingsSnapshot } from '@shared/ipc'

/** 单一渲染层可用性判据：仅在 IM3 插件态、存在预览 IPC 且总开关与 IM3 子开关同开时可用。 */
export function isIm3PagesAvailable(settings: BrowserSettingsSnapshot | null): boolean {
  return Boolean(
    window.cogent.im3Pages &&
    settings?.isIm3Plugin &&
    settings.aiControlEnabled &&
    settings.im3BrowserEnabled
  )
}

interface Im3PreviewStore {
  settings: BrowserSettingsSnapshot | null
  open: boolean
  setOpen: (open: boolean) => void
  requestOpen: () => void
  setSettings: (snapshot: BrowserSettingsSnapshot) => void
  update: (patch: BrowserSettingsPatch) => Promise<BrowserSettingsSnapshot | undefined>
}

export const useIm3PreviewStore = create<Im3PreviewStore>((set) => ({
  settings: null,
  open: false,
  setOpen: (open) => set({ open }),
  requestOpen: () => set((state) => (isIm3PagesAvailable(state.settings) ? { open: true } : state)),
  setSettings: (snapshot) => set((state) => {
    const allowed = snapshot.isIm3Plugin && snapshot.aiControlEnabled && snapshot.im3BrowserEnabled
    return { settings: snapshot, open: allowed ? state.open : false }
  }),
  update: async (patch) => {
    const api = window.cogent.browserSettings
    if (!api) return undefined
    const next = await api.set(patch)
    useIm3PreviewStore.getState().setSettings(next)
    return next
  }
}))

let initialized = false
let unsubscribe: (() => void) | undefined

/** 幂等挂载单一 browserSettings 订阅（顶部栏、输入区与设置页共用，避免重复 IPC 拉取）。 */
export function ensureIm3PreviewSync(): void {
  if (initialized) return
  const api = window.cogent.browserSettings
  if (!api) return
  initialized = true
  void api.get().then((snap) => {
    useIm3PreviewStore.getState().setSettings(snap)
  }).catch(() => {
    initialized = false
  })
  unsubscribe = api.onChanged((snap) => {
    useIm3PreviewStore.getState().setSettings(snap)
  })
}

export function resetIm3PreviewSyncForTest(): void {
  unsubscribe?.()
  unsubscribe = undefined
  initialized = false
  useIm3PreviewStore.setState({ settings: null, open: false })
}
