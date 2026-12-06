/**
 * 上下文地图 / 方格（详情弹窗）。
 *
 * 对齐 magpie 的交互：地图瓦片带 3px 缝、小占比垫最小面积、类内条目放不下就退回整块；
 * 悬停时同类高亮、其余淡出，并弹出「色点 + 名称 + token + 占比 + 条目」浮卡；
 * 方格按窗口缩放已用格，悬停定位到条目并高亮该条目的全部格子。
 * 布局算法在 `@shared/context/math`，这里只做测量、绘制与交互。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ContextPart, ContextPartKind } from '@/env.d'
import { layoutCells, layoutTiles, type ContextMapTile } from '@shared/context/math'
import { cn } from 'cn'
import { formatTokens } from '@/lib/format-tokens'
import { CONTEXT_KIND_LABEL, CONTEXT_KIND_VAR } from './palette'

interface OpenTarget {
  part: ContextPart
  item?: string
}

interface Props {
  parts: ContextPart[]
  free: number
  look: 'map' | 'grid'
  /** 图例悬停的高亮：同类全部保留、其余淡出；地图自身悬停优先。 */
  highlight: ContextPartKind | 'free' | null
  onOpen: (target: OpenTarget) => void
}

const MAP_W = 1000
const MAP_H = 320
const GRID_CELLS = 400
const TIP_HALF = 116

interface Size {
  width: number
  height: number
}

interface Focus {
  free: boolean
  kind: ContextPartKind | null
  item: number | null
  /** 地图瓦片悬停时锁定到具体瓦片；图例高亮为 null（同类全亮）。 */
  key: string | null
}

interface Tip {
  left: number
  top: number
  above: boolean
  title: string
  sub: string
  meta?: string
  kind: ContextPartKind | null
  rows: Array<{ name: string; tokens: number }>
  more: number
}

function percent(value: number, total: number): string {
  return total > 0 ? `${Math.round((value / total) * 100)}%` : '—'
}

function basename(name: string): string {
  const at = name.lastIndexOf('/')
  return at >= 0 ? name.slice(at + 1) : name
}

