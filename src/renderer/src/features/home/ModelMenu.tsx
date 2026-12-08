/**
 * 模型下拉（content-main 首页会话视图 → 底部输入卡工具行，上下文指示器右侧）：
 * 架构位置 = ChatComposer 工具行的模型选择入口；职责边界 = 把 engine store 的活动模型与
 * 思考力度接到共享的模型选择菜单（components/model-picker.tsx）并把选择写回
 * （setActiveModel / setThinkingLevel），"管理模型"跳设置页模型分区 —— 本件不发起会话、
 * 不碰 chat store；菜单面板与滑杆不在本文件。
 */
import { useEffect, useMemo } from 'react'
import { IconCube, IconSettingsAi } from '@tabler/icons-react'
import { ModelPicker } from '@/components/model-picker'
import { thinkingStops } from '@/components/thinking-slider'
import { THINKING_ORDER } from '@shared/model-presets'
import { findActiveModel, usableModels, useEngineStore } from '@/stores/engine'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'

/** 模型菜单（对标参考稿三段联动）：厂商子列表（只列有可用模型的 = 配了 key 且
 * 未禁用，点厂商切到它的首个模型并切换下方模型段，活动模型所在厂商打勾）→ 模型段
 * （所选厂商的清单，点击提交为活动模型）→ 思考力度（会话级 thinkingLevel，随
 * agent.submit 下发）→ 管理模型（设置页模型分区）。数据源全部是 engine store，与设置页联动。 */
export function ModelMenu() {
  const models = useEngineStore((s) => s.models)
  const keyConfigured = useEngineStore((s) => s.keyConfigured)
  const activeModelId = useEngineStore((s) => s.activeModelId)
  const activeProviderId = useEngineStore((s) => s.activeProviderId)
  const thinkingLevel = useEngineStore((s) => s.thinkingLevel)
  const setActiveModel = useEngineStore((s) => s.setActiveModel)
  const setThinkingLevel = useEngineStore((s) => s.setThinkingLevel)
  const setView = useUiStore((s) => s.setView)
  const setSection = useSettingsStore((s) => s.setSection)

  const usable = useMemo(() => usableModels(models, keyConfigured), [models, keyConfigured])
  const active = findActiveModel(models, keyConfigured, activeModelId, activeProviderId)

  // 回落：submit 下发的模型必须在可用集里，否则引擎侧按未知/无 key 报错。
  // 双键校验，回落顺序 = 同 provider 的首个模型（保住用户的厂商选择）→ 全局首个
  useEffect(() => {
    if (usable.length === 0) return
    if (usable.some((m) => m.id === activeModelId && m.provider === activeProviderId)) return
    const sameProvider =
      activeProviderId !== null ? usable.find((m) => m.provider === activeProviderId) : undefined
    const next = sameProvider ?? usable[0]
    setActiveModel(next.id, next.provider)
  }, [usable, activeModelId, activeProviderId, setActiveModel])

  const stops = useMemo(() => thinkingStops(active?.thinkingLevels), [active?.thinkingLevels])

  return (
    <ModelPicker
      trigger={{
        variant: 'ghost',
        size: 'xs',
        'data-hover-slide': true,
        className: 'composer-model-trigger h-7 gap-1.5 px-2 text-xs has-[>svg]:px-2',
      }}
      ariaLabel={active ? `选择模型：${active.id}` : '选择模型'}
      active={active}
      fallback={usable.length > 0 ? '选择模型' : '配置模型'}
      placeholder={
        usable.length > 0 ? (
          <><IconCube className="size-[17px]" /><span className="composer-label">选择模型</span></>
        ) : (
          <><IconSettingsAi className="size-[17px]" /><span className="composer-label">配置模型</span></>
        )
      }
      onProviderPick={(first) => setActiveModel(first.id, first.provider)}
      onModelPick={(model) => setActiveModel(model.id, model.provider)}
      onManage={() => {
        setView('settings')
        setSection('models')
      }}
      thinking={{ value: thinkingLevel, stops, onChange: id => {
        // 停靠点由 thinkingStops 生成，id 必在档位全序里；查表换回 store 的窄类型
        const level = THINKING_ORDER.find(level => level === id)
        if (level !== undefined) setThinkingLevel(level)
      } }}
    />
  )
}
