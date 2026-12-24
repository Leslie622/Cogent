/** 网页局部几何统一换到根视口。只有经过 DOM 主从关系核实的子框架参与。 */
import type { ReferenceBox, ReferenceOutline, ReferencePoint } from '../../../../shared/browser/reference'
import type { ElementDetails, Viewport } from './document.mjs'
import { bounds, center, clip, contains, corners, frameTransform, identity, overlaps, project, type Transform } from './geometry'
import type { FrameWorld, GuestInspector } from './inspector'

export interface FrameSpace {
  world: FrameWorld
  view: Viewport
  toRoot: Transform
  fromRoot: Transform
  visible: ReferenceOutline
  ancestor?: { space: FrameSpace; owner: ElementDetails }
}
export interface FrameHit {
  space: FrameSpace
  element: ElementDetails
  depth: number
  level: number
  outlines: ReferenceOutline[]
}
export class HiddenViewportError extends Error {}
const maxDepth = 8
const visual = (view: Viewport): ReferenceBox => ({ x: view.offsetX, y: view.offsetY, width: view.visibleWidth, height: view.visibleHeight })
const points = (quad: number[]) => Array.from({ length: 4 }, (_, i) => ({ x: quad[2 * i], y: quad[2 * i + 1] }))
const ancestor = (space: FrameSpace) => space.ancestor?.space

export function framePath(space: FrameSpace): FrameSpace[] {
  const frames: FrameSpace[] = []
  for (let frame: FrameSpace | undefined = space; frame; frame = ancestor(frame)) frames.unshift(frame)
  return frames
}
export const toViewport = (root: FrameSpace, { x, y }: ReferencePoint): ReferencePoint =>
  ({ x: root.view.offsetX + x * root.view.surfaceWidth, y: root.view.offsetY + y * root.view.surfaceHeight })
export const fromViewport = (root: FrameSpace, { x, y }: ReferencePoint): ReferencePoint =>
  ({ x: (x - root.view.offsetX) / root.view.surfaceWidth, y: (y - root.view.offsetY) / root.view.surfaceHeight })
export const normalized = (root: FrameSpace, paths: ReferenceOutline[]): ReferenceOutline[] => paths.map(path => project(path, p => fromViewport(root, p)))

export function outlines(space: FrameSpace, boxes: ReferenceBox[], clips: ReferenceBox[] = []): ReferenceOutline[] {
  return boxes.flatMap(box => {
    if (box.width <= 0 || box.height <= 0) return []
    let shape = corners(box)
    for (const boundary of clips) shape = clip(shape, corners(boundary))
    const intersected = clip(project(shape, space.toRoot), space.visible)
    return intersected.length ? [intersected] : []
  })
}

export class FrameLayout {
  constructor(readonly inspector: GuestInspector, private readonly rootWorld: FrameWorld) {}

  async root(): Promise<FrameSpace> {
    const view = await this.inspector.query(this.rootWorld, 'viewport')
    if (view.locked) throw new Error('请退出网页全屏或指针锁定后再选取')
    if (view.visibleWidth <= 0 || view.visibleHeight <= 0) {
      throw new HiddenViewportError('目标页面当前处于隐藏折叠态，无可见几何布局，可先切回该页后再执行点击/输入')
    }
    return { world: this.rootWorld, view, toRoot: identity, fromRoot: identity, visible: corners(visual(view)) }
  }

  async child(space: FrameSpace, id: number): Promise<FrameSpace | undefined> {
    const owner = await this.inspector.query(space.world, 'inspect', id)
    if (!owner) return
    const child = await this.inspector.child(space.world, id)
    if (!child) return
    const view = await this.inspector.query(child.world, 'viewport')
    if (view.locked) throw new Error('网页子框架锁定了输入')
    const border = bounds(points(child.border))
    if (border.width <= 0 || border.height <= 0) return
    // CDP box model 在本进程的根视口中，DOMRect 则是当前 frame 的视口坐标。
    const aligned = (point: ReferencePoint) => ({
      x: owner.box.x + (point.x - border.x) * owner.box.width / border.width,
      y: owner.box.y + (point.y - border.y) * owner.box.height / border.height
    })
    const mapping = frameTransform(project(points(child.content), aligned), view.width, view.height)
    if (!mapping) return
    const toRoot = (p: ReferencePoint) => space.toRoot(mapping.forward(p))
    const fromRoot = (p: ReferencePoint) => mapping.inverse(space.fromRoot(p))
    const clipped = outlines(space, [owner.box], owner.clips).at(0)
    const visible = clipped ? clip(project(corners(visual(view)), toRoot), clipped) : []
    return { view, world: child.world, toRoot, fromRoot, visible, ancestor: { space, owner } }
  }