export function ContextMap({ parts, free, look, highlight, onOpen }: Props) {
  const solid = useMemo(() => parts.filter((part) => part.tokens > 0), [parts])
  const byKind = useMemo(() => new Map(solid.map((part) => [part.kind, part])), [solid])
  const used = solid.reduce((sum, part) => sum + part.tokens, 0)
  const window = used + free
  const box = useRef<HTMLDivElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>({ width: MAP_W, height: MAP_H })
  const [focus, setFocus] = useState<Focus | null>(null)
  const [tip, setTip] = useState<Tip | null>(null)
  const [gridAt, setGridAt] = useState(0)

  useLayoutEffect(() => {
    const element = box.current
    if (element === null) return
    const update = () => {
      const width = element.clientWidth
      if (width <= 0) return
      setSize((previous) =>
        previous.width === width ? previous : { width, height: (width * MAP_H) / MAP_W }
      )
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [look])

  const clear = () => {
    setFocus(null)
    setTip(null)
  }

  const place = (element: HTMLElement, content: Omit<Tip, 'left' | 'top' | 'above'>): Tip | null => {
    const outer = box.current
    if (outer === null) return null
    const outerRect = outer.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    const half = Math.min(TIP_HALF, outerRect.width / 2)
    const center = rect.left - outerRect.left + rect.width / 2
    // 浮卡较高时（带条目列表）优先放瓦片下方，避免盖住弹窗标题；矮浮卡放上方。
    const estimatedHeight = 36 + content.rows.length * 16 + (content.more > 0 ? 16 : 0)
    const above = rect.top - estimatedHeight - 8 > 120
    return {
      ...content,
      left: Math.min(Math.max(center, half), Math.max(half, outerRect.width - half)),
      top: above ? rect.top - outerRect.top - 8 : rect.bottom - outerRect.top + 8,
      above
    }
  }

  const focusOfTile = (tile: ContextMapTile): Focus => ({
    free: tile.free,
    kind: tile.free ? null : (tile.kind as ContextPartKind),
    item: tile.free || tile.item < 0 ? null : tile.item,
    key: tile.key
  })

  const focusOfCell = (cell: { kind: string; item: number } | null): Focus =>
    cell === null
      ? { free: true, kind: null, item: null, key: null }
      : { free: false, kind: cell.kind as ContextPartKind, item: cell.item < 0 ? null : cell.item, key: null }

  const effectiveFocus: Focus | null =
    focus ??
    (highlight === null
      ? null
      : highlight === 'free'
        ? { free: true, kind: null, item: null, key: null }
        : { free: false, kind: highlight, item: null, key: null })

  const active = (tile: ContextMapTile): boolean => {
    if (effectiveFocus === null) return false
    if (effectiveFocus.free) return tile.free
    if (tile.free) return false
    if (effectiveFocus.key !== null) return tile.key === effectiveFocus.key
    return tile.kind === effectiveFocus.kind && (effectiveFocus.item === null || tile.items.includes(effectiveFocus.item))
  }

  const tipOfTile = (tile: ContextMapTile): Omit<Tip, 'left' | 'top' | 'above'> => {
    if (tile.free) {
      return {
        title: '剩余空间',
        sub: `${formatTokens(tile.tokens)} token · ${percent(tile.tokens, window)}`,
        kind: null,
        rows: [],
        more: 0
      }
    }
    const part = byKind.get(tile.kind as ContextPartKind)
    if (part === undefined) {
      return { title: '', sub: '', kind: null, rows: [], more: 0 }
    }
    const label = CONTEXT_KIND_LABEL[part.kind]
    if (tile.item >= 0) {
      const item = part.items[tile.item]
      return {
        title: item.name,
        sub: `${label} · ${formatTokens(tile.tokens)} token · ${percent(tile.tokens, used)}`,
        kind: part.kind,
        rows: [],
        more: 0
      }
    }
    const items = tile.items.map((index) => part.items[index])
    return {
      title: tile.merged ? `另外 ${items.length} 项` : label,
      sub: tile.merged
        ? `${label} · ${formatTokens(tile.tokens)} token · ${percent(tile.tokens, used)}`
        : `${formatTokens(tile.tokens)} token · ${percent(tile.tokens, used)}`,
      kind: part.kind,
      rows: items.slice(0, 5).map((item) => ({ name: item.name, tokens: item.tokens })),
      more: Math.max(0, items.length - 5)
    }
  }

  const labelOfTile = (tile: ContextMapTile): { title: string; sub: string } => {
    if (tile.free) {
      return { title: '剩余空间', sub: `${formatTokens(tile.tokens)} · ${percent(tile.tokens, window)}` }
    }
    const part = byKind.get(tile.kind as ContextPartKind)
    if (part === undefined) return { title: '', sub: '' }
    const label = CONTEXT_KIND_LABEL[part.kind]
    if (tile.item >= 0) {
      return {
        title: basename(part.items[tile.item].name),
        sub: `${formatTokens(tile.tokens)} · ${label}`
      }
    }
    if (tile.merged) {
      return { title: `另外 ${tile.items.length} 项`, sub: `${formatTokens(tile.tokens)} · ${label}` }
    }
    return { title: label, sub: `${formatTokens(tile.tokens)} · ${percent(tile.tokens, used)}` }
  }

  const tipOfCell = (cell: { kind: string; item: number } | null): Omit<Tip, 'left' | 'top' | 'above'> => {
    if (cell === null) {
      return {
        title: '剩余空间',
        sub: '',
        meta: formatTokens(free),
        kind: null,
        rows: [],
        more: 0
      }
    }
    const part = byKind.get(cell.kind as ContextPartKind)
    if (part === undefined) {
      return { title: '', sub: '', kind: null, rows: [], more: 0 }
    }
    return {
      title: CONTEXT_KIND_LABEL[part.kind],
      sub: '',
      meta: `${formatTokens(part.tokens)} · ${percent(part.tokens, used)}`,
      kind: part.kind,
      rows: part.items.slice(0, 5).map((item) => ({ name: item.name, tokens: item.tokens })),
      more: Math.max(0, part.items.length - 5)
    }
  }

  const tiles = useMemo(
    () => layoutTiles(solid, used, window, size.width, size.height),
    [solid, used, window, size.width, size.height]
  )
  const cells = useMemo(() => layoutCells(solid, used, window, GRID_CELLS), [solid, used, window])
  const columns = size.width > 0 && size.width < 520 ? 25 : 50

  const tileButton = (tile: ContextMapTile) => {
    const part = tile.free ? undefined : byKind.get(tile.kind as ContextPartKind)
    const text = labelOfTile(tile)
    const kind = tile.free ? null : (tile.kind as ContextPartKind)
    const lit = active(tile)
    const bare = tile.w < 54 || tile.h < 30
    const low = tile.h < 46
    const titleColor =
      kind === null ? undefined : `color-mix(in oklab, ${CONTEXT_KIND_VAR[kind]} 72%, var(--foreground))`
    const subColor =
      kind === null ? undefined : `color-mix(in oklab, ${CONTEXT_KIND_VAR[kind]} 42%, var(--muted-foreground))`
    const kindVar = kind === null ? null : CONTEXT_KIND_VAR[kind]
    const background =
      kindVar === null
        ? 'repeating-linear-gradient(45deg, color-mix(in oklab, var(--foreground) 8%, transparent) 0 1px, transparent 1px 6px), color-mix(in oklab, var(--foreground) 1.5%, var(--card))'
        : `color-mix(in oklab, ${kindVar} ${lit ? 19 : 11}%, var(--card))`
    const ring =
      kindVar === null
        ? `inset 0 0 0 1px color-mix(in oklab, var(--foreground) ${lit ? 22 : 9}%, transparent)`
        : `inset 0 0 0 1px color-mix(in oklab, ${kindVar} ${lit ? 48 : 24}%, transparent)`
    return (
      <button
        key={tile.key}
        type="button"
        className={cn(
          'absolute overflow-hidden rounded-md border-0 p-0 text-left',
          tile.free ? 'cursor-default' : 'cursor-pointer',
          !bare && (low ? 'px-2 py-1' : 'px-2.5 py-2')
        )}
        style={{
          left: `calc(${(tile.x / size.width) * 100}% + 1.5px)`,
          top: `calc(${(tile.y / size.height) * 100}% + 1.5px)`,
          width: `max(0px, calc(${(tile.w / size.width) * 100}% - 3px))`,
          height: `max(0px, calc(${(tile.h / size.height) * 100}% - 3px))`,
          background,
          boxShadow: ring,
          opacity: effectiveFocus !== null && !lit ? 0.32 : 1,
          transition:
            'left 500ms cubic-bezier(0.32, 0.72, 0, 1), top 500ms cubic-bezier(0.32, 0.72, 0, 1), width 500ms cubic-bezier(0.32, 0.72, 0, 1), height 500ms cubic-bezier(0.32, 0.72, 0, 1), background-color 180ms ease, box-shadow 180ms ease, opacity 180ms ease'
        }}
        aria-label={`${text.title}，${text.sub}${tile.free ? '' : '，点击查看原文'}`}
        tabIndex={tile.free ? -1 : 0}
        onClick={
          tile.free || part === undefined
            ? undefined
            : () => {
                const item = tile.item >= 0 ? part.items[tile.item] : undefined
                onOpen({ part, item: item?.name })
              }
        }
        onPointerEnter={(event) => {
          setFocus(focusOfTile(tile))
          setTip(place(event.currentTarget, tipOfTile(tile)))
        }}
        onFocus={(event) => {
          setFocus(focusOfTile(tile))
          setTip(place(event.currentTarget, tipOfTile(tile)))
        }}
        onBlur={clear}
      >
        {!bare && (
          <span className="flex h-full min-w-0 flex-col">
            <b
              className={cn(
                'block truncate text-xs leading-tight font-medium',
                kind === null && 'text-muted-foreground'
              )}
              style={{ color: titleColor }}
            >
              {text.title}
            </b>
            {!low && (
              <span
                className={cn('mt-0.5 block truncate text-xs leading-tight', kind === null && 'text-muted-foreground')}
                style={{ color: subColor }}
              >
                {text.sub}
              </span>
            )}
          </span>
        )}
      </button>
    )
  }

  return (
    <div
      ref={box}
      className="relative w-full"
      style={look === 'map' ? { aspectRatio: `${MAP_W} / ${MAP_H}` } : undefined}
      onPointerLeave={clear}
    >
      {look === 'map' ? (
        tiles.map(tileButton)
      ) : (
        <div
          ref={grid}
          className="grid w-full gap-0.5"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
          role="group"
          aria-label="上下文方格"
        >
          {cells.map((cell, index) => {
            const part = cell === null ? undefined : byKind.get(cell.kind as ContextPartKind)
            const current = effectiveFocus
            const matches =
              current !== null &&
              (current.free
                ? cell === null
                : cell !== null &&
                  cell.kind === current.kind &&
                  (current.item === null || cell.item === current.item))
            const dim = current !== null && !matches
            const scaled = current !== null && current.item !== null && matches
            return (
              <button
                key={index}
                type="button"
                className={cn(
                  'aspect-square min-w-0 rounded-[2px] border-0 p-0 transition duration-150',
                  cell === null ? 'cursor-default bg-muted' : 'cursor-pointer'
                )}
                style={{
                  backgroundColor: cell === null ? undefined : CONTEXT_KIND_VAR[cell.kind as ContextPartKind],
                  opacity: dim ? 0.16 : 1,
                  transform: scaled ? 'scale(1.12)' : undefined
                }}
                tabIndex={index === gridAt ? 0 : -1}
                aria-label={
                  cell === null
                    ? '剩余空间'
                    : `${CONTEXT_KIND_LABEL[cell.kind as ContextPartKind]}${cell.item >= 0 && part !== undefined ? `：${part.items[cell.item].name}` : ''}`
                }
                onClick={() => {
                  if (cell !== null && part !== undefined) {
                    onOpen({ part, item: cell.item >= 0 ? part.items[cell.item].name : undefined })
                  }
                }}
                onPointerEnter={(event) => {
                  setFocus(focusOfCell(cell))
                  setTip(place(event.currentTarget, tipOfCell(cell)))
                }}
                onFocus={(event) => {
                  setGridAt(index)
                  setFocus(focusOfCell(cell))
                  setTip(place(event.currentTarget, tipOfCell(cell)))
                }}
                onBlur={clear}
                onKeyDown={(event) => {
                  let delta = 0
                  if (event.key === 'ArrowRight') delta = 1
                  else if (event.key === 'ArrowLeft') delta = -1
                  else if (event.key === 'ArrowUp') delta = -columns
                  else if (event.key === 'ArrowDown') delta = columns
                  if (delta === 0) return
                  event.preventDefault()
                  const next = Math.max(0, Math.min(cells.length - 1, index + delta))
                  setGridAt(next)
                  const target = grid.current?.children[next]
                  if (target instanceof HTMLElement) target.focus()
                }}
              />
            )
          })}
        </div>
      )}

      {tip !== null && (
        <div
          className="pointer-events-none absolute z-20 w-max max-w-64 min-w-44 rounded-lg bg-popover px-2.5 py-2 text-xs shadow-md ring-1 ring-foreground/10"
          style={{
            left: tip.left,
            top: tip.top,
            transform: tip.above ? 'translate(-50%, -100%)' : 'translate(-50%, 0)'
          }}
        >
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                'size-2 shrink-0 rounded-[2.5px]',
                tip.kind === null ? 'bg-foreground/15' : ''
              )}
              style={tip.kind === null ? undefined : { background: CONTEXT_KIND_VAR[tip.kind] }}
            />
            <b className="min-w-0 flex-1 truncate">{tip.title}</b>
            {tip.meta !== undefined && (
              <span className="shrink-0 pl-2 text-muted-foreground tabular-nums">{tip.meta}</span>
            )}
          </div>
          {tip.sub !== '' && <p className="mt-0.5 text-muted-foreground">{tip.sub}</p>}
          {tip.rows.length > 0 && (
            <div className="mt-1 flex flex-col gap-0.5">
              {tip.rows.map((row, index) => (
                <div key={`${index}:${row.name}`} className="flex gap-2">
                  <span className="min-w-0 flex-1 break-words text-muted-foreground">{row.name}</span>
                  <span className="shrink-0 tabular-nums">{formatTokens(row.tokens)}</span>
                </div>
              ))}
              {tip.more > 0 && <span className="text-muted-foreground">另外 {tip.more} 项</span>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
