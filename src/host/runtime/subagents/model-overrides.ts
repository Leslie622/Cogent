/** 子智能体模型覆盖：身份按定义来源隔离，插件升级不换键；有效值只进投影与回合快照，不改只读文件。 */
import type { AgentModelOverride } from '../../../protocol'
import { THINKING_ORDER } from '../../../shared/model-presets'
import { nativeRealpath } from '../skills/discovery'
import { isRecord } from './definitions'
import type { AgentDefinition } from './types'

export function isAgentThoughtLevel(value: unknown): value is string {
  return typeof value === 'string' && (THINKING_ORDER as readonly string[]).includes(value)
}

/** 旧 v1 文件没有覆盖表；给了但形状不符时让配置 owner 留诊断，不能静默吞成空表。 */
export function parseModelOverrides(value: unknown): Record<string, AgentModelOverride> | undefined {
  if (!isRecord(value)) return undefined
  const entries: Array<[string, AgentModelOverride]> = []
  for (const [key, raw] of Object.entries(value)) {
    if (key.length === 0 || !isRecord(raw) || Object.keys(raw).some(field => field !== 'model' && field !== 'thoughtLevel')) return undefined
    const model = raw.model
    const thoughtLevel = raw.thoughtLevel
    if (model !== undefined && (typeof model !== 'string' || model.trim() === '')) return undefined
    if (thoughtLevel !== undefined && !isAgentThoughtLevel(thoughtLevel)) return undefined
    if (model === undefined && thoughtLevel === undefined) return undefined
    entries.push([key, {
      ...(typeof model === 'string' && { model: model.trim() }),
      ...(typeof thoughtLevel === 'string' && { thoughtLevel })
    }])
  }
  return Object.fromEntries(entries)
}

export function modelOverrideKey(agent: AgentDefinition): string {
  if (agent.source === 'builtin' || agent.source === 'plugin') return JSON.stringify([agent.source, agent.name])
  if (agent.path === undefined) throw new Error('文件定义缺少来源路径')
  return JSON.stringify([agent.source, nativeRealpath(agent.path)])
}

/** 只换档位时沿用定义模型；显式换模型时不沿用旧模型档位，inherit 同时恢复父模型与父档位。 */
export function applyModelOverride(agent: AgentDefinition, override: AgentModelOverride | undefined): AgentDefinition {
  if (override === undefined) return agent
  const effective = { ...agent }
  if (override.model !== undefined) {
    if (override.model === 'inherit') delete effective.model
    else effective.model = override.model
    delete effective.thoughtLevel
  }
  if (override.thoughtLevel !== undefined) effective.thoughtLevel = override.thoughtLevel
  return effective
}
