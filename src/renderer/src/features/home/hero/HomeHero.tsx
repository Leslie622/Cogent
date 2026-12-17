/**
 * 新会话空态的主页特效与问候文案。内容区接收指针位置，问候文案叠在点阵前面。
 * 只在没有消息时渲染，首条消息出现即卸载。
 * 不占键盘焦点与文本选中，指针与点击只驱动特效涡流与爆散切幕。
 * 默认挂载七场景点阵 `LogoDots`；旧版 Soft Aurora 组件保留在同目录，`effect="aurora"`
 * 可按旧参数切回（两个背景特效组件并存）。
 */
import { useMemo } from 'react'
import { useAppearanceStore, useIsDarkMode } from '@/stores/appearance'
import { useUiStore } from '@/stores/ui'
import { usePresentation } from '@/hooks/use-presentation'
import { INTERFACE_SKINS } from '@/lib/interface-skins'
import LogoDots from './LogoDots'
import SoftAurora from './SoftAurora'
import TextType from './TextType'

export type HomeHeroEffect = 'dots' | 'aurora'

/** 四个时段文案：23–5 夜深了，5–14 中午好，14–18 下午好，18–23 晚上好 */
function greeting(hour: number): string {
  if (hour >= 23 || hour < 5) return '夜深了，我们做些什么？'
  if (hour < 14) return '中午好，我们做些什么？'
  if (hour < 18) return '下午好，我们做些什么？'
  return '晚上好，我们做些什么？'
}

export function HomeHero({ effect = 'dots' }: { effect?: HomeHeroEffect }) {
  const settingsOpen = useUiStore(state => state.view === 'settings')
  const hosted = usePresentation().mode !== 'standalone'
  // 浅色画布上极光要有墨色渲染才看得见（SoftAurora 自带的 lightMode）
  const isDark = useIsDarkMode()
  // 旧极光配色取界面主题色（皮肤色板），随主题与明暗成对切换；不跟强调色。
  const skin = useAppearanceStore((state) => state.interfaceSkin)
  const palette = INTERFACE_SKINS[skin][isDark ? 'dark' : 'light']
  const text = useMemo(() => greeting(new Date().getHours()), [])
  return (
    <div className="relative h-full w-full">
      {effect === 'aurora' ? (
        /* 旧版：四周渐隐，避免极光在画布上留出硬边（closest-side：到盒子四边正好淡到 0） */
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 pb-48">
          <div className="relative h-[360px] w-[min(680px,100%)]">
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
          </div>
        </div>
      ) : (
        /* 整块内容区接收指针交互，IM3 使用局部画布绘制点阵主体。 */
        <div className="pointer-events-none absolute inset-0">
          <LogoDots
            className="home-hero-dots"
            paused={hosted && settingsOpen}
            label={false}
            hud={false}
            color={isDark ? '#ffffff' : '#000000'}
            scenePalette={isDark ? 'dark' : 'light'}
            artworkMaxWidth={910}
            artworkMaxHeight={585}
            artworkMaxHeightRatio={0.54}
            artworkCenterY={0.32}
            pixelBudget={1_400_000}
            softwareRendering={hosted}
          />
        </div>
      )}
      {/* 问候文案独立定位。点阵造型中心占高 32%，造型高上限为内容区的 54%，
          可见点阵按 760×480 基准缩放后的半高最多占造型高的 0.9367 / 2，
          下沿约在 32% + 54% × 0.9367 / 2 ≈ 57.3%；文案顶边再留 16px，
          整行落在点阵下方、同时仍为输入卡留出空间。旧极光沿用原中心公式。 */}
      <div
        className={`pointer-events-none absolute inset-x-0 flex justify-center px-6 ${effect === 'aurora' ? '-translate-y-1/2' : ''}`}
        style={{
          top: effect === 'aurora'
            ? 'min(calc(50% + 20px), calc(100% - 270px))'
            : 'calc(57.3% + 16px)',
        }}
      >
        <TextType
          as="p"
          text={text}
          loop={false}
          typingSpeed={60}
          initialDelay={400}
          cursorStyle="bar"
          cursorBlinkDuration={0.6}
          className={`text-greeting text-center font-medium tracking-tight ${isDark ? 'text-white' : 'text-black'}`}
        />
      </div>
    </div>
  )
}
