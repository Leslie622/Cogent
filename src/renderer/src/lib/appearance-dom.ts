/** 所有窗口共用的外观投影；首帧先应用，存储事件重读后让已打开的控制台同步。 */
import { isDarkMode, useAppearanceStore } from '@/stores/appearance'
import { interfaceSkinVariables } from '@/lib/interface-skins'
import { popoverGlassVariables } from '@/lib/popover-glass'

export function bindAppearanceDom(): () => void {
  const root = document.documentElement
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  // 只有浅色模式的主窗口且宿主实际启用了系统材质（Win11 22H2+、开硬件加速且 GPU 合成启用）才启用透明底；
  // 深色模式下系统 Acrylic 会透出浅色亮度导致外壳发灰发白，因此与其他平台及子窗口一并保持实色渐变。
  const backdrop = window.location.hash === '' && 'cogent' in window && Boolean(window.cogent.backdropSupported)
  const prevAttrs = new Map<string, boolean>()
  const prevVars = new Map<string, string | null>()
  let prevDark: boolean | null = null
  let prevInterfaceSkin: string | null = null
  let prevGlassKey: string | null = null
  let prevSkinKey: string | null = null

  const setAttr = (name: string, enabled: boolean) => {
    if (prevAttrs.get(name) === enabled) return
    prevAttrs.set(name, enabled)
    root.toggleAttribute(name, enabled)
  }
  const setVar = (
    name:
      | '--popover-glass'
      | '--popover-glass-sub'
      | '--popover-glass-blur'
      | '--popover-glass-saturate'
      | '--chrome-surface'
      | '--sidebar'
      | '--hover-transition-duration'
      | '--ui-font-size'
      | '--app-code-size'
      | '--chrome-accent',
    value: string | null,
  ) => {
    if (prevVars.get(name) === value) return
    prevVars.set(name, value)
    // 字号检查要求 .style.setProperty/removeProperty 首参为字面量，逐项显式投影以同时保住 diff 缓存与静态守卫。
    switch (name) {
      case '--popover-glass':
        if (value === null) root.style.removeProperty('--popover-glass')
        else root.style.setProperty('--popover-glass', value)
        break
      case '--popover-glass-sub':
        if (value === null) root.style.removeProperty('--popover-glass-sub')
        else root.style.setProperty('--popover-glass-sub', value)
        break
      case '--popover-glass-blur':
        if (value === null) root.style.removeProperty('--popover-glass-blur')
        else root.style.setProperty('--popover-glass-blur', value)
        break
      case '--popover-glass-saturate':
        if (value === null) root.style.removeProperty('--popover-glass-saturate')
        else root.style.setProperty('--popover-glass-saturate', value)
        break
      case '--chrome-surface':
        if (value === null) root.style.removeProperty('--chrome-surface')
        else root.style.setProperty('--chrome-surface', value)
        break
      case '--sidebar':
        if (value === null) root.style.removeProperty('--sidebar')
        else root.style.setProperty('--sidebar', value)
        break
      case '--hover-transition-duration':
        if (value === null) root.style.removeProperty('--hover-transition-duration')
        else root.style.setProperty('--hover-transition-duration', value)
        break
      case '--ui-font-size':
        if (value === null) root.style.removeProperty('--ui-font-size')
        else root.style.setProperty('--ui-font-size', value)
        break
      case '--app-code-size':
        if (value === null) root.style.removeProperty('--app-code-size')
        else root.style.setProperty('--app-code-size', value)
        break
      case '--chrome-accent':
        if (value === null) root.style.removeProperty('--chrome-accent')
        else root.style.setProperty('--chrome-accent', value)
        break
    }
  }

  const apply = () => {
    const {
      colorMode,
      interfaceSkin,
      shellOpacity,
      popoverGlass,
      popoverGlassOpacity,
      popoverGlassBlur,
      popoverGlassSaturate,
      hoverTransition,
      hoverTransitionMs,
      codeWrap,
      accent,
      uiFontSize,
      codeFontSize,
    } = useAppearanceStore.getState()
    const dark = isDarkMode(colorMode, media.matches)
    const effectiveBackdrop = backdrop && !dark
    if (prevDark !== dark) {
      prevDark = dark
      root.classList.toggle('dark', dark)
    }
    if (prevInterfaceSkin !== interfaceSkin) {
      prevInterfaceSkin = interfaceSkin
      root.dataset.interfaceSkin = interfaceSkin
    }
    setAttr('data-backdrop', effectiveBackdrop)
    setAttr('data-popover-glass', popoverGlass)

    const glassKey = popoverGlass
      ? `${dark}:${popoverGlassOpacity}:${popoverGlassBlur}:${popoverGlassSaturate}`
      : 'off'
    if (prevGlassKey !== glassKey) {
      prevGlassKey = glassKey
      if (popoverGlass) {
        const glass = popoverGlassVariables(
          { opacity: popoverGlassOpacity, blur: popoverGlassBlur, saturate: popoverGlassSaturate },
          dark,
        )
        setVar('--popover-glass', glass['--popover-glass'])
        setVar('--popover-glass-sub', glass['--popover-glass-sub'])
        setVar('--popover-glass-blur', glass['--popover-glass-blur'])
        setVar('--popover-glass-saturate', glass['--popover-glass-saturate'])
      } else {
        setVar('--popover-glass', null)
        setVar('--popover-glass-sub', null)
        setVar('--popover-glass-blur', null)
        setVar('--popover-glass-saturate', null)
      }
    }

    const skinKey = `${interfaceSkin}:${dark}:${effectiveBackdrop}:${shellOpacity}`
    if (prevSkinKey !== skinKey) {
      prevSkinKey = skinKey
      const skin = interfaceSkinVariables(interfaceSkin, dark, effectiveBackdrop, shellOpacity)
      setVar('--chrome-surface', skin['--chrome-surface'])
      setVar('--sidebar', skin['--sidebar'])
    }

    setAttr('data-code-wrap', codeWrap)
    // 悬停过渡时长：base 层默认规则与对齐后的 duration-(…) 都读它；关 = 0ms（减少动画由 CSS 媒体查询再压成 0）
    setVar('--hover-transition-duration', `${hoverTransition ? hoverTransitionMs : 0}ms`)
    setVar('--ui-font-size', `${uiFontSize}px`)
    setVar('--app-code-size', codeFontSize === null ? null : `${codeFontSize}px`)
    setVar('--chrome-accent', accent === 'default' ? null : accent)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === null || event.key === useAppearanceStore.persist.getOptions().name)) {
      void useAppearanceStore.persist.rehydrate()
    }
  }
  apply()
  const unsubscribe = useAppearanceStore.subscribe(apply)
  media.addEventListener('change', apply)
  window.addEventListener('storage', onStorage)
  return () => {
    unsubscribe()
    media.removeEventListener('change', apply)
    window.removeEventListener('storage', onStorage)
  }
}
