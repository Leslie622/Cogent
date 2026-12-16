/** 子智能体模型覆盖：身份按定义来源隔离，插件升级不换键；有效值只进投影与回合快照，不改只读文件。
 *  身份键由启停名单共用，别处不要再造第二把。 */
import type { AgentModelOverride } from '../../../protocol'
import { canonicalRealpath } from '../../../node/local-path'
import { isRecord } from '../../../shared/guards'
import { THINKING_ORDER } from '../../../shared/model-presets'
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

/** 定义的身份键，模型覆盖与启停名单共用：内置与插件按来源与名字（插件限定名不含版本，升级目录不换键），
 *  文件定义按来源与真实路径——两个项目里的同名定义各有各的键，互不牵连。 */
export function definitionKey(agent: AgentDefinition): string {
  if (agent.source === 'builtin' || agent.source === 'plugin') return JSON.stringify([agent.source, agent.name])
  if (agent.path === undefined) throw new Error('文件定义缺少来源路径')
  return JSON.stringify([agent.source, canonicalRealpath(agent.path)])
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

/** 定义文件自己声明的模型与档位；没声明（含写了 inherit，解析时已归一为不声明）返回 undefined。
 *  列表只在有用户覆盖时随摘要下发：设置页据此区分「继承主会话」与「恢复定义默认」。 */
export function declaredModel(agent: AgentDefinition): AgentModelOverride | undefined {
  if (agent.model === undefined && agent.thoughtLevel === undefined) return undefined
  return {
    ...(agent.model !== undefined && { model: agent.model }),
    ...(agent.thoughtLevel !== undefined && { thoughtLevel: agent.thoughtLevel })
  }
}
