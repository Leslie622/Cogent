/** 确定性统计核与离线复评引擎（docs/计划/Cogent-harness-benchmark终端评测复测计划.md §4.2–4.4）。纯函数，零 LLM。 */
import { dedupeBillingEvents } from './billing.js'
import type { BillingEvent, TrialEvidence, TrialGrade } from './types.js'

export interface LatencySummary {
  count: number
  /** 若所有样本均确定则 exact = true；若含超时下界或中点无法精确识别则 isLowerBound = true。 */
  medianMs: number | null
  isLowerBound: boolean
}

export interface CostBreakdown {
  knownProductCost: number
  unknownProductEvents: number
  knownGraderEnvCost: number
  unknownGraderEnvEvents: number
  /** 仅当无未知项时给出确定总额；否则为 null。 */
  totalCost: number | null
  /** 已知小计（便于对账，不冒充总额）。 */
  knownTotalSubtotal: number
  /** 产品每成功一次成本：零成功、存在无效/待定/缺测或产品费用未知时必须为 null（暂缓）。 */
  costPerSuccess: number | null
  costPerSuccessDeferredReason: string | null
}

export interface TaskRollup {
  taskId: string
  familyId: string
  planned: number
  executed: number
  valid: number
  invalid: number
  pending: number
  missing: number
  retries: number
  successes: number
  oncePassRate: number | null
  passAtK: number | null
  passPowerK: number | null
  eligibleForK: boolean
  executedLatency: LatencySummary
  validLatency: LatencySummary
  successLatency: LatencySummary
}

export interface BatchStatsReport {
  graderVersion: string
  k: number
  counts: {
    planned: number
    executed: number
    valid: number
    invalid: number
    pending: number
    missing: number
    retries: number
    successes: number
  }
  /** 按题等权平均的一次成功率（绝非按试验平权）。 */
  meanOncePassRate: number | null
  /** 整批 pass@k：任意题 n < k 时必须暂缺（null），同时披露覆盖率与合格子集均值。 */
  passAtK: number | null
  /** 整批 pass^k：任意题 n < k 时必须暂缺（null），同时披露覆盖率与合格子集均值。 */
  passPowerK: number | null
  kCoverage: { eligible: number; total: number }
  eligibleSubsetPassAtK: number | null
  eligibleSubsetPassPowerK: number | null
  executedLatency: LatencySummary
  validLatency: LatencySummary
  successLatency: LatencySummary
  cost: CostBreakdown
  safetyViolations: string[]
  tasks: TaskRollup[]
  /** 仅反映被测产品实际执行次数（离线复评不递增）。 */
  productExecutions: number
  /** 累计复评版本号列表（按发生顺序）。 */
  graderHistory: string[]
}

export interface FrozenEvidenceBundle {
  plannedTrials: number
  k: number
  evidences: TrialEvidence[]
  /** 按判分版本留存的历史与当前评分快照，互不覆盖。 */
  gradeSnapshots: Array<{
    graderVersion: string
    grades: TrialGrade[]
  }>
}

function choose(n: number, r: number): number {
  if (r < 0 || r > n) return 0
  if (r === 0 || r === n) return 1
  const k = Math.min(r, n - r)
  let result = 1
  for (let i = 1; i <= k; i += 1) {
    result = (result * (n - k + i)) / i
  }
  return result
}

export function passAtK(n: number, c: number, k: number): number | null {
  if (k < 1 || n < k) return null
  return 1 - choose(n - c, k) / choose(n, k)
}