  async hit(root: FrameSpace, point: ReferencePoint, level: number): Promise<FrameHit | null> {
    let space = root
    for (let depth = 0; depth <= maxDepth; depth++) {
      const local = space.fromRoot(point)
      const hit = await this.inspector.query(space.world, 'hit', local, level)
      if (!hit) return null
      if (hit.frame !== undefined && depth < maxDepth) {
        const child = await this.child(space, hit.frame).catch(() => undefined)
        if (child && contains(child.visible, point)) { space = child; continue }
      }
      return { space, element: hit.element, depth: hit.depth, level: hit.level,
        outlines: outlines(space, [hit.element.box], hit.element.clips) }
    }
    return null
  }

  async masks(root: FrameSpace, box: ReferenceBox): Promise<ReferenceOutline[]> {
    let remaining = 48
    const scan = async (space: FrameSpace, depth: number): Promise<ReferenceOutline[]> => {
      if (--remaining < 0) throw new Error('截图包含过多子框架，请缩小范围')
      const scope = clip(corners(box), space.visible)
      if (!scope.length) return []
      const local = bounds(project(scope, space.fromRoot))
      const risks = await this.inspector.query(space.world, 'sensitive', local)
      if (!risks.complete) throw new Error('无法完整核实截图中的受保护区域')
      const masks = outlines(space, risks.masks)
      for (const host of risks.possibleShadowHosts) {
        if (await this.inspector.hasClosedShadow(space.world, host.id)) masks.push(...outlines(space, [host.box]))
      }
      for (const frame of risks.frames) {
        const host = outlines(space, [frame.box])
        if (!host.some(path => overlaps(bounds(path), box))) continue
        const child = depth < maxDepth ? await this.child(space, frame.id).catch(() => undefined) : undefined
        if (child?.visible.length) {
          try { masks.push(...await scan(child, depth + 1)) }
          catch { masks.push(...host) }
        }
        else masks.push(...host)
      }
      return masks
    }
    return scan(root, 0)
  }

  async scroll(root: FrameSpace, point: ReferencePoint, x: number, y: number) {
    const hit = await this.hit(root, point, -1)
    for (let space = hit?.space ?? root; ; space = space.ancestor.space) {
      if (await this.inspector.query(space.world, 'scroll', space.fromRoot(point), x, y) || !space.ancestor) break
    }
  }

  async existingText(root: FrameSpace) {
    const pending = [{ space: root, depth: 0 }]
    let match
    for (let i = 0; i < pending.length; i++) {
      if (i >= 32) throw new Error('子框架过多，请直接拖选文字')
      const { space, depth } = pending[i]
      const text = await this.inspector.query(space.world, 'selected')
      if (text && outlines(space, text.rects, text.element.clips).length) {
        if (match) throw new Error('多个子框架保留了选文，请直接拖选')
        match = { space, text }
      }
      if (depth >= maxDepth) continue
      const frames = await this.inspector.query(space.world, 'frames')
      if (!frames) continue
      for (const owner of frames) {
        if (!outlines(space, [owner.box]).length) continue
        const child = await this.child(space, owner.id).catch(() => undefined)
        if (child?.visible.length) pending.push({ space: child, depth: depth + 1 })
      }
    }
    return match
  }

  async reveal(space: FrameSpace, id: number, block: 'nearest' | 'center' = 'nearest') {
    for (const part of framePath(space).slice(1)) {
      const { space: parent, owner } = part.ancestor!
      if (!await this.inspector.query(parent.world, 'reveal', owner.id)) return false
    }
    return this.inspector.query(space.world, 'reveal', id, block)
  }

  /** 滚动父 iframe 后重新计算祖先链可见区域，避免沿用滚动前的空 visible 裁剪。 */
  async refresh(space: FrameSpace): Promise<FrameSpace> {
    const chain = framePath(space)
    if (chain.length <= 1) return this.root()
    let current = await this.root()
    for (const part of chain.slice(1)) {
      const next = await this.child(current, part.ancestor!.owner.id)
      if (!next) return current
      current = next
    }
    return current
  }

  /** 二次命中校验针对本框架的目标或其后代。 */
  async visibleHit(root: FrameSpace, space: FrameSpace, element: ElementDetails, paths: ReferenceOutline[]) {
    return (await this.visiblePoint(root, space, element, paths)) !== undefined
  }

  async visiblePoint(root: FrameSpace, space: FrameSpace, element: ElementDetails, paths: ReferenceOutline[]) {
    for (const path of paths.slice(0, 8)) {
      const point = center(bounds(path))
      if (!contains(path, point)) continue
      const hit = await this.hit(root, point, 0)
      if (hit?.space.world.id === space.world.id &&
          await this.inspector.query(space.world, 'contains', element.id, hit.element.id)) return point
    }
  }
}
