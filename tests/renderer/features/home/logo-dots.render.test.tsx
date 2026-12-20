/** 主页点阵特效组件的装饰标签、卸载清理、暂停轮播和软件合成路径。 */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LogoDots } from '@/features/home/hero/LogoDots'
import { LogoDots as LogoDotsEngine } from '@/features/home/hero/logo-dots'

function fakeContext(clearRect = vi.fn(), arc = vi.fn<CanvasRenderingContext2D['arc']>()): CanvasRenderingContext2D {
  const context = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    setTransform: vi.fn(),
    clearRect,
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc,
    getImageData: (_x: number, _y: number, width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4)
      const insetX = Math.floor(width / 4)
      const insetY = Math.floor(height / 4)
      // 保留蒙版边缘，模拟 Path2D 只绘制造型内部的像素。
      for (let y = insetY; y < height - insetY; y++) {
        data.fill(255, (y * width + insetX) * 4, ((y + 1) * width - insetX) * 4)
      }
      return { data } as ImageData
    },
  }
  return context as unknown as CanvasRenderingContext2D
}

class Path2DStub {
  path: string | undefined
  constructor(path?: string) {
    this.path = path
  }
}

const media = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  addListener: vi.fn(),
  removeListener: vi.fn(),
  dispatchEvent: () => false,
})

let rafId = 0
const raf = vi.fn((callback: FrameRequestCallback) => {
  void callback
  rafId += 1
  return rafId
})
const cancelRaf = vi.fn()

const artwork = {
  artworkMaxWidth: 910,
  artworkMaxHeight: 585,
  artworkMaxHeightRatio: 0.54,
  artworkCenterY: 0.32,
}