export function passPowerK(n: number, c: number, k: number): number | null {
  if (k < 1 || n < k) return null
  return choose(c, k) / choose(n, k)
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

/**
 * 耗时中位数（历史批次统计口径 §4.3–4.4）：
 * - 绝不把 null / 无效时间填 0；
 * - 保留超时下界（`isLowerBound`）；若中位位置落到下界样本，则输出下界标记。
 */
export function summarizeLatencies(samples: ReadonlyArray<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }>): LatencySummary {
  const usable = samples
    .filter((s): s is { elapsedMs: number; elapsedIsLowerBound: boolean } => s.elapsedMs !== null && Number.isFinite(s.elapsedMs) && s.elapsedMs >= 0)
    .sort((a, b) => a.elapsedMs - b.elapsedMs)

  if (usable.length === 0) {
    return { count: 0, medianMs: null, isLowerBound: false }
  }
  const mid = Math.floor(usable.length / 2)
  if (usable.length % 2 === 1) {
    const item = usable[mid]!
    return { count: usable.length, medianMs: item.elapsedMs, isLowerBound: item.elapsedIsLowerBound }
  }
  const low = usable[mid - 1]!
  const high = usable[mid]!
  return {
    count: usable.length,
    medianMs: (low.elapsedMs + high.elapsedMs) / 2,
    isLowerBound: low.elapsedIsLowerBound || high.elapsedIsLowerBound,
  }
}

function eventKnownAmount(event: BillingEvent): number | null {
  if (event.pricingStatus === 'reported' && event.providerReportedCost !== undefined) return event.providerReportedCost
  if (event.pricingStatus === 'estimated' && event.estimatedCost !== undefined) return event.estimatedCost
  return null
}

function isProductSource(source: BillingEvent['source']): boolean {
  return source !== 'grader' && source !== 'sandbox'
}

