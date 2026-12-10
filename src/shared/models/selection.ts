/** 模型选择的跨端纯值规则；可用性与鉴权由各自的边界处理。 */
import { THINKING_ORDER, type ThinkingLevelWithOff } from '../model-presets'
import type { SessionSelection } from '../../protocol'
export type { SessionSelection } from '../../protocol'

export function isSessionSelection(value: unknown): value is SessionSelection {
  if (typeof value !== 'object' || value === null || !('model' in value) || !('thinkingLevel' in value)) return false
  const { model, thinkingLevel } = value
  return typeof model === 'object' && model !== null && 'provider' in model && 'id' in model &&
    typeof model.provider === 'string' && model.provider.length > 0 && typeof model.id === 'string' && model.id.length > 0 &&
    THINKING_ORDER.some(level => level === thinkingLevel)
}

export function copySelection(selection: SessionSelection): SessionSelection {
  return { model: { ...selection.model }, thinkingLevel: selection.thinkingLevel }
}

export function sameSelection(left: SessionSelection | undefined, right: SessionSelection | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined && left.model.provider === right.model.provider &&
    left.model.id === right.model.id && left.thinkingLevel === right.thinkingLevel)
}

/** 与现有菜单一致：先找距离更近的档，同距离优先高档。 */
export function nearestThinkingLevel(level: ThinkingLevelWithOff, supported: readonly ThinkingLevelWithOff[]): ThinkingLevelWithOff {
  if (supported.includes(level)) return level
  const from = THINKING_ORDER.indexOf(level)
  for (let distance = 1; distance < THINKING_ORDER.length; distance++) {
    const higher = THINKING_ORDER.at(from + distance)
    if (higher !== undefined && supported.includes(higher)) return higher
    const lower = from >= distance ? THINKING_ORDER.at(from - distance) : undefined
    if (lower !== undefined && supported.includes(lower)) return lower
  }
  throw new Error('模型没有可用的思考档位')
}
