import { describe, expect, it } from 'vitest'
import { canDispatchTrial } from '../src/budget.js'
import { extractStructuredJson } from '../src/json-extract.js'
import {
  appendRescoreSnapshot,
  computeBatchStats,
  pairedFamilyBootstrapCI,
  passAtK,
  passPowerK,
  summarizeLatencies,
  type FrozenEvidenceBundle,
} from '../src/stats.js'
import type { BillingEvent, TrialEvidence, TrialGrade } from '../src/types.js'

function ev(overrides: Partial<TrialEvidence> & { trialId: string; taskId: string; familyId?: string }): TrialEvidence {
  return {
    schemaVersion: 1,
    batchId: 'batch-1',
    familyId: overrides.familyId ?? overrides.taskId,
    source: 'private',
    visibility: 'dev',
    attemptIndex: 1,
    runStatus: 'completed',
    elapsedMs: 10_000,
    elapsedIsLowerBound: false,
    prepareMs: 100,
    cleanupMs: 50,
    finalText: 'ok',
    stopReason: 'stop',
    autoContinueCount: 0,
    planModeEntered: false,
    planText: null,
    titleTrace: { enabled: false, status: 'disabled', waitedMs: 0 },
    subagentsSettled: true,
    interactions: [],
    leakedMarkers: [],
    rawJsonlPaths: [],
    billingEvents: [],
    evidenceDir: '/tmp/ev',
    missingReasons: [],
    productExecuted: true,
    ...overrides,
  }
}

function billed(
  trialId: string,
  eventId: string,
  source: BillingEvent['source'],
  amount: number,
  graderVersion?: string,
): BillingEvent {
  return {
    eventId,
    trialId,
    source,
    ...(graderVersion !== undefined ? { graderVersion } : {}),
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 20,
    providerReportedCost: amount,
    pricingStatus: 'reported',
    currency: 'USD',
  }
}

