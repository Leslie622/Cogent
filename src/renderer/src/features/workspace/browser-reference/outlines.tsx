/** 描边、元素标签徽章、遮盖与手绘笔触都属于可信主壳；双层高对比描边在黑底/白底均清晰可见。 */
import type { ReferenceBox, ReferenceOutline } from '@shared/browser-reference'
import { outlinesBox, strokePathD, type DrawStroke } from './composite'

export function boxOutline({ x, y, width, height }: ReferenceBox): ReferenceOutline {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }]
}

export function WebReferenceOutlines({
  paths,
  selectedPaths = [],
  masks = [],
  strokes = [],
  badge
}: {
  paths: ReferenceOutline[]
  selectedPaths?: ReferenceOutline[]
  masks?: ReferenceBox[]
  strokes?: DrawStroke[]
  badge?: string
}) {
  const hasSvg = paths.length > 0 || selectedPaths.length > 0 || masks.length > 0 || strokes.length > 0
  const badgeBox = badge ? outlinesBox(paths) : null
  const renderOutline = (path: ReferenceOutline, key: string, fillClass: string) => {
    const pts = path.map(point => point.x + ',' + point.y).join(' ')
    return <g key={key}>
      <polygon points={pts} fill="none" stroke="rgba(255,255,255,0.92)" strokeWidth="4" vectorEffect="non-scaling-stroke" />
      <polygon points={pts} className={`${fillClass} stroke-sky-500`} strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </g>
  }
  return <>
    {hasSvg && (
      <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1 1" preserveAspectRatio="none" data-web-reference-outlines>
        {selectedPaths.map((path, index) => renderOutline(path, 'sel-' + index, 'fill-sky-500/12'))}
        {paths.map((path, index) => renderOutline(path, 'hov-' + index, 'fill-sky-500/15'))}
        {masks.map((mask, index) => <rect key={'mask-' + index} {...mask} fill="rgba(24,24,27,0.92)" />)}
        {strokes.map(stroke => (
          <path key={stroke.id} d={strokePathD(stroke.points)} fill="none" stroke={stroke.color}
            strokeWidth={stroke.width} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
    )}
    {badge && badgeBox && (
      <div
        aria-hidden
        style={{
          left: `clamp(8px, ${badgeBox.x * 100}%, calc(100% - 120px))`,
          top: badgeBox.y > 0.08 ? `calc(${badgeBox.y * 100}% - 26px)` : `calc(${(badgeBox.y + badgeBox.height) * 100}% + 4px)`
        }}
        className="pointer-events-none absolute z-20 max-w-60 truncate rounded-md bg-sky-600 px-2 py-0.5 font-mono text-xs font-medium text-white shadow-sm"
      >
        {badge}
      </div>
    )}
  </>
}
