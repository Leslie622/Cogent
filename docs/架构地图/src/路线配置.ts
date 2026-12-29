/** 可复用的视图路线高亮配置：任意视图可按需登记完整端到端路线（允许共享中间节点与连线）。 */
import type { ViewId } from './视图'

export const routeTones = ['route1', 'route2', 'route3', 'route4', 'route5'] as const
export type RouteTone = typeof routeTones[number]
export type RouteDash = 'solid' | 'dashed' | 'dotted'

export interface RoutePath {
  id: string
  /** 路线按钮标签。 */
  label: string
  /** 选中该路线时展示的一句话流转说明。 */
  summary: string
  /** 选中路线后右栏默认显示的判分卡。 */
  detailNode?: string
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

// 选中任务时保留共用的取证、复测和取舍分支，便于顺着证据查到决定。
const sharedNodes = [
  'ev.analysis.clients', 'ev.analysis.evidence', 'ev.analysis.cause', 'ev.analysis.change', 'ev.analysis.regression',
  'ev.outcome.missing', 'ev.outcome.regrade', 'ev.outcome.stop', 'ev.outcome.revert', 'ev.outcome.keep',
]
const sharedEdges = [
  'ev.analysis.clients>ev.analysis.evidence',
  'ev.analysis.evidence>ev.analysis.cause',
  'ev.analysis.cause>ev.analysis.change',
  'ev.analysis.change>ev.analysis.regression',
  'ev.analysis.clients>ev.outcome.missing',
  'ev.analysis.evidence>ev.outcome.regrade',
  'ev.analysis.cause>ev.outcome.stop',
  'ev.analysis.change>ev.outcome.revert',
  'ev.analysis.regression>ev.outcome.revert',
  'ev.analysis.regression>ev.outcome.keep',
]

function evaluationRoute(id: string, label: string, tone: RouteTone, dash: RouteDash, summary: string): RoutePath {
  const scenario = `ev.scenario.${id}`
  const check = `ev.check.${id}`
  return {
    id, label, tone, dash, summary,
    nodes: [scenario, check, ...sharedNodes],
    edges: [`${scenario}>${check}`, `${check}>ev.analysis.evidence`, ...sharedEdges],
  }
}

function officeRoute(id: string, label: string, tone: RouteTone, dash: RouteDash, summary: string): RoutePath {
  const file = `artifact.file.${id}`
  const score = `artifact.score.${id}`
  return {
    id, label, tone, dash, summary,
    detailNode: score,
    nodes: [file, score, 'artifact.result.review', 'artifact.result.combine', 'artifact.result.costs', 'artifact.result.evidence'],
    edges: [
      `${file}>${score}`, `${score}>artifact.result.combine`,
      'artifact.result.review>artifact.result.combine',
      'artifact.result.combine>artifact.result.costs',
      'artifact.result.costs>artifact.result.evidence',
    ],
  }
}

export const viewRoutePlans: Partial<Record<ViewId, ViewRoutePlan>> = {
  harnessBenchmark: {
    title: '同一任务比较四端，核验分项结果和执行轨迹后查找用户损失，再验证 Cogent 的改动。',
    routes: [
      evaluationRoute('tools', '工具执行', 'route1', 'solid', '固定调用，核对命令等待、截断和错误恢复。'),
      evaluationRoute('context', '上下文管理', 'route2', 'dashed', '对齐逐轮历史，核实内容保留、重复读取与真实用量。'),
      evaluationRoute('office', '办公产物', 'route3', 'solid', '按交付格式分别验收 DOCX、PDF、PPTX、XLSX，保留同一次任务的成本。'),
      evaluationRoute('terminal', '终端任务', 'route4', 'dashed', '复原工作区，检查产物、退出状态和失败子项。'),
      evaluationRoute('web', '网页操作', 'route5', 'dotted', '复原页面和账户状态，核对前台展示、业务结果与重复提交。'),
    ],
  },
  officeBenchmark: {
    title: '按本次交付的格式选用检查项。多文件共用一次执行记录，四端专项尚在规划。',
    routes: [
      officeRoute('docx', 'DOCX', 'route2', 'solid', '按原材料复核事实与数字，确认正文、表格仍可编辑，盲审行文。'),
      officeRoute('pdf', 'PDF', 'route5', 'dashed', '逐页核对定稿和渲染结果。指定归档或无障碍要求时再检查合规性。'),
      officeRoute('pptx', 'PPTX', 'route3', 'solid', '分别评价内容、设计和叙事，独立检查对象编辑与图表数据联动。'),
      officeRoute('xlsx', 'XLSX', 'route1', 'dotted', '统一引擎重算，再更换输入，复核公式、图表与非目标区域。'),
    ],
  },
}
