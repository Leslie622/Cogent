/** 按当前转录分支恢复选择；读取不装配 pi，也不校验今天的目录是否仍有该模型。 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import type { SessionSelection } from '../../../../protocol'
import { isSessionSelection } from '../../../../shared/models/selection'

export function selectionFromMessages(messages: readonly AgentMessage[]): SessionSelection | undefined {
  const last = messages.findLast(message => message.role === 'assistant')
  return last?.role === 'assistant' ? { model: { provider: last.provider, id: last.model }, thinkingLevel: 'off' } : undefined
}

export function selectionFromBranch(branch: readonly SessionEntry[]): SessionSelection | undefined {
  const modelEntry = branch.findLast(entry => entry.type === 'model_change')
  const thinkingEntry = branch.findLast(entry => entry.type === 'thinking_level_change')
  const model = modelEntry?.type === 'model_change'
    ? { provider: modelEntry.provider, id: modelEntry.modelId }
    : selectionFromMessages(branch.flatMap(entry => entry.type === 'message' ? [entry.message] : []))?.model
  if (model === undefined) return undefined
  const selection = { model, thinkingLevel: thinkingEntry?.type === 'thinking_level_change' ? thinkingEntry.thinkingLevel : 'off' }
  if (!isSessionSelection(selection)) throw new Error('会话转录中的模型选择损坏')
  return selection
}