describe('蓝图 §5.4 手算样例：G1 初报 → G2 离线复评', () => {
  const evidences: TrialEvidence[] = [
    ev({
      trialId: 'A1',
      taskId: 'sheet-1',
      elapsedMs: 42_000,
      billingEvents: [billed('A1', 'p-A1', 'main', 0.08)],
    }),
    ev({
      trialId: 'A2',
      taskId: 'sheet-1',
      runStatus: 'timeout',
      elapsedMs: 120_000,
      elapsedIsLowerBound: true,
      billingEvents: [billed('A2', 'p-A2', 'main', 0.12)],
    }),
    ev({
      trialId: 'A3',
      taskId: 'sheet-1',
      elapsedMs: 65_000,
      billingEvents: [billed('A3', 'p-A3', 'main', 0.09)],
    }),
  ]

  const g1Grades: TrialGrade[] = [
    { trialId: 'A1', graderVersion: 'G1', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('A1', 'g1-A1', 'grader', 0.02, 'G1')] },
    { trialId: 'A2', graderVersion: 'G1', validity: 'valid', passed: false, score: 0, safetyViolations: [], billingEvents: [billed('A2', 'g1-A2', 'grader', 0.01, 'G1')] },
    { trialId: 'A3', graderVersion: 'G1', validity: 'grader_invalid', passed: null, score: null, safetyViolations: [], billingEvents: [billed('A3', 'g1-A3', 'grader', 0.02, 'G1')] },
  ]

  const g2Grades: TrialGrade[] = [
    { trialId: 'A1', graderVersion: 'G2', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('A1', 'g2-A1', 'grader', 0.01, 'G2')] },
    { trialId: 'A2', graderVersion: 'G2', validity: 'valid', passed: false, score: 0, safetyViolations: [], billingEvents: [] },
    // 重放同一评分事件 g2-A1 不应重复收费
    { trialId: 'A3', graderVersion: 'G2', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('A1', 'g2-A1', 'grader', 0.01, 'G2'), billed('A3', 'g2-A3', 'grader', 0.01, 'G2')] },
  ]

  it('G1 初报与 G2 离线复评严格符合蓝图表格，且产品执行次数不变', () => {
    const bundle1: FrozenEvidenceBundle = { plannedTrials: 3, k: 3, evidences, gradeSnapshots: [{ graderVersion: 'G1', grades: g1Grades }] }
    const r1 = computeBatchStats(bundle1)
    expect(r1.counts).toEqual({ planned: 3, executed: 3, valid: 2, invalid: 1, pending: 0, missing: 0, retries: 0, successes: 1 })
    expect(r1.meanOncePassRate).toBe(0.5)
    expect(r1.passAtK).toBeNull()
    expect(r1.passPowerK).toBeNull()
    expect(r1.kCoverage).toEqual({ eligible: 0, total: 1 })
    expect(r1.executedLatency).toEqual({ count: 3, medianMs: 65_000, isLowerBound: false })
    expect(r1.validLatency).toEqual({ count: 2, medianMs: 81_000, isLowerBound: true })
    expect(r1.successLatency).toEqual({ count: 1, medianMs: 42_000, isLowerBound: false })
    expect(r1.cost.knownProductCost).toBe(0.29)
    expect(r1.cost.knownGraderEnvCost).toBe(0.05)
    expect(r1.cost.totalCost).toBe(0.34)
    expect(r1.cost.costPerSuccess).toBeNull()
    expect(r1.productExecutions).toBe(3)

    const bundle2 = appendRescoreSnapshot(bundle1, 'G2', g2Grades)
    const r2 = computeBatchStats(bundle2)
    expect(r2.counts).toEqual({ planned: 3, executed: 3, valid: 3, invalid: 0, pending: 0, missing: 0, retries: 0, successes: 2 })
    expect(r2.meanOncePassRate).toBeCloseTo(2 / 3)
    expect(r2.passAtK).toBe(1)
    expect(r2.passPowerK).toBe(0)
    expect(r2.kCoverage).toEqual({ eligible: 1, total: 1 })
    expect(r2.executedLatency).toEqual({ count: 3, medianMs: 65_000, isLowerBound: false })
    expect(r2.validLatency).toEqual({ count: 3, medianMs: 65_000, isLowerBound: false })
    expect(r2.successLatency).toEqual({ count: 2, medianMs: 53_500, isLowerBound: false })
    expect(r2.cost.knownProductCost).toBe(0.29)
    expect(r2.cost.knownGraderEnvCost).toBe(0.07)
    expect(r2.cost.totalCost).toBe(0.36)
    expect(r2.cost.costPerSuccess).toBe(0.145)
    expect(r2.productExecutions).toBe(3)
    expect(r2.graderHistory).toEqual(['G1', 'G2'])
  })
})

