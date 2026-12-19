/** 原标签、原页面与语义身份互相核对。地址和网页属性只在 Main 内使用。 */
import { createHash } from 'node:crypto'
import type { WebElementAnchor } from '../../../../protocol'
import type { ElementDetails } from './document.mjs'
import { framePath, type FrameLayout, type FrameSpace } from './frames'
import type { FrameWorld } from './inspector'

export const publicText = (value: string, max: number): string =>
  value.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|data:|file:)\S+/giu, '[地址]').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max)

export class ReferenceIdentity {
  constructor(private readonly instance: string) {}
  digest(...parts: unknown[]): string {
    return createHash('sha256').update(this.instance).update(JSON.stringify(parts)).digest('hex').slice(0, 32)
  }
  element(value: ElementDetails): WebElementAnchor {
    return { tag: value.tag, identity: this.digest(value.tag, value.role, value.name, value.text), context: this.digest(value.context),
      ...(value.key && { key: this.digest(value.key) }) }
  }
  async page(layout: FrameLayout, root: FrameSpace) {
    const { url, timeOrigin } = await layout.inspector.query(root.world, 'address')
    const headings = await layout.inspector.query(root.world, 'headings')
    return { page: this.digest(url, headings), document: this.digest(url, timeOrigin) }
  }
  async frame(layout: FrameLayout, space: FrameSpace) {
    const { url } = await layout.inspector.query(space.world, 'address')
    const owner = this.element(space.ancestor!.owner)
    return this.digest(url, owner)
  }
  async content(layout: FrameLayout, space: FrameSpace, cache = new Map<FrameWorld, Promise<string | null>>()) {
    const parts: Array<string | null> = []
    for (const { world } of framePath(space)) {
      let current = cache.get(world)
      if (!current) {
        current = layout.inspector.query(world, 'visibleContent')
        cache.set(world, current)
      }
      parts.push(await current)
    }
    if (parts.at(-1) && parts.every(part => part !== null)) return this.digest(parts)
  }
  async path(layout: FrameLayout, space: FrameSpace): Promise<string[]> {
    const frames: string[] = []
    for (const frame of framePath(space).slice(1)) frames.push(await this.frame(layout, frame))
    return frames
  }
}
