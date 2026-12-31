import { useId } from 'react'
/**
 * 内置供应商详情卡（2026-11-10 从 ModelsSection.tsx 拆出）：ModelsSection
 * master-detail 右栏的内置分支。模型列表 = pi 目录 ∪ 用户新增（override.models
 * 按同 id 覆盖目录值）；模型行复用 ProviderModelRow（与自定义详情共享），
 * 增改走 ModelDialog。
 */
import { useMemo, useState } from 'react'
import { HostedSearchField } from './HostedSearchField'
import { Input } from '@/components/ui/input'
import { ProviderLogo } from '@/components/ProviderLogo'
import { useEngineStore } from '@/stores/engine'
import type { ModelDef, ProviderOverrideDef } from '@/env.d'
import { ApiKeyField } from './ApiKeyField'
import { ModelDialog } from './ModelDialog'
import {
  AddModelButton,
  disabledAfterRename,
  ProviderModelRow,
  toggleDisabledModel,
} from './ProviderModelRow'
import { FIELD_GAP, FIELD_LABEL } from './models-recipes'

/** 内置供应商详情：模型列表 = pi 目录 ∪ 用户新增（override.models 按同 id 覆盖
    目录值）。目录行可编辑（生成覆盖 = "改配置"）、可禁用（disabledModels）；
    被覆盖行可删除（还原目录值），未动过的目录行只能禁用 */
