/**
 * 模型下拉（content-main 首页会话视图 → 底部输入卡工具行，上下文指示器右侧）：
 * 架构位置 = ChatComposer 工具行的模型选择入口；职责边界 = 读 engine store
 * 呈现可用模型（配了 key 且未禁用）并把选择写回（setActiveModel /
 * setThinkingLevel），"管理模型"跳设置页模型分区 —— 本件不发起会话、不碰
 * chat store；思考力度滑杆（ThinkingSlider）嵌在面板末段。
 */
import { useEffect, useMemo } from 'react'
import { IconBuilding, IconCheck, IconChevronDown, IconCube, IconSettingsAi } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { ProviderLogo } from '@/components/ProviderLogo'
import { ModelVisionBadge } from '@/components/ModelVisionBadge'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { findActiveModel, providerDisplayName, usableModels, useEngineStore } from '@/stores/engine'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import type { ModelSummary } from '@/env.d'
import { ThinkingSlider, thinkingVisuals } from './ThinkingSlider'

/** 模型菜单（对标参考稿三段联动）：厂商子列表（只列有可用模型的 = 配了 key 且
 * 未禁用，点击切换下方模型段，活动模型所在厂商打勾）→ 模型段（所选厂商的清单，
 * 点击提交为活动模型）→ 思考力度（会话级 thinkingLevel，随 agent.submit 下发）
 * → 管理模型（设置页模型分区）。数据源全部是 engine store，与设置页联动。
 * 所选厂商状态放在面板组件里：base-ui 关闭即卸载内容，每次打开重置 */
export function ModelMenu() {
  const models = useEngineStore((s) => s.models)
  const keyConfigured = useEngineStore((s) => s.keyConfigured)
  const customProviders = useEngineStore((s) => s.customProviders)
  const activeModelId = useEngineStore((s) => s.activeModelId)
  const activeProviderId = useEngineStore((s) => s.activeProviderId)
  const setActiveModel = useEngineStore((s) => s.setActiveModel)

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

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            data-hover-slide
            className="composer-model-trigger h-7 gap-1.5 px-2 text-xs has-[>svg]:px-2"
            aria-label={active ? `选择模型：${active.id}` : '选择模型'}
          />
        }
      >
        {/* 对标参考稿：触发钮 = 品牌标 + 当前模型 id + 箭头。显示一律 id
            （2026-11-10 定调）：目录营销名与 API id 不对应，所见即所传 */}
        {active ? (
          <>
            {/* 触发钮厂商标 17px（2026-11-16 定稿，与权限钮档位图标同步调 17；
                18 曾显小是 Button svg 兜底钉 16 的假象，ProviderLogo 本体修复后
                才真正生效）。菜单内行标仍 16 不动，只调工具行这处 */}
            <ProviderLogo providerId={active.provider} name={providerDisplayName(active.provider, customProviders)} size={17} />
            <span className="composer-label">{active.id}</span>
          </>
        ) : usable.length > 0 ? (
          <><IconCube className="size-[17px]" /><span className="composer-label">选择模型</span></>
        ) : (
          <><IconSettingsAi className="size-[17px]" /><span className="composer-label">配置模型</span></>
        )}
        <IconChevronDown className="composer-chevron size-3.5" />
      </DropdownMenuTrigger>
      {/* w-auto 覆写原语的 w-(--anchor-width)（锚点是小圆钮，菜单会被压窄裁行）；
          size=lg：内容型菜单放大档（原语本体，2026-11-16 —— 曾在调用点逐项
          补 py-1.5/my-0.5 打补丁，lg 档落地后撤除） */}
      <DropdownMenuContent align="end" size="lg" className="w-auto min-w-64 max-w-96">
        <DropdownMenuGroup>
          <ModelMenuPanel />
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 菜单面板（厂商子列表钻入 / 思考力度滑杆），随菜单关闭卸载 → 所选厂商每次
    打开重置为活动模型所在厂商 */
