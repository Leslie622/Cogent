/** 选择结果冻结成 P1 引用材料。同一次截图前后核对目标、框架和遮盖范围。 */
import type { WebContents } from 'electron'
import type { ReferenceBox, ReferenceOutline, ReferencePoint, WebHit, WebReferenceSource, WebSelection, WebSelectionPreview } from '../../../../shared/browser-reference'
import type { ElementDetails, TextDetails } from '../inspection/document.mjs'
import { FrameLayout, type FrameHit, type FrameSpace, fromViewport, normalized, outlines, toViewport } from '../inspection/frames'
import { bounds, bottom, center, clip, closeOutlines, corners, right } from '../inspection/geometry'
import { publicText, ReferenceIdentity } from '../inspection/identity'
import { captureReferencePicture, ReferencePictureError } from '../inspection/picture'

interface Sample {
  root: FrameSpace
  source: WebReferenceSource
  paths: ReferenceOutline[]
  excerpt: string
  nearby: string
  element?: ElementDetails
  space?: FrameSpace
}
const maskTolerance = 0.15
type SourcePage = Omit<WebReferenceSource, 'frames' | 'anchor' | 'target'>

export class SelectionReader {
  constructor(private readonly guest: WebContents, private readonly tabId: string, private readonly viewId: string,
    readonly layout: FrameLayout, private readonly identity: ReferenceIdentity, private readonly assertCurrent: () => void) {}

  private token(hit: FrameHit) {
    return this.identity.digest(this.layout.inspector.generation, hit.space.world.contextId, hit.space.world.id,
      hit.element.id, this.identity.element(hit.element))
  }
  private async pressToken(hit: FrameHit, content: string | undefined) {
    return this.identity.digest(this.token(hit), await this.identity.path(this.layout, hit.space), content)
  }
  async hit(point: WebHit['point'], level: number, press?: true): Promise<WebHit | null> {
    const root = await this.layout.root()
    const hit = await this.layout.hit(root, toViewport(root, point), level)
    if (!hit?.outlines.length) return null
    const pressToken = press ? await this.pressToken(hit, await this.identity.content(this.layout, hit.space)) : undefined
    this.assertCurrent()
    return { token: this.token(hit), anchor: publicText(hit.element.name || hit.element.role, 160) || '网页元素',
      pressToken, point, depth: hit.depth, level: hit.level, outlines: normalized(root, hit.outlines) }
  }

  private async textWithin(space: FrameSpace, first: ReferencePoint, last: ReferencePoint) {
    const a = await this.layout.inspector.query(space.world, 'caret', space.fromRoot(first))
    const b = await this.layout.inspector.query(space.world, 'caret', space.fromRoot(last))
    return a && b && this.layout.inspector.query(space.world, 'text', a, b)
  }

  async textRange(from: ReferencePoint, to: ReferencePoint): Promise<ReferenceOutline[]> {
    const root = await this.layout.root()
    const first = toViewport(root, from), last = toViewport(root, to)
    const start = await this.layout.hit(root, first, 0), end = await this.layout.hit(root, last, 0)
    if (!start || !end || start.space.world.id !== end.space.world.id) return []
    const text = await this.textWithin(end.space, first, last)
    return text ? normalized(root, outlines(end.space, text.rects, text.element.clips)) : []
  }

  private async sample(selection: WebSelection): Promise<Sample> {
    const root = await this.layout.root()
    const identity = await this.identity.page(this.layout, root)
    const base = { kind: 'web' as const, tabId: this.tabId, viewId: this.viewId, ...identity }
    const first = toViewport(root, selection.from), last = toViewport(root, selection.to)
    if (selection.mode === 'region') return this.region(root, selection, base)
    if (selection.mode === 'text' && selection.existingText) {
      const selected = await this.layout.existingText(root)
      if (!selected) throw new Error('原网页没有可见选文，请直接拖选')
      return this.textSample(root, selected.space, base, selected.text, await this.identity.content(this.layout, selected.space))
    }

    const start = await this.layout.hit(root, first, selection.level)
    if (!start) throw new Error('按下后网页目标已变化，请重新选择')
    const end = await this.layout.hit(root, last, selection.level)
    if (!end || start.space.world.id !== end.space.world.id) throw new Error('请在同一个网页框架内选取')
    const space = end.space
    const content = await this.identity.content(this.layout, space)
    if (selection.pressed !== undefined && selection.pressed !== await this.pressToken(start, content))
      throw new Error('按下后网页目标已变化，请重新选择')
    if (selection.mode === 'text') {
      const text = await this.textWithin(space, first, last)
      if (!text) throw new Error('没有选中可见文字，请缩短范围或改用区域模式')
      return this.textSample(root, space, base, text, content)
    }
    if (this.token(start) !== this.token(end)) throw new Error('指针离开了原目标，请重新点选')
    const { element, outlines: paths } = end
    if (!paths.length || !await this.layout.visibleHit(root, space, element, paths))
      throw new Error('网页目标已遮挡或离开可见区域')
    const frames = await this.identity.path(this.layout, space)
    const role = await this.layout.inspector.semanticRole(space.world, element.id) ?? element.role
    const anchor = publicText([element.context, element.name || element.tag, role].filter(Boolean).join(' / '), 400) || '网页元素'
    const excerpt = element.text === element.name ? '' : publicText(element.text, 480)
    const target = { kind: 'element' as const, ...this.identity.element(element) }
    return { root, source: { ...base, frames, content, anchor, target }, paths, excerpt, nearby: publicText(element.nearby, 160), element, space }
  }

