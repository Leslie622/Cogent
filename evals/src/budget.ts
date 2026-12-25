/** 预算守卫：派发前预留单次在途预算，越限或无外部配额且缺价时拒绝继续派发。 */
import type { BatchBudget } from './types.js'

export interface BudgetState {
  dispatchedTrials: number
  elapsedWallMs: number
  spentUsd: number
  hasUnpricedPaidModel: boolean
}

export interface BudgetDecision {
  allowed: boolean
  reason?: string
}

export function canDispatchTrial(budget: BatchBudget, state: BudgetState): BudgetDecision {
  if (state.dispatchedTrials >= budget.maxTrials) {
    return { allowed: false, reason: `已达最大试验数上限 (${budget.maxTrials})` }
  }
  if (state.elapsedWallMs >= budget.maxTotalWallMs) {
    return { allowed: false, reason: `已达整批墙钟上限 (${budget.maxTotalWallMs} ms)` }
  }
  if (state.hasUnpricedPaidModel && !budget.hasExternalQuota) {
    return { allowed: false, reason: '模型价格不可核且缺少可执行外部配额，禁止开跑付费批次' }
  }
  if (budget.maxSpendUsd !== undefined) {
    const projected = state.spentUsd + budget.inFlightReserveUsd
    if (projected > budget.maxSpendUsd + 1e-9) {
      return {
        allowed: false,
        reason: `预估下一次请求越限（已花 $${state.spentUsd.toFixed(4)} + 预留 $${budget.inFlightReserveUsd.toFixed(4)} > 上限 $${budget.maxSpendUsd.toFixed(4)}）`,
      }
    }
  }
  return { allowed: true }
}
