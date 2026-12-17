/** 输入框的会话选择入口；目录归 engine，持久选择归 Host 摘要。 */
import { IconCube } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { ModelPicker } from '@/components/model-picker'
import { thinkingStops } from '@/components/thinking-slider'
import { nearestThinkingLevel } from '@shared/models/selection'
import { THINKING_ORDER } from '@shared/model-presets'
import { useEngineStore } from '@/stores/engine'
import { useHomeStore, type HomeSession } from '@/stores/home'
import { chooseSelection } from '@/stores/chat/selection/actions'
import { useSessionSelection } from '@/stores/chat/selection/use-selection'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import type { ModelSummary } from '@/env.d'

export function ModelMenu({ session }: { session?: HomeSession }) {
  const home = useHomeStore(state => state.session)
  const target = session ?? home
  const { selection, model, loading, issue, error } = useSessionSelection(target)
  const loaded = useEngineStore(state => state.loaded)
  // 新资料已有内置默认模型，但没有任何可用凭据。首次使用时直接引导配置，不展示默认模型。
  const hasConfiguredModel = useEngineStore(state => state.models.some(item => state.keyConfigured[item.provider] === true))
  const needsSetup = target.kind === 'new' && loaded && !hasConfiguredModel
  const stops = thinkingStops(model?.thinkingLevels)
  if (selection !== undefined && model !== undefined && !model.thinkingLevels.includes(selection.thinkingLevel)) {
    const saved = thinkingStops().find(stop => stop.id === selection.thinkingLevel)!
    stops.push({ ...saved, invalid: true })
    stops.sort((left, right) => THINKING_ORDER.indexOf(left.id as typeof THINKING_ORDER[number]) - THINKING_ORDER.indexOf(right.id as typeof THINKING_ORDER[number]))
  }
  const manage = () => {
    useUiStore.getState().setView('settings')
    useSettingsStore.getState().setSection('models')
  }
  const pickModel = (next: ModelSummary) => {
    void chooseSelection(target, previous => ({ model: { provider: next.provider, id: next.id },
      thinkingLevel: nearestThinkingLevel(previous?.thinkingLevel ?? 'off', next.thinkingLevels) })).catch(() => {})
  }
  if (needsSetup) {
    return (
      <Button
        variant="ghost"
        size="xs"
        data-hover-slide
        className="composer-model-trigger h-7 gap-1.5 px-2 text-xs has-[>svg]:px-2"
        aria-label="去配置模型"
        onClick={manage}
      >
        <IconCube className="size-[17px]" />
        <span className="composer-label">去配置模型</span>
      </Button>
    )
  }
  // 已应用配置属于运行与历史；模型按钮只展示会话选择，不推导“等待生效”状态。
  return (
    <ModelPicker
      trigger={{ variant: 'ghost', size: 'xs', 'data-hover-slide': true,
        className: 'composer-model-trigger h-7 gap-1.5 px-2 text-xs has-[>svg]:px-2' }}
      ariaLabel={selection ? `选择模型：${selection.model.id}` : '选择模型'}
      active={model}
      disabled={loading}
      invalid={!loading && selection !== undefined && issue !== undefined}
      description={error ?? issue}
      fallback={selection?.model.id ?? '选择模型'}
      placeholder={<><IconCube className="size-[17px]" />
        <span className="composer-label">{selection?.model.id ?? (loading ? '读取中' : '选择模型')}</span></>}
      onProviderPick={pickModel}
      onModelPick={pickModel}
      onManage={manage}
      thinking={{ value: selection?.thinkingLevel ?? 'off', stops, onChange: id => {
        const thinkingLevel = THINKING_ORDER.find(level => level === id)
        if (thinkingLevel === undefined || selection === undefined) return
        void chooseSelection(target, previous => ({ ...(previous ?? selection), thinkingLevel })).catch(() => {})
      } }}
    />
  )
}
