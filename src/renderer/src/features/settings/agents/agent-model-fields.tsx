/** 子智能体表单与列表共用的模型/思考选择；只读目录来源保留原选择，绝不自动回落。 */
import { useMemo } from 'react'
import { IconBrain } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxTrigger } from '@/components/ui/combobox'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ProviderLogo } from '@/components/ProviderLogo'
import { providerDisplayName, usableModels, useEngineStore } from '@/stores/engine'
import { THINKING_LEVEL_LABELS } from '@shared/model-presets'
import type { AgentModelOverride, ThinkingLevelWithOff } from '@/env.d'
import { findAgentModel, modelReference } from './agent-presentation'

const INHERIT = '@inherit'

export function AgentModelFields({ model, thoughtLevel, disabled = false, compact = false, label = '模型', onChange }: AgentModelOverride & {
  compact?: boolean
  disabled?: boolean
  label?: string
  onChange: (next: AgentModelOverride) => void
}) {
  const models = useEngineStore(state => state.models)
  const keys = useEngineStore(state => state.keyConfigured)
  const providers = useEngineStore(state => state.customProviders)
  const usable = useMemo(() => usableModels(models, keys), [models, keys])
  const selected = findAgentModel(model, models)
  const inherited = model === undefined || model === 'inherit'
  const value = inherited ? INHERIT : selected !== undefined ? modelReference(selected) : model
  const choices = useMemo(() => [INHERIT, ...usable.map(modelReference)], [usable])
  const byReference = useMemo(() => new Map(usable.map(item => [modelReference(item), item])), [usable])
  const levels = selected?.thinkingLevels ?? []
  const missing = !inherited && (selected === undefined || !keys[selected.provider])
  const invalidLevel = thoughtLevel !== undefined && selected !== undefined && !levels.includes(thoughtLevel as ThinkingLevelWithOff)
  const labelFor = (ref: string): string => {
    if (ref === INHERIT) return '继承主会话'
    const option = byReference.get(ref)
    return option === undefined ? ref : `${providerDisplayName(option.provider, providers)} · ${option.id}`
  }

  return <div className="flex min-w-0 max-w-full flex-col gap-1.5">
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <Combobox<string> items={choices} value={value} itemToStringLabel={labelFor} onValueChange={ref => {
        if (ref === null || ref === value) return
        const next = byReference.get(ref)
        const level = next === undefined ? undefined : next.thinkingLevels.includes('high') ? 'high' : next.thinkingLevels[0]
        onChange({ model: ref === INHERIT ? undefined : ref, thoughtLevel: level })
      }}>
        <ComboboxTrigger render={<Button type="button" variant="outline" disabled={disabled} aria-label={label} className={`${compact ? 'w-40' : 'w-44'} max-w-full justify-between`} aria-invalid={missing || undefined} />}>
          <span className="flex min-w-0 items-center gap-1.5">
            {selected !== undefined && <ProviderLogo providerId={selected.provider} name={providerDisplayName(selected.provider, providers)} size={16} />}
            <span className="truncate">{inherited ? '继承主会话' : selected?.id ?? model}</span>
          </span>
        </ComboboxTrigger>
        <ComboboxContent className="w-80">
          <ComboboxInput aria-label={`搜索${label}`} placeholder="搜索模型或提供商…" />
          <ComboboxEmpty>没有匹配的模型</ComboboxEmpty>
          <ComboboxList>{(ref: string) => <ComboboxItem key={ref} value={ref}>
            <span className="min-w-0 truncate">{labelFor(ref)}</span>
          </ComboboxItem>}</ComboboxList>
          {usable.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">先在「模型」设置里配置可用模型。</p>}
        </ComboboxContent>
      </Combobox>
      <Select value={thoughtLevel ?? INHERIT} disabled={disabled || selected === undefined || !selected.reasoning} onValueChange={next => {
        if (next !== null) onChange({ model, thoughtLevel: next === INHERIT ? undefined : next })
      }} items={[{ value: INHERIT, label: '继承' }, ...levels.map(level => ({ value: level, label: THINKING_LEVEL_LABELS[level] }))]}>
        <SelectTrigger aria-label={`${label}思考档位`} aria-invalid={invalidLevel || undefined} className={`${compact ? 'w-28' : 'w-32'} max-w-full`}>
          <IconBrain className="size-4" />
          <SelectValue>{thoughtLevel === undefined ? '继承' : (THINKING_LEVEL_LABELS as Partial<Record<string, string>>)[thoughtLevel] ?? thoughtLevel}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end"><SelectGroup>
          <SelectItem value={INHERIT}>继承</SelectItem>
          {levels.map(level => <SelectItem key={level} value={level}>{THINKING_LEVEL_LABELS[level]}</SelectItem>)}
        </SelectGroup></SelectContent>
      </Select>
    </div>
    {(missing || invalidLevel) && <p role="status" className="text-xs text-warning">{missing ? '原模型不可用，请检查模型设置或重新选择。' : '原思考档位不受此模型支持，请重新选择。'}</p>}
  </div>
}