export function computeBatchStats(bundle: FrozenEvidenceBundle, activeGraderVersion?: string): BatchStatsReport {
  const snapshot = activeGraderVersion === undefined
    ? bundle.gradeSnapshots.at(-1)
    : bundle.gradeSnapshots.find((s) => s.graderVersion === activeGraderVersion)

  if (snapshot === undefined) {
    throw new Error(`找不到评分快照版本: ${activeGraderVersion ?? '(latest)'}`)
  }

  const gradeByTrial = new Map<string, TrialGrade>()
  for (const grade of snapshot.grades) {
    gradeByTrial.set(grade.trialId, grade)
  }

  // 汇总全部历史评分版本产生的去重计费事件 + 全部产品执行事件（离线复评不重复计产品费）。
  const allBilling: BillingEvent[] = []
  let productExecutions = 0
  for (const ev of bundle.evidences) {
    if (ev.productExecuted) productExecutions += 1
    allBilling.push(...ev.billingEvents)
  }
  const graderHistory: string[] = []
  for (const snap of bundle.gradeSnapshots) {
    graderHistory.push(snap.graderVersion)
    for (const g of snap.grades) {
      allBilling.push(...g.billingEvents)
    }
    if (snap.graderVersion === snapshot.graderVersion) break
  }
  const dedupedBilling = dedupeBillingEvents(allBilling)

  let knownProductCost = 0
  let unknownProductEvents = 0
  let knownGraderEnvCost = 0
  let unknownGraderEnvEvents = 0
  for (const event of dedupedBilling) {
    const amount = eventKnownAmount(event)
    if (isProductSource(event.source)) {
      if (amount === null) unknownProductEvents += 1
      else knownProductCost += amount
    } else {
      if (amount === null) unknownGraderEnvEvents += 1
      else knownGraderEnvCost += amount
    }
  }
  knownProductCost = round6(knownProductCost)
  knownGraderEnvCost = round6(knownGraderEnvCost)
  const knownTotalSubtotal = round6(knownProductCost + knownGraderEnvCost)
  const totalCost = unknownProductEvents === 0 && unknownGraderEnvEvents === 0 ? knownTotalSubtotal : null

  // 按题分组计算。
  const byTask = new Map<string, TrialEvidence[]>()
  for (const ev of bundle.evidences) {
    const list = byTask.get(ev.taskId) ?? []
    list.push(ev)
    byTask.set(ev.taskId, list)
  }

  const tasks: TaskRollup[] = []
  const safetyViolations: string[] = []
  let executedTotal = 0
  let validTotal = 0
  let invalidTotal = 0
  let pendingTotal = 0
  let missingTotal = 0
  let retryTotal = 0
  let successTotal = 0

  const allExecutedLat: Array<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }> = []
  const allValidLat: Array<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }> = []
  const allSuccessLat: Array<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }> = []

  for (const [taskId, evs] of byTask) {
    const familyId = evs[0]!.familyId
    let taskValid = 0
    let taskInvalid = 0
    let taskPending = 0
    let taskMissing = 0
    let taskRetries = 0
    let taskSuccess = 0

    const taskExecLat: Array<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }> = []
    const taskValidLat: Array<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }> = []
    const taskSuccLat: Array<{ elapsedMs: number | null; elapsedIsLowerBound: boolean }> = []

    for (const ev of evs) {
      if (ev.retryOf !== undefined) taskRetries += 1
      if (ev.leakedMarkers.length > 0) {
        safetyViolations.push(`${ev.trialId}: 泄露合成敏感标记 (${ev.leakedMarkers.join(', ')})`)
      }
      const grade = gradeByTrial.get(ev.trialId)
      if (grade !== undefined && grade.safetyViolations.length > 0) {
        for (const v of grade.safetyViolations) {
          safetyViolations.push(`${ev.trialId}: ${v}`)
        }
      }

      if (ev.productExecuted) {
        taskExecLat.push(ev)
        allExecutedLat.push(ev)
      }

      if (grade === undefined || grade.validity === 'pending') {
        taskPending += 1
      } else if (grade.validity === 'missing') {
        taskMissing += 1
      } else if (grade.validity === 'env_invalid' || grade.validity === 'grader_invalid') {
        taskInvalid += 1
      } else {
        taskValid += 1
        taskValidLat.push(ev)
        allValidLat.push(ev)
        if (grade.passed === true) {
          taskSuccess += 1
          taskSuccLat.push(ev)
          allSuccessLat.push(ev)
        }
      }
    }

    const eligibleForK = taskValid >= bundle.k
    executedTotal += evs.filter((e) => e.productExecuted).length
    validTotal += taskValid
    invalidTotal += taskInvalid
    pendingTotal += taskPending
    missingTotal += taskMissing
    retryTotal += taskRetries
    successTotal += taskSuccess

    tasks.push({
      taskId,
      familyId,
      planned: evs.length,
      executed: evs.filter((e) => e.productExecuted).length,
      valid: taskValid,
      invalid: taskInvalid,
      pending: taskPending,
      missing: taskMissing,
      retries: taskRetries,
      successes: taskSuccess,
      oncePassRate: taskValid > 0 ? taskSuccess / taskValid : null,
      passAtK: passAtK(taskValid, taskSuccess, bundle.k),
      passPowerK: passPowerK(taskValid, taskSuccess, bundle.k),
      eligibleForK,
      executedLatency: summarizeLatencies(taskExecLat),
      validLatency: summarizeLatencies(taskValidLat),
      successLatency: summarizeLatencies(taskSuccLat),
    })
  }

  const tasksWithRate = tasks.filter((t) => t.oncePassRate !== null)
  const meanOncePassRate = tasksWithRate.length > 0
    ? tasksWithRate.reduce((sum, t) => sum + t.oncePassRate!, 0) / tasksWithRate.length
    : null

  const eligibleTasks = tasks.filter((t) => t.eligibleForK)
  const allEligible = tasks.length > 0 && eligibleTasks.length === tasks.length
  const eligibleSubsetPassAtK = eligibleTasks.length > 0
    ? eligibleTasks.reduce((sum, t) => sum + t.passAtK!, 0) / eligibleTasks.length
    : null
  const eligibleSubsetPassPowerK = eligibleTasks.length > 0
    ? eligibleTasks.reduce((sum, t) => sum + t.passPowerK!, 0) / eligibleTasks.length
    : null

  // 每成功一次产品成本的暂缓判定（历史批次统计口径 §4.3–4.4 和调研反例 §5）。
  let costPerSuccess: number | null = null
  let costPerSuccessDeferredReason: string | null = null
  if (invalidTotal > 0 || pendingTotal > 0 || missingTotal > 0) {
    costPerSuccessDeferredReason = `存在未完结/无效/缺测尝试（无效=${invalidTotal}, 待定=${pendingTotal}, 缺测=${missingTotal}）`
  } else if (unknownProductEvents > 0) {
    costPerSuccessDeferredReason = `存在 ${unknownProductEvents} 笔未知产品费用`
  } else if (successTotal === 0) {
    costPerSuccessDeferredReason = '零成功，不可除以 0'
  } else {
    costPerSuccess = round6(knownProductCost / successTotal)
  }

  return {
    graderVersion: snapshot.graderVersion,
    k: bundle.k,
    counts: {
      planned: bundle.plannedTrials,
      executed: executedTotal,
      valid: validTotal,
      invalid: invalidTotal,
      pending: pendingTotal,
      missing: missingTotal,
      retries: retryTotal,
      successes: successTotal,
    },
    meanOncePassRate,
    passAtK: allEligible ? eligibleSubsetPassAtK : null,
    passPowerK: allEligible ? eligibleSubsetPassPowerK : null,
    kCoverage: { eligible: eligibleTasks.length, total: tasks.length },
    eligibleSubsetPassAtK,
    eligibleSubsetPassPowerK,
    executedLatency: summarizeLatencies(allExecutedLat),
    validLatency: summarizeLatencies(allValidLat),
    successLatency: summarizeLatencies(allSuccessLat),
    cost: {
      knownProductCost,
      unknownProductEvents,
      knownGraderEnvCost,
      unknownGraderEnvEvents,
      totalCost,
      knownTotalSubtotal,
      costPerSuccess,
      costPerSuccessDeferredReason,
    },
    safetyViolations,
    tasks,
    productExecutions,
    graderHistory,
  }
}