export function BuiltinProviderDetail({
  providerId,
  name,
  override,
  onPatchOverride,
}: {
  providerId: string
  name: string
  override: ProviderOverrideDef | null
  onPatchOverride: (providerId: string, update: (current: ProviderOverrideDef) => Partial<ProviderOverrideDef>) => void
}) {
const formId = useId()

  const [value, setValue] = useState(override?.baseUrl ?? '')
  const models = useEngineStore((s) => s.models)
  const baseUrl = value.trim() || (providerId === 'deepseek' ? 'https://api.deepseek.com' : '')
  const catalog = useMemo(
    () => models.filter((m) => m.provider === providerId),
    [models, providerId]
  )
  const catalogMap = useMemo(() => new Map(catalog.map((m) => [m.id, m])), [catalog])
  const customModels = override?.models ?? []
  const disabledIds = override?.disabledModels ?? []
  const disabled = new Set(disabledIds)
  const [dialog, setDialog] = useState<{ initial: ModelDef | null } | null>(null)

  // 合并行：目录（被覆盖项的值取 override.models）+ 目录外新增 + 已禁用的目录 id，
  // 最后统一按 id 排序 —— 行序必须与开关状态解耦（2026-11-10 用户反馈：禁用/启用
  // 会让行从目录位跳到末尾裸 id 行再跳回，来回搬家容易点错）。
  // 禁用行必须复活展示：引擎不注册被禁模型 → 它从 models.list/catalog 消失，
  // 但开关语义是可逆的 —— 行也跟着消失的话就永远打不开了（裸 id 行，无标签；
  // 重新打开后模型回到 models.list，完整信息随 catalog 回来，位置不动）。
  // 显示一律用 id（2026-11-10 定调）：目录营销名（DeepSeek V4 Pro 之类）与
  // API id 不对应，所见即所传；name 不参与呈现（2026-11-09 的目录名统一已废弃）
  const merged = useMemo(() => {
    const rows: Array<{ def: ModelDef; shadowed: boolean }> = catalog.map((m) => {
      const shadow = customModels.find((x) => x.id === m.id)
      return {
        def: shadow ?? {
          id: m.id,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          ...(m.input !== undefined && { input: m.input }),
          reasoning: m.reasoning,
          ...(m.thinkingLevelMap !== undefined && { thinkingLevelMap: m.thinkingLevelMap }),
          ...(m.compat !== undefined && { compat: m.compat })
        },
        shadowed: shadow !== undefined
      }
    })
    rows.push(
      ...customModels
        .filter((x) => !catalog.some((m) => m.id === x.id))
        .map((m) => ({ def: m, shadowed: true }))
    )
    // 已禁用且不在 catalog（被引擎滤掉）也不被 override.models 接管的 id；
    // 引擎未应用的窗口期（旧进程）id 仍在 catalog → 上面已渲染，这里跳过防重复
    rows.push(
      ...disabledIds
        .filter((id) => !catalogMap.has(id) && !customModels.some((x) => x.id === id))
        .map((id) => ({ def: { id }, shadowed: false }))
    )
    return rows.sort((a, b) => a.def.id.localeCompare(b.def.id))
  }, [catalog, customModels, catalogMap, disabledIds])

  const toggleModel = (modelId: string, on: boolean): void => {
    onPatchOverride(providerId, (current) => ({
      disabledModels: toggleDisabledModel(current.disabledModels ?? [], modelId, on)
    }))
  }
  const saveModel = (model: ModelDef, originalId: string | null): void => {
    onPatchOverride(providerId, (current) => ({
      models: [...(current.models ?? []).filter((m) => m.id !== originalId && m.id !== model.id), model],
      disabledModels: disabledAfterRename(current.disabledModels, originalId, model.id)
    }))
  }
  // 删除目录模型的覆盖时还原目录能力。
  const deleteModel = (modelId: string): void => {
    onPatchOverride(providerId, (current) => ({
      models: (current.models ?? []).filter((m) => m.id !== modelId),
      disabledModels: (current.disabledModels ?? []).filter((id) => id !== modelId)
    }))
  }

  return (
    <>
      <header className="flex items-center gap-3">
        <ProviderLogo providerId={providerId} size={28} className="rounded-lg" />
        <span className="min-w-0 flex-1 truncate text-base font-semibold">{name}</span>
      </header>

      <ApiKeyField providerId={providerId} />

      <div className={FIELD_GAP}>
        <label htmlFor={formId + "-field-0"} className={FIELD_LABEL}>Base URL</label>
        <Input id={formId + "-field-0"}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() =>
            value.trim() !== (override?.baseUrl ?? '') &&
            onPatchOverride(providerId, () => ({ baseUrl: value.trim() }))
          }
          placeholder="留空走官方端点；填中转/代理地址覆盖"
          className="mt-1.5 rounded-lg text-sm"
          autoComplete="off"
        />
      </div>

      <HostedSearchField providerId={providerId} baseUrl={baseUrl} api="openai-completions" />

      {/* 模型列表：目录行（编辑=覆盖 / 开关=禁用）+ 新增行（可删） */}
      <div className={FIELD_GAP}>
        <div className="flex items-center justify-between">
          <label className={FIELD_LABEL}>模型列表</label>
          <AddModelButton onClick={() => setDialog({ initial: null })} />
        </div>
        {/* 目录全量展示（2026-11-20 撤前 8 截断 + 尾行计数）：列表限高
            max-h-96（= 8 行 × 48px，保留旧截断的视觉高度），滚动发生在
            列表内部不推长右栏页面 */}
        <div className="scroll-fade-y scroll-fade-edges mt-2 max-h-96 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {merged.map(({ def: row, shadowed }) => (
            <ProviderModelRow
              key={row.id}
              providerId={providerId}
              def={row}
              enabled={!disabled.has(row.id)}
              onToggle={(on) => toggleModel(row.id, on)}
              onEdit={() => setDialog({ initial: row })}
              onDelete={shadowed ? () => deleteModel(row.id) : undefined}
            />
          ))}
          {merged.length === 0 && (
            <div className="flex h-10 items-center justify-center text-xs text-muted-foreground">
              暂无模型
            </div>
          )}
        </div>
      </div>

      <ModelDialog
        open={dialog !== null}
        initial={dialog?.initial ?? null}
        catalog={catalogMap}
        baseUrl={baseUrl}
        onClose={() => setDialog(null)}
        onSave={saveModel}
      />
    </>
  )
}