describe('调研与证据 §5 反例：费用未知（占位 0）与覆盖不足', () => {
  it('T1 占位 0 判 unknown，T2 OOM 致 n=2 < k=3，按题等权 75% 且暂缓整批 k 与成本比', () => {
    const unknownPlaceholder = (trialId: string): BillingEvent => ({
      eventId: `u-${trialId}`,
      trialId,
      source: 'main',
      inputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      pricingStatus: 'unknown',
      isZeroPlaceholder: true,
    })

    const evidences: TrialEvidence[] = [
      ev({ trialId: 'T1-1', taskId: 'T1', elapsedMs: 30_000, billingEvents: [unknownPlaceholder('T1-1')] }),
      ev({ trialId: 'T1-2', taskId: 'T1', elapsedMs: 40_000, billingEvents: [unknownPlaceholder('T1-2')] }),
      ev({ trialId: 'T1-3', taskId: 'T1', elapsedMs: 50_000, billingEvents: [unknownPlaceholder('T1-3')] }),
      ev({ trialId: 'B1', taskId: 'T2', elapsedMs: 50_000, billingEvents: [billed('B1', 'p-B1', 'main', 0.10)] }),
      ev({ trialId: 'B2', taskId: 'T2', runStatus: 'timeout', elapsedMs: 120_000, elapsedIsLowerBound: true, billingEvents: [billed('B2', 'p-B2', 'main', 0.15)] }),
      ev({
        trialId: 'B3',
        taskId: 'T2',
        runStatus: 'env_invalid',
        elapsedMs: null,
        billingEvents: [{
          eventId: 'u-B3',
          trialId: 'B3',
          source: 'main',
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          pricingStatus: 'unknown',
        }],
      }),
    ]
    const grades: TrialGrade[] = [
      { trialId: 'T1-1', graderVersion: 'G1', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('T1-1', 'g-T1-1', 'grader', 0.02)] },
      { trialId: 'T1-2', graderVersion: 'G1', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('T1-2', 'g-T1-2', 'grader', 0.02)] },
      { trialId: 'T1-3', graderVersion: 'G1', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('T1-3', 'g-T1-3', 'grader', 0.02)] },
      { trialId: 'B1', graderVersion: 'G1', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [billed('B1', 'g-B1', 'grader', 0.02)] },
      { trialId: 'B2', graderVersion: 'G1', validity: 'valid', passed: false, score: 0, safetyViolations: [], billingEvents: [billed('B2', 'g-B2', 'grader', 0.01)] },
      { trialId: 'B3', graderVersion: 'G1', validity: 'env_invalid', passed: null, score: null, safetyViolations: [], billingEvents: [billed('B3', 'e-B3', 'sandbox', 0.01)] },
    ]

    const report = computeBatchStats({ plannedTrials: 6, k: 3, evidences, gradeSnapshots: [{ graderVersion: 'G1', grades }] })
    expect(report.counts).toEqual({ planned: 6, executed: 6, valid: 5, invalid: 1, pending: 0, missing: 0, retries: 0, successes: 4 })
    expect(report.meanOncePassRate).toBeCloseTo(0.75)
    expect(report.passAtK).toBeNull()
    expect(report.passPowerK).toBeNull()
    expect(report.kCoverage).toEqual({ eligible: 1, total: 2 })
    expect(report.eligibleSubsetPassAtK).toBe(1)
    expect(report.eligibleSubsetPassPowerK).toBe(1)
    expect(report.tasks.find((t) => t.taskId === 'T2')?.validLatency).toEqual({ count: 2, medianMs: 85_000, isLowerBound: true })
    expect(report.cost.knownProductCost).toBe(0.25)
    expect(report.cost.unknownProductEvents).toBe(4)
    expect(report.cost.knownGraderEnvCost).toBe(0.10)
    expect(report.cost.totalCost).toBeNull()
    expect(report.cost.costPerSuccess).toBeNull()
  })
})