beforeEach(() => {
  rafId = 0
  raf.mockClear()
  cancelRaf.mockClear()
  vi.useFakeTimers()
  vi.stubGlobal('Path2D', Path2DStub)
  vi.stubGlobal('matchMedia', media)
  vi.stubGlobal('requestAnimationFrame', raf)
  vi.stubGlobal('cancelAnimationFrame', cancelRaf)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return fakeContext()
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 200))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('LogoDots 组件', () => {
  it('装饰模式隐藏无障碍标签，卸载后移除画布与 HUD', () => {
    const { container, unmount } = render(<LogoDots label={false} paused />)
    const canvas = container.querySelector<HTMLCanvasElement>('canvas.logo-dots__canvas')
    expect(canvas).not.toBeNull()
    expect(canvas).toHaveAttribute('aria-hidden', 'true')
    expect(canvas).not.toHaveAttribute('role')
    expect(container.querySelector('.logo-dots-hud')).not.toBeNull()
    expect(container.textContent).toContain('AXCHAT')
    // paused：构造即画一帧静态底图，但不启动 rAF
    expect(raf).not.toHaveBeenCalled()

    unmount()
    expect(container.querySelector('canvas')).toBeNull()
    expect(container.querySelector('.logo-dots-hud')).toBeNull()
  })

  it('大画布按 pixelBudget 限制后备缓冲像素', () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 3200, 2000))
    const { container } = render(<LogoDots hud={false} paused pixelBudget={1_000_000} />)
    const canvas = container.querySelector<HTMLCanvasElement>('canvas.logo-dots__canvas')!
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(1_020_000)
    expect(canvas.width).toBeGreaterThan(1_000)
  })

  it('hud=false 时不创建 HUD，画布仍铺满容器', () => {
    const { container } = render(<LogoDots hud={false} paused />)
    expect(container.querySelector('.logo-dots-hud')).toBeNull()
    expect(container.querySelector('canvas.logo-dots__canvas')).not.toBeNull()
  })

  it('软件合成的主体画布在造型达到上限后保持尺寸，浮尘分布在整个内容区', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
    const viewport = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 20, 3200, 1800))
    const { container, unmount } = render(<LogoDots {...artwork} softwareRendering paused />)
    const canvas = container.querySelector<HTMLCanvasElement>('.logo-dots__canvas--artwork')!
    const canvasSize = [canvas.width, canvas.height]
    expect(canvas.width).toBeGreaterThanOrEqual(artwork.artworkMaxWidth)
    expect(canvas.height).toBeGreaterThanOrEqual(artwork.artworkMaxHeight)
    expect(canvas.width * canvas.height).toBeLessThan(1_250_000)
    const dust = Array.from(container.querySelectorAll('.logo-dots__decorations > circle'))
    expect(dust).toHaveLength(220)
    expect(dust.some((dot) => Number(dot.getAttribute('cx')) < parseFloat(canvas.style.left))).toBe(true)

    viewport.mockReturnValue(new DOMRect(30, 20, 4200, 2400))
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect([canvas.width, canvas.height]).toEqual(canvasSize)
    expect(parseFloat(canvas.style.left) + canvas.width / 2).toBeCloseTo(2100)

    unmount()
    expect(container.querySelector('.logo-dots__decorations')).toBeNull()
  })

  it('宽窄或高矮窗口复用七个场景的点数，点径与造型一起缩放', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      ...media(query), matches: query === '(prefers-reduced-motion: reduce)',
    }))
    const viewport = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 1920, 1800))
    const arc = vi.fn<CanvasRenderingContext2D['arc']>()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(fakeContext(vi.fn(), arc))
    const root = document.createElement('div')
    document.body.append(root)
    const engine = new LogoDotsEngine(root, { ...artwork, softwareRendering: true, paused: true, hud: false })
    const measureScenes = () => engine.scenes.map((_, index) => {
      engine.applyScene(index, true)
      arc.mockClear()
      engine.draw()
      const dots = arc.mock.calls
      const xs = dots.map(([x]) => x)
      return {
        count: dots.length,
        radius: Math.max(...dots.map(([, , radius]) => radius)),
        width: Math.max(...xs) - Math.min(...xs),
      }
    })

    try {
      const large = measureScenes()
      for (const [width, height] of [[880, 1200], [1920, 480], [400, 560]]) {
        viewport.mockReturnValue(new DOMRect(0, 0, width, height))
        engine.resize()

        expect(root.querySelectorAll('.logo-dots__decorations > circle')).toHaveLength(220)
        measureScenes().forEach((small, index) => {
          expect(small.count).toBe(large[index].count)
          expect(small.radius).toBeLessThan(large[index].radius)
          expect(small.radius / large[index].radius).toBeCloseTo(small.width / large[index].width, 5)
        })
      }

      viewport.mockReturnValue(new DOMRect(0, 0, 1023, 1200))
      engine.resize()
      const narrowWidth = measureScenes()[0].width
      viewport.mockReturnValue(new DOMRect(0, 0, 1025, 1200))
      engine.resize()
      expect(measureScenes()[0].width).toBeCloseTo(narrowWidth, 3)
    } finally {
      engine.destroy()
      root.remove()
    }
  })

  it('软件合成时内容区边缘仍能切幕，大窗口隔帧绘制', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 20, 3200, 1800))
    const clearRect = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(fakeContext(clearRect))
    const { container } = render(<LogoDots {...artwork} softwareRendering autoplay={false} />)
    const edge = { clientX: 3100, clientY: 1670, bubbles: true }
    const composer = document.createElement('div')
    composer.setAttribute('data-logo-dots-ignore', '')
    container.appendChild(composer)
    act(() => {
      composer.dispatchEvent(new MouseEvent('pointerdown', edge))
    })
    expect(container.textContent).toContain('AXCHAT')

    // 菜单/弹层挂 portal，不在输入区 DOM 内，但点击仍不应切换特效场景。
    const menu = document.createElement('div')
    menu.setAttribute('data-slot', 'dropdown-menu-content')
    document.body.appendChild(menu)
    act(() => {
      menu.dispatchEvent(new MouseEvent('pointerdown', edge))
    })
    expect(container.textContent).toContain('AXCHAT')
    menu.remove()

    act(() => {
      window.dispatchEvent(new MouseEvent('pointerdown', edge))
      raf.mock.lastCall![0](100)
    })
    expect(container.textContent).toContain('TEXT & CHAT')
    expect(container.querySelectorAll('.logo-dots__decorations > g')).toHaveLength(10)
    const paints = clearRect.mock.calls.length

    act(() => raf.mock.lastCall![0](116.7))
    expect(clearRect).toHaveBeenCalledTimes(paints)
    act(() => raf.mock.lastCall![0](133.3))
    expect(clearRect).toHaveBeenCalledTimes(paints + 1)
  })

  it('切幕时插值场景颜色，切换明暗主题时更新色板', () => {
    const ctx = fakeContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(ctx)
    const { rerender } = render(<LogoDots scenePalette="light" autoplay={false} />)
    const initial = ctx.fillStyle
    expect(initial).toBe('#2ea6df')

    act(() => {
      window.dispatchEvent(new MouseEvent('pointerdown', { clientX: 100, clientY: 100 }))
      raf.mock.lastCall![0](0)
    })
    expect(ctx.fillStyle).toBe(initial)
    act(() => raf.mock.lastCall![0](375))
    expect(ctx.fillStyle).toBe('#1bb4a0')
    act(() => raf.mock.lastCall![0](750))
    expect(ctx.fillStyle).toBe('#07c160')

    rerender(<LogoDots scenePalette="dark" autoplay={false} />)
    act(() => raf.mock.lastCall![0](766))
    expect(ctx.fillStyle).toBe('#7ee2a8')
  })

  it('场景色板下浮尘、拖尾与点击粒子固定使用基础墨色', () => {
    const fills: Array<{ style: CanvasRenderingContext2D['fillStyle']; alpha: number }> = []
    const ctx = fakeContext()
    ctx.fill = vi.fn(() => {
      fills.push({ style: ctx.fillStyle, alpha: ctx.globalAlpha })
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(ctx)
    const { container, rerender } = render(<LogoDots color="#000000" scenePalette="light" autoplay={false} />)

    act(() => {
      window.dispatchEvent(new MouseEvent('pointerdown', { clientX: 100, clientY: 100 }))
      raf.mock.lastCall![0](0)
      fills.length = 0
      raf.mock.lastCall![0](750)
    })
    // 点击产生的 10 颗粒子与浮尘分桶均使用墨色，仅主体点使用场景色。
    expect(fills.slice(0, 10).every((entry) => entry.style === '#000000')).toBe(true)
    expect(fills.some((entry) => entry.style === '#000000' && entry.alpha < 1)).toBe(true)
    expect(fills.slice(0, -1).every((entry) => entry.style === '#000000')).toBe(true)
    expect(fills.at(-1)).toEqual({ style: '#07c160', alpha: 1 })

    rerender(<LogoDots color="#ffffff" scenePalette="dark" autoplay={false} />)
    act(() => {
      fills.length = 0
      raf.mock.lastCall![0](766)
    })
    expect(fills.slice(0, -1).every((entry) => entry.style === '#ffffff')).toBe(true)
    expect(fills.at(-1)).toEqual({ style: '#7ee2a8', alpha: 1 })

    // 软件合成路径的 SVG 浮尘和爆散粒子同样固定使用基础墨色。
    expect(container.querySelector('.logo-dots__decorations')).toBeNull()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 720))
    const svgEngine = new LogoDotsEngine(document.createElement('div'), {
      ...artwork,
      color: '#000000',
      scenePalette: 'light',
      softwareRendering: true,
      autoplay: false,
    })
    try {
      svgEngine.explode(160, 100)
      svgEngine.draw()
      const dust = Array.from(svgEngine.root.querySelectorAll('.logo-dots__decorations > circle'))
      const particles = Array.from(svgEngine.root.querySelectorAll('.logo-dots__decorations > g'))
      expect(dust).toHaveLength(220)
      expect(dust.every((el) => el.getAttribute('fill') === '#000000')).toBe(true)
      expect(particles).toHaveLength(10)
      expect(particles.every((el) => el.getAttribute('color') === '#000000')).toBe(true)
    } finally {
      svgEngine.destroy()
    }
  })

  it('FILE 使用与 AXCHAT 一致的径向呼吸动效', () => {
    const motion = media('(prefers-reduced-motion: reduce)')
    vi.stubGlobal('matchMedia', (query: string) => query === motion.media ? motion : media(query))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 720))
    const arc = vi.fn<CanvasRenderingContext2D['arc']>()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(fakeContext(vi.fn(), arc))
    const engine = new LogoDotsEngine(document.createElement('div'), {
      ...artwork,
      scenePalette: 'light',
      softwareRendering: true,
      autoplay: false,
    })
    try {
      const axchat = engine.scenes.find((scene) => scene.id === 'axchat')!
      const file = engine.scenes.find((scene) => scene.id === 'file')!
      expect(file.idle).toBe(axchat.idle)
      expect(file.breatheScale).toBeUndefined()

      engine.applyScene(engine.scenes.indexOf(file), true)
      motion.matches = true
      arc.mockClear()
      engine.onMotionPreferenceChange()
      const home = arc.mock.calls.map(([x, y]) => [x, y] as const)

      motion.matches = false
      engine.onMotionPreferenceChange()
      arc.mockClear()
      raf.mock.lastCall![0](1000)
      const moved = arc.mock.calls.map(([x, y]) => [x, y] as const)

      expect(moved).toHaveLength(home.length)
      const radialAmp = 0.58 * engine.params.spacing
      let checked = 0
      for (let i = 0; i < home.length; i++) {
        const dx = home[i][0] - engine.center.x
        const dy = home[i][1] - engine.center.y
        const dist = Math.hypot(dx, dy)
        if (dist <= 10) continue
        const wave = Math.sin(1.1 * 1 - 0.02 * dist)
        expect(moved[i][0] - home[i][0]).toBeCloseTo((dx / dist) * radialAmp * wave, 3)
        expect(moved[i][1] - home[i][1]).toBeCloseTo((dy / dist) * radialAmp * wave, 3)
        checked++
      }
      expect(checked).toBeGreaterThan(0)
    } finally {
      engine.destroy()
    }
  })

  it('BROWSER 绕中心整体舒张和收拢，减少动画时恢复静态造型', () => {
    const motion = media('(prefers-reduced-motion: reduce)')
    vi.stubGlobal('matchMedia', (query: string) => query === motion.media ? motion : media(query))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 720))
    const arc = vi.fn<CanvasRenderingContext2D['arc']>()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(fakeContext(vi.fn(), arc))
    const engine = new LogoDotsEngine(document.createElement('div'), { ...artwork, softwareRendering: true, autoplay: false })
    try {
      engine.applyScene(engine.scenes.findIndex((scene) => scene.id === 'browser'), true)
      const width = () => {
        const xs = arc.mock.calls.map(([x]) => x)
        return Math.max(...xs) - Math.min(...xs)
      }
      const widthAt = (ms: number) => {
        arc.mockClear()
        raf.mock.lastCall![0](ms)
        return width()
      }
      const rest = widthAt(0)
      expect(widthAt(1000)).toBeCloseTo(1.09 * rest, 2)
      expect(widthAt(3000)).toBeCloseTo(0.91 * rest, 2)

      arc.mockClear()
      motion.matches = true
      engine.onMotionPreferenceChange()
      expect(width()).toBeCloseTo(rest, 2)
    } finally {
      engine.destroy()
    }
  })

  it('暂停时不轮播，恢复后按 5.2 秒切幕，再暂停停止', () => {
    const { container, rerender } = render(<LogoDots paused />)
    act(() => {
      vi.advanceTimersByTime(10_400)
    })
    expect(container.textContent).toContain('AXCHAT')

    rerender(<LogoDots paused={false} />)
    expect(raf).toHaveBeenCalledTimes(1)
    act(() => {
      vi.advanceTimersByTime(5_200)
    })
    expect(container.textContent).toContain('TEXT & CHAT')

    rerender(<LogoDots paused />)
    expect(cancelRaf).toHaveBeenCalled()
    const scheduled = raf.mock.calls.length
    act(() => {
      vi.advanceTimersByTime(10_400)
    })
    expect(container.textContent).toContain('TEXT & CHAT')
    expect(raf).toHaveBeenCalledTimes(scheduled)
  })
})
