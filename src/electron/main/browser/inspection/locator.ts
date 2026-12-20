/** 在已经核实的原标签中重定位。语义、上下文和稳定属性共同判定，坐标只用于显示。 */
import type { ReferenceBox, WebReferenceSource, WebRevealResult } from '../../../../shared/browser-reference'
import type { WebElementAnchor } from '../../../../protocol'
import type { ElementDetails } from './document.mjs'
import { FrameLayout, type FrameSpace, normalized, outlines } from './frames'
import { publicText, ReferenceIdentity } from './identity'
import type { FrameWorld } from './inspector'

interface Match {
  id: string
  space: FrameSpace
  element: ElementDetails
  evidence: 'same' | 'different' | 'possible'
  content?: string
}
const unavailable = (reason: string): WebRevealResult => ({ status: 'unavailable', reason })
const incomplete = (reason: string): WebRevealResult => ({ status: 'incomplete', reason })

export class ReferenceLocator {
  private offered = new Set<string>()
  constructor(private readonly layout: FrameLayout, private readonly identity: ReferenceIdentity, private readonly assertCurrent: () => void) {}

  private async findFrames(root: FrameSpace, expected: string[]) {
    let scopes = [root]
    let budget = 64
    let complete = true
    for (const expectedFrame of expected) {
      const matches: FrameSpace[] = []
      for (const scope of scopes) {
        const frames = await this.layout.inspector.query(scope.world, 'frames')
        if (!frames) { complete = false; continue }
        for (const owner of frames) {
          if (--budget < 0) return { scopes: matches, complete: false }
          const child = await this.layout.child(scope, owner.id).catch(() => undefined)
          if (!child) { complete = false; continue }
          if (await this.identity.frame(this.layout, child) === expectedFrame) matches.push(child)
        }
      }
      scopes = matches
    }
    return { scopes, complete }
  }

  private classify(anchor: WebElementAnchor, element: ElementDetails): Match['evidence'] | undefined {
    const actual = this.identity.element(element)
    const semantic = actual.identity === anchor.identity
    const key = actual.key !== undefined && actual.key === anchor.key
    const context = actual.context === anchor.context
    const namedScope = actual.key === undefined && anchor.key === undefined && Boolean(element.context)
    if (semantic && context && (key || namedScope)) return 'same'
    if (key && context) return 'different'
    if (semantic) return 'possible'
  }

  private async matches(root: FrameSpace, source: WebReferenceSource, anchor: WebElementAnchor) {
    const frames = await this.findFrames(root, source.frames)
    const contents = new Map<FrameWorld, Promise<string | null>>()
    const matches: Match[] = []
    let complete = frames.complete
    for (const space of frames.scopes) {
      const result = await this.layout.inspector.query(space.world, 'enumerate', anchor.tag, 768)
      complete &&= result.complete
      const content = await this.identity.content(this.layout, space, contents)
      for (const element of result.elements) {
        const evidence = this.classify(anchor, element)
        if (!evidence) continue
        const id = this.identity.digest(space.world.id, space.world.contextId, element.id, this.identity.element(element), content)
        matches.push({ id, element, space, evidence, content })
      }
    }
    return { matches, complete }
  }

  async locate(source: WebReferenceSource, candidate?: string): Promise<WebRevealResult> {
    return (await this.resolve(source, true, candidate)).result
  }

  /** 静态检查不得借回跳滚动页面。节点仅限当前连接内使用。 */
  async resolve(source: WebReferenceSource, reveal: boolean, candidate?: string): Promise<{
    result: WebRevealResult
    target?: { space: FrameSpace; element: ElementDetails }
  }> {
    let target: { space: FrameSpace; element: ElementDetails } | undefined
    const result = await this.resolveTarget(source, reveal, candidate, (space, element) => { target = { space, element } })
    return { result, target }
  }

