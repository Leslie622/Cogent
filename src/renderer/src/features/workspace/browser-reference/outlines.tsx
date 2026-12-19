/** 描边属于可信主壳，不会出现在 guest 截图中。 */
import type { ReferenceBox, ReferenceOutline } from '@shared/browser-reference'

export function boxOutline({ x, y, width, height }: ReferenceBox): ReferenceOutline {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}
export function WebReferenceOutlines({ paths, masks = [] }: { paths: ReferenceOutline[]; masks?: ReferenceBox[] }) {
  if (paths.length === 0 && masks.length === 0) return null
  return <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1 1" preserveAspectRatio="none" data-web-reference-outlines>
    {paths.map((path, index) => <polygon key={index} points={path.map(point => point.x + ',' + point.y).join(' ')}
      className="fill-sky-500/15 stroke-sky-500" strokeWidth="2" vectorEffect="non-scaling-stroke" />)}
    {masks.map((mask, index) => <rect key={index} {...mask} fill="#2c2c2c" />)}
  </svg>
}
