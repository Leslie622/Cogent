/**
 * 新会话空态的 Soft Aurora 极光背景 + 打字机问候文案：只占内容区中部一小块（尺寸与位置由
 * HomeChat 的挂载处决定）。只在没有消息时渲染，首条消息出现即卸载；纯展示，不参与选中与交互。
 */
import { useMemo } from 'react'
import { useAppearanceStore, useIsDarkMode } from '@/stores/appearance'
import { useUiStore } from '@/stores/ui'
import { usePresentation } from '@/hooks/use-presentation'
import { INTERFACE_SKINS } from '@/lib/interface-skins'
import SoftAurora from './SoftAurora'
import TextType from './TextType'

/** 四个时段文案：23–5 夜深了，5–14 中午好，14–18 下午好，18–23 晚上好 */
function greeting(hour: number): string {
  if (hour >= 23 || hour < 5) return '夜深了，我们做些什么？'
  if (hour < 14) return '中午好，我们做些什么？'
  if (hour < 18) return '下午好，我们做些什么？'
  return '晚上好，我们做些什么？'
}

export function HomeHero() {
  const settingsOpen = useUiStore(state => state.view === 'settings')
  const hosted = usePresentation().mode !== 'standalone'
  // 浅色画布上极光要有墨色渲染才看得见（组件自带的 lightMode）
  const isDark = useIsDarkMode()
  // 配色取界面主题色（皮肤色板），随主题与明暗成对切换；不跟强调色。
  const skin = useAppearanceStore((state) => state.interfaceSkin)
  const palette = INTERFACE_SKINS[skin][isDark ? 'dark' : 'light']
  const text = useMemo(() => greeting(new Date().getHours()), [])
  return (
    <div className="relative h-full w-full">
      {/* 四周渐隐，避免极光在画布上留出硬边（closest-side：到盒子四边正好淡到 0） */}
      <div
        className="absolute inset-0"
        style={{ maskImage: 'radial-gradient(ellipse closest-side at center, black 62%, transparent 100%)' }}
      >
        <SoftAurora
          paused={hosted && settingsOpen}
          lightMode={!isDark}
          color1={palette.start}
          color2={palette.detail}
          // 0 时只有单一主题色相；1 会让墨色、薄荷在浅色下整条看不见、深色下过曝成白团。
          // 取 0.8：两层颜色带上彩虹渐变互相碰撞（薄荷=粉+绿、海盐=紫+青），六套主题色实测都还在。
          spectrum={0.8}
          speed={1.2}
          colorSpeed={1.8}
          scale={1}
          brightness={1.1}
          noiseFrequency={1.5}
          noiseAmplitude={1.9}
          bandHeight={0.49}
          octaveDecay={0}
          mouseInfluence={0.15}
        />
      </div>
      {/* 文案落在极光带下方 80px 的画布上：浅色黑字，深色白字 */}
      <div className="absolute inset-0 flex translate-y-[80px] items-center justify-center">
        <TextType
          as="p"
          text={text}
          loop={false}
          typingSpeed={60}
          initialDelay={400}
          cursorStyle="bar"
          cursorBlinkDuration={0.6}
          className={`text-2xl font-medium tracking-tight ${isDark ? 'text-white' : 'text-black'}`}
        />
      </div>
    </div>
  )
}