  private async textSample(root: FrameSpace, space: FrameSpace, base: SourcePage, text: TextDetails,
    content: string | undefined): Promise<Sample> {
    const { element, start, end } = text
    const paths = outlines(space, text.rects, element.clips)
    const excerpt = publicText(text.text, 48 * 1024)
    if (!excerpt || !paths.length) throw new Error('没有可加入对话的文字')
    const frames = await this.identity.path(this.layout, space)
    const target = { kind: 'text' as const, ...this.identity.element(element), start, end, digest: this.identity.digest(text.text) }
    return { root, source: { ...base, frames, content, anchor: '选中文字', target }, paths, excerpt,
      nearby: publicText(element.nearby, 160), element, space }
  }

  private async region(root: FrameSpace, selection: WebSelection, base: SourcePage): Promise<Sample> {
    const box = selection.box ?? bounds([selection.from, selection.to])
    const path = clip(corners(box).map(point => toViewport(root, point)), root.visible)
    const size = bounds(path)
    if (size.width < 4 || size.height < 4) throw new Error('请拖出一个至少 4 × 4 的区域')
    const hit = await this.layout.hit(root, toViewport(root, center(box)), -1)
    let target: WebReferenceSource['target'] = { kind: 'region' }
    if (hit) {
      const local = bounds(path.map(p => hit.space.fromRoot(p)))
      const container = hit.element.box
      if (container.width > 0 && container.height > 0 && local.x >= container.x && local.y >= container.y &&
          right(local) <= right(container) && bottom(local) <= bottom(container)) {
        const relative: ReferenceBox = { x: (local.x - container.x) / container.width, y: (local.y - container.y) / container.height,
          width: local.width / container.width, height: local.height / container.height }
        target = { kind: 'region', container: this.identity.element(hit.element), box: relative,
          layout: this.identity.digest(container.width, container.height, hit.element.styles) }
      }
    }
    const space = target.container && hit ? hit.space : root
    const frames = await this.identity.path(this.layout, space)
    const content = await this.identity.content(this.layout, space)
    return { root, source: { ...base, frames, content, target, anchor: '区域截图' }, paths: [path], excerpt: '', nearby: '' }
  }

  async capture(selection: WebSelection): Promise<WebSelectionPreview> {
    const generation = this.layout.inspector.generation
    const zoom = this.guest.getZoomFactor()
    const initial = await this.sample(selection)
    this.assertCurrent()
    let png: string | undefined
    let pictureError: string | undefined
    try {
      const box = bounds(initial.paths.flat())
      const preflight = await this.sample(selection)
      this.verify(initial, preflight, generation, zoom)
      const before = await this.layout.masks(preflight.root, box)
      const masks = selection.mode === 'region' ? (selection.masks ?? []).map(mask => corners(mask).map(p => toViewport(initial.root, p))) : []
      this.assertCurrent()
      png = await captureReferencePicture(this.guest, initial.root, initial.paths, [...before, ...masks], this.layout.inspector.signal)
      const maskView = await this.layout.root()
      const afterMasks = await this.layout.masks(maskView, box)
      const after = await this.sample(selection)
      this.verify(initial, after, generation, zoom)
      if (!closeOutlines(before, afterMasks, maskTolerance)) throw new Error('保护区位置已变化，请重新取图')
    } catch (cause) {
      this.assertCurrent()
      const current = await this.sample(selection)
      this.verify(initial, current, generation, zoom)
      png = undefined
      if (selection.mode === 'region') throw cause
      pictureError = cause instanceof ReferencePictureError ? cause.message : '配图未生成，请缩小范围或重新选取'
    }
    this.assertCurrent()
    const { source, paths, excerpt, nearby, element } = initial
    const box = bounds(paths.flat())
    const styles = element ? Object.entries(element.styles).filter(([, value]) => value && !/\burl\s*\(/i.test(value))
      .map(([key, value]) => key + ' ' + publicText(value, 100)).join(' · ') : ''
    return {
      source, label: publicText(this.guest.getTitle(), 300) || '网页', capturedAt: Date.now(), excerpt, nearby,
      styles: element ? Math.round(box.width) + ' × ' + Math.round(box.height) + ' CSS px' + (styles ? '\n' + styles : '') : '',
      png, pictureError
    }
  }

  private verify(before: Sample, current: Sample, generation: number, zoom: number) {
    this.assertCurrent()
    const sameView = JSON.stringify(before.root.view) === JSON.stringify(current.root.view)
    const sameElement = before.element?.id === current.element?.id && before.space?.world.id === current.space?.world.id
    const sameMaterial = before.excerpt === current.excerpt && before.nearby === current.nearby &&
      JSON.stringify(before.element?.styles) === JSON.stringify(current.element?.styles)
    if (generation !== this.layout.inspector.generation || zoom !== this.guest.getZoomFactor() || !sameView || !sameElement || !sameMaterial ||
        JSON.stringify(before.source) !== JSON.stringify(current.source) || !closeOutlines(before.paths, current.paths, maskTolerance)) {
      throw new Error('画面还在变化，请重新选择')
    }
  }

  async next(point: WebHit['point'] | undefined, direction: -1 | 1, level: number) {
    const root = await this.layout.root()
    const next = await this.layout.inspector.query(root.world, 'next', point === undefined ? undefined : toViewport(root, point), direction)
    return next ? this.hit(fromViewport(root, next), level) : null
  }
  async scroll(point: WebHit['point'], x: number, y: number) {
    const root = await this.layout.root()
    this.assertCurrent()
    await this.layout.scroll(root, toViewport(root, point), x, y)
    this.assertCurrent()
  }
}