function ModelMenuPanel() {
  const models = useEngineStore((s) => s.models)
  const keyConfigured = useEngineStore((s) => s.keyConfigured)
  const customProviders = useEngineStore((s) => s.customProviders)
  const activeModelId = useEngineStore((s) => s.activeModelId)
  const activeProviderId = useEngineStore((s) => s.activeProviderId)
  const setActiveModel = useEngineStore((s) => s.setActiveModel)
  const thinkingLevel = useEngineStore((s) => s.thinkingLevel)
  const setThinkingLevel = useEngineStore((s) => s.setThinkingLevel)
  const setView = useUiStore((s) => s.setView)
  const setSection = useSettingsStore((s) => s.setSection)

  const groups = useMemo(() => {
    const map = new Map<string, ModelSummary[]>()
    for (const model of usableModels(models, keyConfigured)) {
      const list = map.get(model.provider)
      if (list) list.push(model)
      else map.set(model.provider, [model])
    }
    return [...map.entries()]
  }, [models, keyConfigured])

  // 双键查活动模型（findActiveModel 语义；此处 groups 已是可用集，就地查）。
  // shownProviderId = 面板展示的厂商段：活动模型的 provider，无活动模型回落首个
  const active = groups
    .flatMap(([, list]) => list)
    .find((m) => m.id === activeModelId && m.provider === activeProviderId)
  const shownProviderId = active?.provider ?? groups.at(0)?.[0] ?? null
  const activeProviderEntry = groups.find(([p]) => p === shownProviderId)
  const activeProviderName = activeProviderEntry
    ? providerDisplayName(activeProviderEntry[0], customProviders)
    : '配置模型'

  return (
    <>
      {/* 厂商段：标签 + 钻入厂商子列表（配了 key 的厂商 + 管理模型），与下方
          模型段同构（标签立方体 → 此处楼房 = 提供商组织单元）。点选厂商 = 活动
          模型切到该厂商的第一个模型，模型列表随之更新 */}
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-1.5">
          <IconBuilding className="size-3.5" />
          提供商
        </DropdownMenuLabel>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          {activeProviderEntry && (
            <ProviderLogo providerId={activeProviderEntry[0]} name={activeProviderName} size={16} />
          )}
          <span className="min-w-0 flex-1 truncate">{activeProviderName}</span>
        </DropdownMenuSubTrigger>
        {/* 行高/行距由原语 lg 档接管（py-1.5 + gap-2），面板放宽撑下限 */}
        <DropdownMenuSubContent className="min-w-56">
          {groups.map(([providerId, list]) => (
            // closeOnClick=false：选厂商只是中途步，用户紧接着要挑该厂商下的具体
            // 模型，不关菜单（模型行/管理模型才关）。子列表保持打开，悬停到下方
            // 模型行时 base-ui 浮层树自动让位换出模型列表
            <DropdownMenuItem
              key={providerId}
              closeOnClick={false}
              onClick={() => setActiveModel(list[0].id, providerId)}
            >
              <ProviderLogo providerId={providerId} name={providerDisplayName(providerId, customProviders)} size={16} />
              <span className="min-w-0 flex-1 truncate">{providerDisplayName(providerId, customProviders)}</span>
              {shownProviderId === providerId && <IconCheck className="ml-auto size-3.5" />}
            </DropdownMenuItem>
          ))}
          {groups.length > 0 && <DropdownMenuSeparator className="mx-1.5" />}
          <DropdownMenuItem
            onClick={() => {
              setView('settings')
              setSection('models')
            }}
          >
            {/* 齿轮+AI 字样 = "管理 AI 模型"双语义合一，与侧栏普通齿轮拉开
                区分（2026-11-16 定稿）；16px 与上方厂商标同槽位，行文本左缘
                对齐 */}
            <IconSettingsAi className="size-4" />
            管理模型
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      </DropdownMenuGroup>
      {/* 模型行：钻入选当前厂商的模型（厂商先行，模型列表跟着厂商走）。
          「模型」标签套 DropdownMenuGroup 提供 Group 语境（base-ui
          MenuGroupLabel 的硬要求：标签必须在 Group/RadioGroup 里） */}
      <DropdownMenuGroup>
        {/* 立方体 = 单个模型单元（2026-11-16 定稿）；随标签 text-xs 降 14px，
            色随标签 muted */}
        <DropdownMenuLabel className="flex items-center gap-1.5">
          <IconCube className="size-3.5" />
          模型
        </DropdownMenuLabel>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span className="min-w-0 flex-1 truncate">
              {active?.id ?? (groups.length > 0 ? '选择模型' : '配置模型')}
            </span>
            <ModelVisionBadge input={active?.input} />
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-60">
            {(activeProviderEntry?.[1] ?? []).map((model) => (
              <DropdownMenuItem
                key={model.id}
                onClick={() => setActiveModel(model.id, model.provider)}
              >
                <span className="min-w-0 flex-1 truncate">{model.id}</span>
                <ModelVisionBadge input={model.input} />
                {model.id === activeModelId && <IconCheck className="ml-auto size-3.5" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuGroup>
      {/* 分割线收边距：原语 -mx-1 出血贴面板边，本菜单收进 mx-1.5 有呼吸感 */}
      <DropdownMenuSeparator className="mx-1.5" />
      {/* 思考力度：会话级 thinkingLevel，渐变滑杆（对标参考稿）。
          标签值文字色与滑杆填充同取坡道色（实色，无透明度文字） */}
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center justify-between">
          思考力度
          <span
            className="text-xs font-normal transition-colors duration-200"
            style={{ color: thinkingVisuals(thinkingLevel, active?.thinkingLevels).text }}
          >
            {thinkingVisuals(thinkingLevel, active?.thinkingLevels).label}
          </span>
        </DropdownMenuLabel>
        {/* supportedLevels 依当前活动模型（pi 目录判定的真实可用档）；
            无模型信息时不传 → 滑杆走全档兼容口径 */}
        <ThinkingSlider
          value={thinkingLevel}
          supportedLevels={active?.thinkingLevels}
          onChange={(level) => setThinkingLevel(level)}
        />
      </DropdownMenuGroup>
    </>
  )
}