  private async resolveTarget(source: WebReferenceSource, reveal: boolean, candidate: string | undefined,
    found: (space: FrameSpace, element: ElementDetails) => void): Promise<WebRevealResult> {
    const generation = this.layout.inspector.generation
    const root = await this.layout.root()
    const original = await this.identity.page(this.layout, root)
    if (original.page !== source.page) return unavailable('原标签的页面或业务内容已变化，请重新选取')
    const anchor = source.target.kind === 'region' ? source.target.container : source.target
    if (!anchor) return unavailable('这条引用只保存了当时的区域画面')
    const { matches, complete } = await this.matches(root, source, anchor)
    this.assertCurrent()
    if (generation !== this.layout.inspector.generation) return incomplete('网页框架正在变化，请稍后重试')
    if (!complete) return incomplete('网页或子框架未完成查找，请稍后重试')
    if (matches.length === 0) return unavailable('原页面上已找不到该目标')

    const [only] = matches
    const confirmed = matches.length === 1 && only.evidence === 'same' &&
      only.content !== undefined && only.content === source.content ? only : undefined
    const selected = candidate === undefined ? confirmed :
      this.offered.has(candidate) ? matches.find(item => item.id === candidate) : undefined
    if (!selected) {
      const shown = matches.slice(0, 8)
      this.offered = new Set(shown.map(item => item.id))
      return { status: shown.length > 1 ? 'candidates' : 'changed',
        candidates: shown.map(({ id, element }) => ({ id, label: publicText(element.name || element.tag, 160),
          detail: publicText(element.nearby || element.text, 160) })) }
    }
    if (reveal && !await this.layout.reveal(selected.space, selected.element.id)) return incomplete('目标刚刚变化，请重试')
    const currentRoot = await this.layout.root()
    const currentPage = await this.identity.page(this.layout, currentRoot)
    if (currentPage.page !== original.page || currentPage.document !== original.document) return incomplete('滚动后页面已变化，请重试')
    const currentMatches = await this.matches(currentRoot, source, anchor)
    const current = currentMatches.matches.find(item => item.id === selected.id)
    if (!currentMatches.complete || !current || (candidate === undefined && currentMatches.matches.length !== 1))
      return incomplete('滚动后目标有变化，请重新查找')
    const element = await this.layout.inspector.query(current.space.world, 'inspect', current.element.id)
    if (!element) return incomplete('找到了原处，当前目标无法显示')
    const boxes = await this.boxes(source, current.space, element)
    const paths = outlines(current.space, boxes, element.clips)
    const visible = paths.length > 0 && await this.layout.visibleHit(currentRoot, current.space, element, paths)
    const finalContent = await this.identity.content(this.layout, current.space)
    const finalPage = await this.identity.page(this.layout, currentRoot)
    this.assertCurrent()
    if (generation !== this.layout.inspector.generation || !visible || finalContent !== current.content ||
        finalPage.page !== currentPage.page || finalPage.document !== currentPage.document ||
        this.classify(anchor, element) !== current.evidence) return incomplete('原处已被遮挡、折叠或替换')
    found(current.space, element)
    const relocated = source.document !== currentPage.document || candidate !== undefined
    return { status: relocated ? 'relocated' : 'exact', outlines: normalized(currentRoot, paths) }
  }

  private async boxes(source: WebReferenceSource, space: FrameSpace, element: ElementDetails): Promise<ReferenceBox[]> {
    const { target } = source
    if (target.kind === 'element') return [element.box]
    if (target.kind === 'text') {
      const text = await this.layout.inspector.query(space.world, 'textAt', element.id, target.start, target.end)
      return text && target.digest === this.identity.digest(text.text) ? text.rects : []
    }
    if (!target.box || this.identity.digest(element.box.width, element.box.height, element.styles) !== target.layout) return []
    const box = target.box
    return [{ x: element.box.x + box.x * element.box.width, y: element.box.y + box.y * element.box.height,
      width: box.width * element.box.width, height: box.height * element.box.height }]
  }
}
