/** 原始 pi JSONL 计量真源解析器：不依赖 SQLite usage.summary 缓存，严格区分实报/估价/未知。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BillingEvent, BillingSource, TokenPriceTable } from './types.js'

const AUTO_CONTINUE_PREFIX = '[cogent:continue]'

interface RawUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  cost?: {
    total?: number
    totalFromProvider?: boolean
  }
}

interface RawEntry {
  type?: string
  id?: string
  kind?: string
  message?: {
    role?: string
    content?: unknown
    usage?: RawUsage
  }
  usage?: RawUsage
}

export interface RawJsonlScanResult {
  rawJsonlPaths: string[]
  billingEvents: BillingEvent[]
  autoContinueCount: number
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function optNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'object' && block !== null && 'type' in block && (block as { type?: unknown }).type === 'text') {
        const text = (block as { text?: unknown }).text
        return typeof text === 'string' ? text : ''
      }
      return ''
    })
    .join('\n')
}

export function classifyUsageCost(
  trialId: string,
  eventId: string,
  source: BillingSource,
  usage: RawUsage,
  priceTable?: TokenPriceTable,
): BillingEvent {
  const inputTokens = num(usage.input)
  const cacheReadTokens = num(usage.cacheRead)
  const cacheWriteTokens = num(usage.cacheWrite)
  const outputTokens = num(usage.output)
  const reasoningTokens = optNum(usage.reasoning)
  const reasoningField = reasoningTokens !== undefined ? { reasoningTokens } : {}
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens

  const reported = usage.cost
  if (reported?.totalFromProvider === true && typeof reported.total === 'number' && Number.isFinite(reported.total) && reported.total >= 0) {
    return {
      eventId,
      trialId,
      source,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      ...reasoningField,
      providerReportedCost: reported.total,
      pricingStatus: 'reported',
      currency: 'USD',
      isZeroPlaceholder: false,
    }
  }

  if (priceTable !== undefined) {
    const estimatedCost =
      (inputTokens * priceTable.inputPerMillion
        + cacheReadTokens * priceTable.cacheReadPerMillion
        + cacheWriteTokens * priceTable.cacheWritePerMillion
        + outputTokens * priceTable.outputPerMillion) / 1_000_000
    return {
      eventId,
      trialId,
      source,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      ...reasoningField,
      estimatedCost,
      pricingStatus: 'estimated',
      currency: priceTable.currency,
      priceTableVersion: priceTable.version,
      isZeroPlaceholder: false,
    }
  }

  // 无实报且无价表：哪怕原始记录落盘了 0，只要有正 token 或来源不明，一律记为 unknown。
  const isZeroPlaceholder = reported?.total === 0 && reported.totalFromProvider !== true && totalTokens > 0
  return {
    eventId,
    trialId,
    source,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    ...reasoningField,
    pricingStatus: 'unknown',
    isZeroPlaceholder,
    note: isZeroPlaceholder ? '账本占位 0（端点未实报且无价表），禁止计作免费' : '缺少端点实报金额与价表',
  }
}

export function dedupeBillingEvents(events: readonly BillingEvent[]): BillingEvent[] {
  const seen = new Map<string, BillingEvent>()
  for (const event of events) {
    if (!seen.has(event.eventId)) {
      seen.set(event.eventId, event)
    }
  }
  return [...seen.values()]
}

function collectJsonlFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.jsonl')) out.push(full)
    }
  }
  walk(rootDir)
  return out.sort()
}

function normalizeBillingSource(rawKind: string | undefined, isSubagent: boolean): BillingSource {
  if (rawKind === 'aux_title') return 'aux_title'
  if (rawKind === 'compaction' || rawKind === 'summary') return 'compaction'
  if (rawKind === 'tool') return 'tool'
  if (rawKind === 'retry') return 'retry'
  return isSubagent ? 'subagent' : 'main'
}

export function parseRawJsonlContent(
  trialId: string,
  fileId: string,
  content: string,
  isSubagent: boolean,
  priceTable?: TokenPriceTable,
): { billingEvents: BillingEvent[]; autoContinueCount: number } {
  const billingEvents: BillingEvent[] = []
  let autoContinueCount = 0

  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? ''
    if (!line) continue
    let entry: RawEntry
    try {
      entry = JSON.parse(line) as RawEntry
    } catch {
      continue
    }

    const entryId = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `line-${i + 1}`
    if (entry.type === 'message' && entry.message !== undefined) {
      const msg = entry.message
      if (msg.role === 'user') {
        const text = extractText(msg.content).trimStart()
        if (text.startsWith(AUTO_CONTINUE_PREFIX)) {
          autoContinueCount += 1
        }
        continue
      }
      if (msg.role === 'assistant' && msg.usage !== undefined) {
        billingEvents.push(
          classifyUsageCost(
            trialId,
            `${fileId}:${entryId}:assistant`,
            isSubagent ? 'subagent' : 'main',
            msg.usage,
            priceTable,
          ),
        )
        continue
      }
      if (msg.role === 'toolResult' && msg.usage !== undefined) {
        billingEvents.push(
          classifyUsageCost(
            trialId,
            `${fileId}:${entryId}:tool`,
            'tool',
            msg.usage,
            priceTable,
          ),
        )
      }
      continue
    }

    if (entry.type === 'usage' && entry.usage !== undefined) {
      billingEvents.push(
        classifyUsageCost(
          trialId,
          `${fileId}:${entryId}:usage`,
          normalizeBillingSource(entry.kind, isSubagent),
          entry.usage,
          priceTable,
        ),
      )
      continue
    }

    if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage !== undefined) {
      billingEvents.push(
        classifyUsageCost(
          trialId,
          `${fileId}:${entryId}:${entry.type}`,
          'compaction',
          entry.usage,
          priceTable,
        ),
      )
    }
  }

  return { billingEvents, autoContinueCount }
}

/** 扫描 COGENT_HOME 下的主会话与子会话全部原始 pi JSONL 转录。 */
export function scanCogentRawJsonl(
  cogentHomeDir: string,
  trialId: string,
  priceTable?: TokenPriceTable,
): RawJsonlScanResult {
  const piDir = join(cogentHomeDir, 'pi')
  const mainFiles = collectJsonlFiles(join(piDir, 'sessions'))
  const subagentFiles = collectJsonlFiles(join(piDir, 'subagents'))
  const rawJsonlPaths = [...mainFiles, ...subagentFiles]
  const allEvents: BillingEvent[] = []
  let autoContinueCount = 0

  for (const file of mainFiles) {
    const parsed = parseRawJsonlContent(trialId, `main:${file}`, readFileSync(file, 'utf8'), false, priceTable)
    allEvents.push(...parsed.billingEvents)
    autoContinueCount += parsed.autoContinueCount
  }
  for (const file of subagentFiles) {
    const parsed = parseRawJsonlContent(trialId, `sub:${file}`, readFileSync(file, 'utf8'), true, priceTable)
    allEvents.push(...parsed.billingEvents)
    autoContinueCount += parsed.autoContinueCount
  }

  return {
    rawJsonlPaths,
    billingEvents: dedupeBillingEvents(allEvents),
    autoContinueCount,
  }
}
