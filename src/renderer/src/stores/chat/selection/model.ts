/** 会话选择的只读投影；失效保留身份，不替调用方选另一模型。 */
import type { ModelSummary } from '@/env.d'
import type { SessionSelection } from '@shared/models/selection'

export function selectionIssue(selection: SessionSelection | undefined, models: readonly ModelSummary[], keys: Record<string, boolean>): string | undefined {
  if (selection === undefined) return '请选择模型'
  const model = models.find(item => item.provider === selection.model.provider && item.id === selection.model.id)
  if (model === undefined) return '原模型已删除或禁用，请重新选择模型'
  if (keys[model.provider] !== true) return '原模型未配置凭据，请到模型设置中配置'
  if (!model.thinkingLevels.includes(selection.thinkingLevel)) return `思考档 ${selection.thinkingLevel} 已不可用，请重新选择`
  return undefined
}
