/** 可复用的视图路线高亮配置：任意视图可按需登记完整端到端路线（允许共享中间节点与连线）。 */
import type { ViewId } from './视图'

export type RouteTone = 'route1' | 'route2' | 'route3'
export type RouteDash = 'solid' | 'dashed' | 'dotted'

export interface RoutePath {
  id: string
  /** 路线按钮标签（如「内部回归闭环」）。 */
  label: string
  /** 选中该路线时展示的一句话流转说明。 */
  summary: string
  tone: RouteTone
  /** 在「全部路线」视图下用于区分多条并行分支；单选聚焦该路线时前向主线统一实线高亮。 */
  dash: RouteDash
  /** 该完整路线经过的全部叶子节点 ID（允许与其他路线共享中间节点）。 */
  nodes: readonly string[]
  /** 该完整路线经过的全部连线（`source>target`，允许与其他路线共享）。 */
  edges: readonly string[]
}

export interface ViewRoutePlan {
  title: string
  routes: readonly RoutePath[]
}

export interface RouteHighlightState {
  plan: ViewRoutePlan
  /** `null` 表示同时展示全部路线；否则高亮并聚焦指定路线 ID 的完整链路。 */
  activeRouteId: string | null
}

export const viewRoutePlans: Partial<Record<ViewId, ViewRoutePlan>> = {
  harnessBenchmark: {
    title: '选择一条路线，高亮从题源到报告的完整链路',
    routes: [
      {
        id: 'internal',
        label: '内部回归闭环',
        summary: '内部评测 → 隔离与分配 → Cogent 无头引擎 → 证据收集与计量 ⇅ 独立判分 → 逐题结果表 → 内部改善报告 / 归因与离线复评',
        tone: 'route1',
        dash: 'solid',
        nodes: [
          'ev.s.priv',
          'ev.gate',
          'ev.t.ho',
          'ev.g.e',
          'ev.g.c',
          'ev.results',
          'ev.l.internal',
          'ev.l.fx',
        ],
        edges: [
          'ev.s.priv>ev.gate',
          'ev.gate>ev.t.ho',
          'ev.t.ho>ev.g.e',
          'ev.g.e>ev.g.c',
          'ev.g.e>ev.results',
          'ev.g.c>ev.results',
          'ev.results>ev.l.internal',
          'ev.results>ev.l.fx',
          'ev.l.fx>ev.g.c',
          'ev.l.fx>ev.s',
        ],
      },
      {
        id: 'headless-public',
        label: '公开无头横评',
        summary: '公开无头基准 → 隔离与分配 → 主流产品对照 → 证据收集与计量 ⇅ 独立判分 → 逐题结果表 → 公开横评报告',
        tone: 'route2',
        dash: 'dashed',
        nodes: [
          'ev.s.pub',
          'ev.gate',
          'ev.t.pr',
          'ev.g.e',
          'ev.g.c',
          'ev.results',
          'ev.l.public',
        ],
        edges: [
          'ev.s.pub>ev.gate',
          'ev.gate>ev.t.pr',
          'ev.t.pr>ev.g.e',
          'ev.g.e>ev.g.c',
          'ev.g.e>ev.results',
          'ev.g.c>ev.results',
          'ev.results>ev.l.public',
        ],
      },
      {
        id: 'web-public',
        label: '公开网页横评',
        summary: '公开网页基准 → 隔离与分配 → Cogent 桌面与浏览器 → 证据收集与计量 ⇅ 独立判分 → 逐题结果表 → 公开横评报告',
        tone: 'route3',
        dash: 'dotted',
        nodes: [
          'ev.s.web',
          'ev.gate',
          'ev.t.dk',
          'ev.g.e',
          'ev.g.c',
          'ev.results',
          'ev.l.public',
        ],
        edges: [
          'ev.s.web>ev.gate',
          'ev.gate>ev.t.dk',
          'ev.t.dk>ev.g.e',
          'ev.g.e>ev.g.c',
          'ev.g.e>ev.results',
          'ev.g.c>ev.results',
          'ev.results>ev.l.public',
        ],
      },
    ],
  },
}
