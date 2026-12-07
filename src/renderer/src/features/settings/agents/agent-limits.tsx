/** 全局运行设置收进折叠区，字段沿用 SettingsRow 左文右控件；输入越界不提交。 */
import { useState } from 'react'
import { IconChevronRight } from '@tabler/icons-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { SettingsAction } from '@/components/ui/settings-action'
import { Switch } from '@/components/ui/switch'
import { AGENT_LIMIT_BOUNDS } from '@shared/renderer-contracts'
import type { AgentConfig, AgentLimits } from '@/env.d'
import { SettingsRow } from '../SettingsParts'

const LIMITS: Array<{ key: keyof AgentLimits; title: string; desc: string }> = [
  { key: 'maxDepth', title: '委派深度', desc: '0 关闭委派；1 表示子智能体不能继续委派。' },
  { key: 'maxActivePerSession', title: '单会话活跃上限', desc: '同时运行和排队的总数，超出后拒绝新委派。' },
  { key: 'maxRunningPerSession', title: '单会话并行数', desc: '其余子智能体排队，空出位置后依次开始。' },
  { key: 'maxRunningGlobal', title: '全局并行数', desc: '所有会话共用的同时执行上限。' },
  { key: 'maxTurns', title: '默认轮数上限', desc: '单次激活的模型轮数；定义可以单独设置。' }
]

export function AgentLimitsPanel({ config, busy, onLimit, onBackground }: {
  config: AgentConfig
  busy: boolean
  onLimit: (key: keyof AgentLimits, value: number) => void
  onBackground: (value: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const commit = (input: HTMLInputElement, key: keyof AgentLimits, title: string): void => {
    const value = input.valueAsNumber
    const { min, max } = AGENT_LIMIT_BOUNDS[key]
    if (!Number.isInteger(value) || value < min || value > max) {
      input.value = String(config.limits[key])
      setError(`${title}须为 ${min}–${max} 的整数。`)
      return
    }
    setError(null)
    if (value !== config.limits[key]) onLimit(key, value)
  }
  return <Collapsible open={open} onOpenChange={setOpen} className="mt-8">
    <CollapsibleTrigger render={<SettingsAction className="w-full justify-between" />}>
      运行设置<IconChevronRight className="size-4 transition-transform duration-(--hover-transition-duration) group-aria-expanded/button:rotate-90" />
    </CollapsibleTrigger>
    <CollapsibleContent variant="settings"><div className="mt-3 overflow-hidden rounded-lg border border-border divide-y divide-border">
      <SettingsRow title="默认后台运行" desc="未在调用或定义里指定时，后台运行，不阻塞主会话。">
        <Switch checked={config.defaultBackground} disabled={busy} onCheckedChange={onBackground} aria-label="默认后台运行" />
      </SettingsRow>
      {LIMITS.map(({ key, title, desc }) => <SettingsRow key={key} title={title} desc={desc}>
        <Input
          key={`${key}:${config.limits[key]}`}
          type="number"
          aria-label={title}
          className="w-24"
          min={AGENT_LIMIT_BOUNDS[key].min}
          max={AGENT_LIMIT_BOUNDS[key].max}
          defaultValue={config.limits[key]}
          disabled={busy}
          onBlur={event => commit(event.currentTarget, key, title)}
          onKeyDown={event => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            commit(event.currentTarget, key, title)
          }}
        />
      </SettingsRow>)}
    </div>{error !== null && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}</CollapsibleContent>
  </Collapsible>
}
