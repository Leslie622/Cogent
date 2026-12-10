/**
 * 模型选择菜单（输入框工具行、设置页的子智能体行与表单共用）：
 * 三段同构 —— 提供商段 / 模型段各由「分组标签 + 钻入子面板（DropdownMenuSub）」组成，思考力度
 * 滑杆在末段。职责边界 = 受控呈现件：目录读 engine store（只列配了 key 的模型），当前选择与
 * 写回全部经 props —— 输入框绑主会话的活动模型（features/home/ModelMenu.tsx），子智能体设置
 * 绑用户覆盖（features/settings/agents/agent-model-fields.tsx）。本件不发起会话、不碰 chat store、
 * 不落盘，也不替调用方回落：当前模型不在可用集里时照原样显示。
 */
import { useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import { IconCheck, IconChevronDown, IconCloud, IconCube, IconSettingsAi } from '@tabler/icons-react'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'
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
import { ProviderLogo } from '@/components/ProviderLogo'
import { ModelVisionBadge } from '@/components/ModelVisionBadge'
import { providerDisplayName, usableModels, useEngineStore } from '@/stores/engine'
import { ThinkingSlider, thinkingVisuals, type ThinkingStop } from './thinking-slider'
import type { ModelSummary } from '@/env.d'

/** 面板首部的整行动作（子智能体的「继承主会话」「恢复定义默认」）：点选即提交并关闭菜单 */
export interface ModelPickerAction {
  key: string
  label: string
  /** 当前即此动作时行尾打勾 */
  selected?: boolean
  onPick: () => void
}

export interface ModelPickerProps {
  /** 已解析的当前模型；不在可用集里（或已从目录移除）时为 undefined，触发钮与模型段改显占位 */
  active: ModelSummary | undefined
  /** 模型段的占位文字：输入框「选择模型」；子智能体「继承主会话」或定义里的原引用 */
  fallback: string
  /** 触发钮在当前模型未解析时显示的内容；缺省 = fallback（输入框另带图标） */
  placeholder?: ReactNode
  ariaLabel: string
  disabled?: boolean
  /** 当前选择不可用：触发钮标 aria-invalid，不额外占用工具行。 */
  invalid?: boolean
  /** 辅助技术读取的原因；保存错误由调用方已有的 toast 报告。 */
  description?: string
  /** 触发钮沿用 Button 原生 variant / size，调用处只加布局类 */
  trigger?: {
    variant?: ComponentProps<typeof Button>['variant']
    size?: ComponentProps<typeof Button>['size']
    className?: string
    'data-hover-slide'?: boolean
  }
  /** 菜单与触发钮的对齐边：输入框工具行靠右，菜单右对齐向左展开 */
  align?: 'start' | 'end'
  /** 提供 = 面板首部先列这些动作行，再接提供商 / 模型段（子智能体跟随父会话、回到定义里的模型） */
  actions?: ModelPickerAction[]
  /** 提供 = 提供商子列表末尾的「管理模型」 */
  onManage?: () => void
  /** 点提供商行。输入框直接切到该厂商的首个模型；不传则只切换下方的模型段 */
  onProviderPick?: (first: ModelSummary) => void
  onModelPick: (model: ModelSummary) => void
  /** 思考力度滑杆：停靠点与当前值由调用方决定（输入框 = 模型支持的档位；子智能体另有「继承」与不受支持的档位） */
  thinking: { value: string; stops: ThinkingStop[]; onChange: (id: string) => void }
}

export function ModelPicker({ active, fallback, placeholder, ariaLabel, disabled = false, invalid = false, description, trigger, align = 'end', actions, onManage, onProviderPick, onModelPick, thinking }: ModelPickerProps) {
  const customProviders = useEngineStore((s) => s.customProviders)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant={trigger?.variant ?? 'outline'}
            size={trigger?.size}
            disabled={disabled}
            data-hover-slide={trigger?.['data-hover-slide']}
            className={cn('gap-1.5', trigger?.className)}
            aria-label={ariaLabel}
            aria-invalid={invalid || undefined}
            aria-description={description}
          />
        }
      >
        {/* 触发钮 = 品牌标 + 当前模型 id + 箭头。显示一律 id（2026-11-10 定调）：
            目录营销名与 API id 不对应，所见即所传 */}
        {active ? (
          <>
            {/* 输入框的触发钮厂商标 17px（2026-11-16 定稿，与权限钮档位图标同步调 17）；
                菜单内行标仍 16 不动 */}
            <ProviderLogo providerId={active.provider} name={providerDisplayName(active.provider, customProviders)} size={17} />
            <span className="composer-label truncate">{active.id}</span>
          </>
        ) : placeholder ?? fallback}
        <IconChevronDown className="composer-chevron size-3.5" />
      </DropdownMenuTrigger>
      {/* w-auto 覆写原语的 w-(--anchor-width)（锚点是小圆钮，菜单会被压窄裁行）；
          行距与子菜单由原语统一放大档提供（2026-12-04 起为所有菜单的默认形态） */}
      <DropdownMenuContent align={align} className="w-auto min-w-64 max-w-96">
        <ModelPickerPanel
          active={active} fallback={fallback} actions={actions} onManage={onManage}
          onProviderPick={onProviderPick} onModelPick={onModelPick} thinking={thinking}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 菜单面板（提供商钻入 / 思考力度滑杆），随菜单关闭卸载 → 点过的厂商每次打开重置为当前模型所在厂商 */
function ModelPickerPanel({ active, fallback, actions, onManage, onProviderPick, onModelPick, thinking }: Pick<
  ModelPickerProps,
  'active' | 'fallback' | 'actions' | 'onManage' | 'onProviderPick' | 'onModelPick' | 'thinking'
>) {
  const models = useEngineStore((s) => s.models)
  const keyConfigured = useEngineStore((s) => s.keyConfigured)
  const customProviders = useEngineStore((s) => s.customProviders)
  const [pickedProviderId, setPickedProviderId] = useState<string | null>(null)

  const groups = useMemo(() => {
    const map = new Map<string, ModelSummary[]>()
    for (const model of usableModels(models, keyConfigured)) {
      const list = map.get(model.provider)
      if (list) list.push(model)
      else map.set(model.provider, [model])
    }
    return [...map.entries()]
  }, [models, keyConfigured])

  // shownProviderId = 面板展示的厂商段：点过的厂商，否则当前模型的 provider，都没有回落首个
  const shownProviderId = pickedProviderId ?? active?.provider ?? groups.at(0)?.[0] ?? null
  const shownProviderEntry = groups.find(([providerId]) => providerId === shownProviderId)
  const shownProviderName = shownProviderId === null ? '配置模型' : providerDisplayName(shownProviderId, customProviders)
  const visuals = thinkingVisuals(thinking.stops, thinking.value)

  return (
    <>
      {actions !== undefined && actions.length > 0 && (
        <>
          {actions.map((action) => (
            <DropdownMenuItem key={action.key} onClick={action.onPick}>
              <span className="min-w-0 flex-1 truncate">{action.label}</span>
              {action.selected && <IconCheck className="ml-auto size-3.5" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator className="mx-1.5" />
        </>
      )}
      {/* 厂商段：标签 + 钻入厂商子列表（配了 key 的厂商 + 管理模型），与下方
          模型段同构（标签立方体 → 此处云 = 外部模型服务提供方） */}
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-1.5">
          <IconCloud className="size-3.5" />
          提供商
        </DropdownMenuLabel>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            {shownProviderId !== null && (
              <ProviderLogo providerId={shownProviderId} name={shownProviderName} size={16} />
            )}
            <span className="min-w-0 flex-1 truncate">{shownProviderName}</span>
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
                onClick={() => {
                  setPickedProviderId(providerId)
                  onProviderPick?.(list[0])
                }}
              >
                <ProviderLogo providerId={providerId} name={providerDisplayName(providerId, customProviders)} size={16} />
                <span className="min-w-0 flex-1 truncate">{providerDisplayName(providerId, customProviders)}</span>
                {shownProviderId === providerId && <IconCheck className="ml-auto size-3.5" />}
              </DropdownMenuItem>
            ))}
            {groups.length > 0 && <DropdownMenuSeparator className="mx-1.5" />}
            {onManage !== undefined && (
              <DropdownMenuItem onClick={onManage}>
                {/* 齿轮+AI 字样 = "管理 AI 模型"双语义合一，与侧栏普通齿轮拉开
                    区分（2026-11-16 定稿）；16px 与上方厂商标同槽位，行文本左缘
                    对齐 */}
                <IconSettingsAi className="size-4" />
                管理模型
              </DropdownMenuItem>
            )}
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
            <span className="min-w-0 flex-1 truncate">{active?.id ?? fallback}</span>
            <ModelVisionBadge input={active?.input} />
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-60">
            {(shownProviderEntry?.[1] ?? []).map((model) => (
              <DropdownMenuItem key={model.id} onClick={() => onModelPick(model)}>
                <span className="min-w-0 flex-1 truncate">{model.id}</span>
                <ModelVisionBadge input={model.input} />
                {active?.provider === model.provider && model.id === active.id && <IconCheck className="ml-auto size-3.5" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuGroup>
      {/* 分割线收边距：原语 -mx-1 出血贴面板边，本菜单收进 mx-1.5 有呼吸感 */}
      <DropdownMenuSeparator className="mx-1.5" />
      {/* 思考力度：渐变滑杆（对标参考稿）。标签值文字色与滑杆填充同取坡道色
          （实色，无透明度文字）；停靠点由调用方给出 */}
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center justify-between">
          思考力度
          <span className="text-xs font-normal transition-colors duration-200" style={{ color: visuals.text }}>
            {visuals.label}
          </span>
        </DropdownMenuLabel>
        <ThinkingSlider value={thinking.value} stops={thinking.stops} onChange={thinking.onChange} />
      </DropdownMenuGroup>
    </>
  )
}
