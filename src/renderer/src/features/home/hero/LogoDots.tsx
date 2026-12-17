/**
 * 点阵特效组件（主页空态背景）。包装 `logo-dots.ts` 的 Canvas 2D 引擎：
 * 七场景点阵自动轮播、指针涡流、点击爆散切幕与右下角 HUD；样式在 `logo-dots.css`。
 * 与旧版 `SoftAurora.tsx` 并列保留，由 HomeHero 选择挂载。
 */
import { useEffect, useRef, type CSSProperties } from 'react'
import { LogoDots as LogoDotsEngine, type LogoDotsQuality, type LogoDotsScenePalette } from './logo-dots'
import './logo-dots.css'

export interface LogoDotsProps {
  /** 5.2 秒自动轮播（默认开） */
  autoplay?: boolean
  /** 轻量模式：点距更疏、点更少，适合低端或纯软件光栅环境 */
  quality?: LogoDotsQuality
  /** 被设置弹窗等覆盖时暂停绘制、轮播与指针采样 */
  paused?: boolean
  /** 传入 false 作为装饰元素（aria-hidden），默认带场景说明 */
  label?: string | false
  /** 覆盖基础点色；默认继承容器文字颜色 */
  color?: string
  /** 让点阵随场景变色，明暗主题各用一套色板 */
  scenePalette?: LogoDotsScenePalette
  /** 右下角场景 HUD（默认开）；主页等嵌入场景可关掉 */
  hud?: boolean
  /** 造型采样框上限与中心位置 */
  artworkMaxWidth?: number
  artworkMaxHeight?: number
  artworkMaxHeightRatio?: number
  artworkCenterY?: number
  /** 主画布后备缓冲的像素预算；大面积背景可调低 */
  pixelBudget?: number
  /** 软件合成窗口使用局部画布绘制主体 */
  softwareRendering?: boolean
  className?: string
  style?: CSSProperties
}

export function LogoDots({
  autoplay = true,
  quality = 'high',
  paused = false,
  label,
  color,
  scenePalette,
  hud = true,
  artworkMaxWidth,
  artworkMaxHeight,
  artworkMaxHeightRatio,
  artworkCenterY,
  pixelBudget,
  softwareRendering,
  className,
  style,
}: LogoDotsProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<LogoDotsEngine | null>(null)
  const optionsRef = useRef({
    autoplay,
    quality,
    label,
    paused,
    color,
    scenePalette,
    hud,
    artworkMaxWidth,
    artworkMaxHeight,
    artworkMaxHeightRatio,
    artworkCenterY,
    pixelBudget,
    softwareRendering,
  })
  optionsRef.current = {
    autoplay,
    quality,
    label,
    paused,
    color,
    scenePalette,
    hud,
    artworkMaxWidth,
    artworkMaxHeight,
    artworkMaxHeightRatio,
    artworkCenterY,
    pixelBudget,
    softwareRendering,
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const options = optionsRef.current
    let engine: LogoDotsEngine
    try {
      engine = new LogoDotsEngine(container, options)
    } catch {
      // 缺少 Canvas 2D（例如无头测试环境）时保留空容器，不阻断页面其余部分。
      return
    }
    engineRef.current = engine
    return () => {
      engine.destroy()
      engineRef.current = null
    }
  }, [])

  useEffect(() => {
    engineRef.current?.setAutoplay(autoplay)
  }, [autoplay])

  useEffect(() => {
    engineRef.current?.setQuality(quality)
  }, [quality])

  useEffect(() => {
    engineRef.current?.setPaused(paused)
  }, [paused])

  useEffect(() => {
    engineRef.current?.setColor(color)
  }, [color])

  useEffect(() => {
    engineRef.current?.setScenePalette(scenePalette)
  }, [scenePalette])

  return <div ref={containerRef} className={`h-full w-full${className ? ` ${className}` : ''}`} style={style} />
}

export default LogoDots