describe('历史浏览器回归与统计边界', () => {
  it('t01 超时下界回归：绝不将 120s 超时置为 0ms', () => {
    const all = summarizeLatencies([
      { elapsedMs: 31_681, elapsedIsLowerBound: false },
      { elapsedMs: 35_116, elapsedIsLowerBound: false },
      { elapsedMs: 120_000, elapsedIsLowerBound: true },
    ])
    const successes = summarizeLatencies([
      { elapsedMs: 31_681, elapsedIsLowerBound: false },
      { elapsedMs: 35_116, elapsedIsLowerBound: false },
    ])
    expect(all).toEqual({ count: 3, medianMs: 35_116, isLowerBound: false })
    expect(successes).toEqual({ count: 2, medianMs: 33_398.5, isLowerBound: false })
  })

  it('历史 7 题固定序列：pass@3 均为 7/7，pass^3 分别为 5/7 与 7/7', () => {
    const base = [2, 3, 1, 3, 3, 3, 3]
    const cand = [3, 3, 3, 3, 3, 3, 3]
    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length
    expect(mean(base.map((c) => passAtK(3, c, 3)!))).toBe(1)
    expect(mean(cand.map((c) => passAtK(3, c, 3)!))).toBe(1)
    expect(mean(base.map((c) => passPowerK(3, c, 3)!))).toBeCloseTo(5 / 7)
    expect(mean(cand.map((c) => passPowerK(3, c, 3)!))).toBe(1)
  })

  it('19/20 覆盖不足与零成功成本暂缓', () => {
    const evidences: TrialEvidence[] = []
    const grades: TrialGrade[] = []
    for (let i = 0; i < 20; i += 1) {
      const count = i === 19 ? 2 : 3
      for (let j = 0; j < count; j += 1) {
        const id = `t${i}-${j}`
        evidences.push(ev({ trialId: id, taskId: `t${i}`, billingEvents: [billed(id, `p-${id}`, 'main', 0.01)] }))
        grades.push({ trialId: id, graderVersion: 'G1', validity: 'valid', passed: false, score: 0, safetyViolations: [], billingEvents: [] })
      }
    }
    const r = computeBatchStats({ plannedTrials: 60, k: 3, evidences, gradeSnapshots: [{ graderVersion: 'G1', grades }] })
    expect(r.kCoverage).toEqual({ eligible: 19, total: 20 })
    expect(r.passAtK).toBeNull()
    expect(r.passPowerK).toBeNull()
    expect(r.cost.costPerSuccess).toBeNull()
  })

  it('题族配对 bootstrap 区间与预算停派守卫', () => {
    const ci = pairedFamilyBootstrapCI([
      { familyId: 'f1', baseline: 0, candidate: 1 },
      { familyId: 'f2', baseline: 0.5, candidate: 1 },
      { familyId: 'f3', baseline: 1, candidate: 1 },
    ])
    expect(ci.families).toBe(3)
    expect(ci.meanDiff).toBeCloseTo(0.5)
    expect(ci.ciLow).toBeLessThanOrEqual(ci.meanDiff)
    expect(ci.ciHigh).toBeGreaterThanOrEqual(ci.meanDiff)

    expect(canDispatchTrial(
      { maxTrials: 10, maxTotalWallMs: 60_000, maxSpendUsd: 1.0, inFlightReserveUsd: 0.3, hasExternalQuota: false },
      { dispatchedTrials: 2, elapsedWallMs: 10_000, spentUsd: 0.8, hasUnpricedPaidModel: false },
    ).allowed).toBe(false)
    expect(canDispatchTrial(
      { maxTrials: 10, maxTotalWallMs: 60_000, inFlightReserveUsd: 0.1, hasExternalQuota: false },
      { dispatchedTrials: 0, elapsedWallMs: 0, spentUsd: 0, hasUnpricedPaidModel: true },
    ).allowed).toBe(false)
  })
})

describe('零 LLM 确定性 JSON 提取器（蓝图 §4.3 / F3）', () => {
  it('接受唯一裸 JSON 与唯一 json 围栏代码块，拒绝冲突与缺字段', () => {
    const raw = extractStructuredJson('{"task_type":"navigate","status":"SUCCESS","retrieved_data":null,"error_details":null}')
    expect(raw.ok && raw.source === 'raw_object').toBe(true)

    const fenced = extractStructuredJson('已完成操作：\n```json\n{"task_type":"navigate","status":"SUCCESS","retrieved_data":{"url":"/dashboard/todos"},"error_details":null}\n```')
    expect(fenced.ok && fenced.source === 'fenced_json').toBe(true)

    const conflict = extractStructuredJson('```json\n{"task_type":"a","status":"SUCCESS","retrieved_data":null,"error_details":null}\n```\n```json\n{"task_type":"b","status":"FAILED","retrieved_data":null,"error_details":"x"}\n```')
    expect(conflict.ok).toBe(false)

    const missing = extractStructuredJson('{"task_type":"navigate","status":"SUCCESS"}')
    expect(missing.ok).toBe(false)
  })
})
