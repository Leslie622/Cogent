/**
 * 存储分区的纯呈现逻辑（archive-view 同款定位）：main 的 storage:usage 只回
 * 顶层条目字节数的事实，归类成展示分类、明细行、字节格式化都在这里，单测钉
 * 行为。归类学 zcode storageCatalog（前缀规则单一事实源），但 ~/.cogent
 * 顶层布局小而稳定（见 docs/模块/工作区与项目.md 存储根一节），按整目录名
 * 归类即可。
 *
 * 展示边界：明细按分类聚合，不铺顶层文件名。凭据 / 供应商 / 审批 / MCP 票据
 * 等配置文件与未识别条目一律落进「其他」，用户只能在界面看到汇总字节数，
 * 不暴露任何敏感文件的存在或名称。
 */
import type { StorageUsageEntry } from '@/env.d'

/**
 * 展示分类 id：前七类对应存储根里的用户数据，other 收纳配置、项目、临时文件
 * 与未识别条目（含敏感配置），固定在分段条与明细的最后。
 */
export type StorageCategoryId =
  | 'sessions'
  | 'attachments'
  | 'workspace'
  | 'search'
  | 'inspect'
  | 'engine'
  | 'plugins'
  | 'other'

/**
 * 分类元数据：label 供图例与 aria，hint 是明细行的补充说明，swatch 是分段条/
 * 图例圆点的底色类。色相直接取应用图表令牌（--chart-1…7）：明暗两档由
 * tokens.css 统一切换，和上下文构成条、用量图表保持同一套低饱和色系；
 * other 用主题灰 token（语义上是「余量」，不属于数据类别）。
 */
export const STORAGE_CATEGORIES: Record<
  StorageCategoryId,
  { label: string; hint: string; swatch: string }
> = {
  sessions: { label: '会话转录', hint: '会话正文与事件记录', swatch: 'bg-chart-7' },
  attachments: { label: '附件', hint: '受管文件、草稿与解析结果', swatch: 'bg-chart-5' },
  workspace: {
    label: '工作区与产物',
    hint: '草稿工作区、交付产物与变更快照',
    swatch: 'bg-chart-4',
  },
  search: { label: '搜索与统计', hint: '全文检索索引与用量账本', swatch: 'bg-chart-2' },
  inspect: { label: '观测日志', hint: '运行时观测与诊断记录', swatch: 'bg-chart-6' },
  engine: { label: '引擎数据', hint: '模型运行数据与内置运行时', swatch: 'bg-chart-1' },
  plugins: { label: '插件', hint: '插件包、内置资源与插件数据', swatch: 'bg-chart-3' },
  other: {
    label: '其他',
    hint: '配置、项目、临时文件与未归类数据',
    swatch: 'bg-muted-foreground/40',
  },
}

/** 分段条与明细的稳定声明序（平字节时的次序依据） */
const CATEGORY_ORDER = Object.keys(STORAGE_CATEGORIES) as StorageCategoryId[]

/**
 * 顶层条目名 → 分类（整目录名匹配）。除下面明确列出的用户数据外，所有
 * 顶层文件（settings.json / credentials.json / custom-providers.json /
 * approvals.json / mcp-access.json …）、projects / file-roots / tmp 与未识别
 * 目录都归 other：明细不暴露敏感配置的名称，只报聚合字节数。
 */
const CATEGORY_BY_NAME: Record<string, StorageCategoryId> = {
  sessions: 'sessions',
  attachments: 'attachments',
  workspace: 'workspace',
  drafts: 'workspace',
  outputs: 'workspace',
  changes: 'workspace',
  search: 'search',
  usage: 'search',
  inspect: 'inspect',
  pi: 'engine',
  plugins: 'plugins',
}

export function categorizeEntry(name: string): StorageCategoryId {
  return CATEGORY_BY_NAME[name] ?? 'other'
}

/** 图例项（也承载分段条的段） */
export interface StorageLegendItem {
  id: StorageCategoryId
  label: string
  bytes: number
  swatch: string
}

/**
 * 分类聚合 → 图例/分段条数据：0 字节类不进（空类没有可画的段），按 bytes
 * 降序（大头在前），但 other 永远置尾（用户定调：其他是余量，不参与排序）；
 * 平字节时保持 STORAGE_CATEGORIES 声明序（Map 保插入序实现这一点）
 */
export function buildLegend(entries: StorageUsageEntry[]): StorageLegendItem[] {
  const totals = new Map<StorageCategoryId, number>()
  for (const id of CATEGORY_ORDER) totals.set(id, 0)
  for (const entry of entries) {
    const id = categorizeEntry(entry.name)
    totals.set(id, (totals.get(id) ?? 0) + entry.bytes)
  }
  return [...totals.entries()]
    .filter(([, bytes]) => bytes > 0)
    .map(([id, bytes]) => ({ id, ...STORAGE_CATEGORIES[id], bytes }))
    .sort((a, b) => {
      // other 固定最后；其余按占用降序，平字节按声明序
      if (a.id === 'other') return 1
      if (b.id === 'other') return -1
      return b.bytes - a.bytes || CATEGORY_ORDER.indexOf(a.id) - CATEGORY_ORDER.indexOf(b.id)
    })
}

/**
 * 明细行：与图例同分类、同顺序，逐类报数（不再把全部余量压成一行）；
 * hint 说明该类装了什么，但不展开内部条目 —— 尤其 other 只给聚合值，
 * 不暴露凭据 / 供应商等敏感文件。
 */
export interface StorageDetailRow {
  id: StorageCategoryId
  label: string
  hint: string
  bytes: number
}

export function buildDetail(entries: StorageUsageEntry[]): StorageDetailRow[] {
  return buildLegend(entries).map((item) => ({
    id: item.id,
    label: item.label,
    hint: STORAGE_CATEGORIES[item.id].hint,
    bytes: item.bytes,
  }))
}

/**
 * 字节格式化（1024 进制）：0 字节 / 512 B / 1 KB / 305.2 MB / 2 GB。
 * 一位小数、整值去尾零 —— 参考稿口径（745.4 MB、1 GB 并存），
 * tabular-nums 由调用处负责，这里只出文本
 */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 字节'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  // B 档取整；以上一位小数并去尾零（2.0 GB → 2 GB）
  const text = unit === 0 ? String(value) : value.toFixed(1).replace(/\.0$/, '')
  return `${text} ${units[unit]}`
}
