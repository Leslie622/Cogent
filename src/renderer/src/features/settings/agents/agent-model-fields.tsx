/** 子智能体表单与列表共用的模型选择：复用输入框的模型菜单面板，首部多动作行；原选择永不自动回落。 */
import { ModelPicker, type ModelPickerAction } from '@/components/model-picker'
import { useEngineStore } from '@/stores/engine'
import { useSettingsStore } from '@/stores/settings'
import type { AgentModelOverride } from '@/env.d'
import { AGENT_THOUGHT_INHERIT, agentThinkingStops, findAgentModel, modelReference } from './agent-presentation'

export function AgentModelFields({ model, thoughtLevel, disabled = false, compact = false, align = 'end', label = '模型', restore, onChange }: AgentModelOverride & {
  compact?: boolean
  disabled?: boolean
  /** 菜单对齐边：表单里触发钮在左侧，菜单左对齐向右展开 */
  align?: 'start' | 'end'
  label?: string
  /** 提供 = 菜单首部多一行「恢复定义默认」（只读定义自己声明了模型、且当前有用户覆盖时才有意义） */
  restore?: ModelPickerAction
  onChange: (next: AgentModelOverride) => void
}) {
  const models = useEngineStore(state => state.models)
  const keys = useEngineStore(state => state.keyConfigured)
  const setSection = useSettingsStore(state => state.setSection)
  // 与 Host 一样接受 provider/id 或无歧义的裸 id；目录里找不到（或没配 key）时保留原引用并提示，不换成别的模型
  const selected = findAgentModel(model, models)
  const inherited = model === undefined || model === 'inherit'
  const missing = !inherited && (selected === undefined || !keys[selected.provider])
  const stops = agentThinkingStops(selected, thoughtLevel)
  const invalidLevel = stops.some(stop => stop.invalid === true)

  return <div className="flex min-w-0 max-w-full flex-col gap-1.5">
    <ModelPicker
      trigger={{ className: `${compact ? 'w-40' : 'w-44'} max-w-full justify-between` }}
      ariaLabel={label} align={align} disabled={disabled} invalid={missing}
      active={selected}
      fallback={inherited ? '继承主会话' : model}
      actions={[
        { key: 'inherit', label: '继承主会话', selected: inherited, onPick: () => onChange({ model: undefined, thoughtLevel: undefined }) },
        ...(restore !== undefined ? [restore] : [])
      ]}
      onManage={() => setSection('models')}
      onModelPick={next => onChange({ model: modelReference(next), thoughtLevel: next.thinkingLevels.includes('high') ? 'high' : next.thinkingLevels[0] })}
      thinking={{ value: thoughtLevel ?? AGENT_THOUGHT_INHERIT, stops, onChange: level => onChange({ model, thoughtLevel: level === AGENT_THOUGHT_INHERIT ? undefined : level }) }}
    />
    {(missing || invalidLevel) && <p role="status" className="text-xs text-warning">{missing ? '原模型不可用，请检查模型设置或重新选择。' : '原思考档位不受此模型支持，请重新选择。'}</p>}
  </div>
}