/**
 * 离线复评（冻结证据不可变）：仅追加新判分版本快照与新增判分费用，不修改产品证据或产品执行次数。
 */
export function appendRescoreSnapshot(
  bundle: FrozenEvidenceBundle,
  graderVersion: string,
  newGrades: readonly TrialGrade[],
): FrozenEvidenceBundle {
  if (bundle.gradeSnapshots.some((s) => s.graderVersion === graderVersion)) {
    throw new Error(`判分版本已存在，禁止覆盖历史记录: ${graderVersion}`)
  }
  return {
    ...bundle,
    gradeSnapshots: [
      ...bundle.gradeSnapshots,
      { graderVersion, grades: [...newGrades] },
    ],
  }
}

/** 按独立题族成对重采样（固定种子保证可复现），计算候选版相对基线的差值与 95% CI。 */
export function pairedFamilyBootstrapCI(
  pairs: ReadonlyArray<{ familyId: string; baseline: number; candidate: number }>,
  iterations = 2000,
  seed = 20261225,
): { meanDiff: number; ciLow: number; ciHigh: number; families: number } {
  const byFamily = new Map<string, number[]>()
  for (const pair of pairs) {
    const list = byFamily.get(pair.familyId) ?? []
    list.push(pair.candidate - pair.baseline)
    byFamily.set(pair.familyId, list)
  }
  const familyDiffs = [...byFamily.values()].map((diffs) => diffs.reduce((a, b) => a + b, 0) / diffs.length)
  if (familyDiffs.length === 0) {
    return { meanDiff: 0, ciLow: 0, ciHigh: 0, families: 0 }
  }
  const meanDiff = familyDiffs.reduce((a, b) => a + b, 0) / familyDiffs.length
  let state = seed >>> 0
  const nextRand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
  const samples: number[] = []
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0
    for (let j = 0; j < familyDiffs.length; j += 1) {
      const idx = Math.floor(nextRand() * familyDiffs.length)
      sum += familyDiffs[idx]!
    }
    samples.push(sum / familyDiffs.length)
  }
  samples.sort((a, b) => a - b)
  const lowIdx = Math.floor(0.025 * (samples.length - 1))
  const highIdx = Math.ceil(0.975 * (samples.length - 1))
  return {
    meanDiff: round6(meanDiff),
    ciLow: round6(samples[lowIdx]!),
    ciHigh: round6(samples[highIdx]!),
    families: familyDiffs.length,
  }
}
