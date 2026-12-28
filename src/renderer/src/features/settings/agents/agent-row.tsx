/** 子智能体定义行：沿用能力页的图标/名称/两行说明；只读定义单独改模型，用户定义进入编辑器。 */
import { useState } from 'react'
import { IconChevronRight, IconPencil, IconTrash } from '@tabler/icons-react'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { SettingsAction, SettingsActions } from '@/features/settings/SettingsAction'
import { Switch } from '@/components/ui/switch'
import { Hint } from '@/components/Hint'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import type { AgentDefinitionSummary, AgentModelOverride } from '@/env.d'
import { AgentModelFields } from './agent-model-fields'
import { agentDefinitionModelLabel, agentDisplayName, agentSourceLabel, agentToolsLabel, editableAgent } from './agent-presentation'

export function AgentRow({ agent, busy, onToggle, onEdit, onRemove, onModelChange, onResetModel }: {
  agent: AgentDefinitionSummary
  busy: boolean
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onRemove: () => void
  onModelChange: (selection: AgentModelOverride) => void
  onResetModel: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const editable = editableAgent(agent)
  const source = agentSourceLabel(agent)
  const hasDetails = (agent.diagnostics?.length ?? 0) > 0 || (agent.unsupportedFields?.length ?? 0) > 0
  const declared = agentDefinitionModelLabel(agent.definitionModel)
  return <Collapsible open={expanded} onOpenChange={setExpanded} className="group min-w-0 py-4" data-agent-row={agent.name}>
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-3 @min-[34rem]/settings:grid-cols-[minmax(0,1fr)_auto_auto]">
      <div className="flex min-w-0 items-center gap-3">
        {/* 定义头像：脸谱的浅底档，身份色与对话里同一个求值（声明色优先，否则按类型名取缺省） */}
        <SubagentFace state="waiting" name={agent.name} color={agent.color} tinted className="size-10" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium" title={agent.name}>{agentDisplayName(agent)}</span>
            <Hint tip={[agent.tools?.join('、') ?? '继承主会话工具', ...(agent.disallowedTools?.length ? [`排除：${agent.disallowedTools.join('、')}`] : [])].join('\n')}>
              <span className="text-xs text-muted-foreground">{agentToolsLabel(agent)}</span>
            </Hint>
            {!agent.enabled && <Badge variant="secondary" size="sm">已停用</Badge>}
            {source !== undefined && <Badge variant="secondary" size="sm">{source}</Badge>}
            {agent.planOnly === true && <Badge variant="secondary" size="sm">只读</Badge>}
          </div>
          <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{agent.description}</p>
          {editable && agent.model !== undefined && <p className="mt-1 truncate text-xs text-muted-foreground">{agent.model}{agent.thoughtLevel ? ` · ${agent.thoughtLevel}` : ''}</p>}
        </div>
      </div>
      {!editable && <div className="col-span-2 row-start-2 flex min-w-0 max-w-full items-start @min-[34rem]/settings:col-span-1 @min-[34rem]/settings:col-start-2 @min-[34rem]/settings:row-start-1">
          {/* 行内不再放恢复钮：定义没声明模型时「继承主会话」就是默认；声明了的，菜单首部另有「恢复定义默认」 */}
          <AgentModelFields compact label={`${agent.name} 模型`} model={agent.model} thoughtLevel={agent.thoughtLevel} disabled={busy} onChange={onModelChange}
            restore={declared === undefined || agent.modelOverride === undefined ? undefined : { key: 'restore', label: `恢复定义默认（${declared}）`, onPick: onResetModel }} />
        </div>}
      <div className="col-start-2 row-start-1 flex max-w-full items-center gap-4 @min-[34rem]/settings:col-start-3">
        <Switch checked={agent.enabled} disabled={busy} onCheckedChange={onToggle} aria-label={`${agent.name} 启用`} />
        {(editable || hasDetails) && <SettingsActions>
          {editable && <>
            <Hint tip="编辑"><SettingsAction icon disabled={busy} onClick={onEdit} aria-label={`编辑 ${agent.name}`}><IconPencil className="size-4" /></SettingsAction></Hint>
            <Hint tip="删除"><SettingsAction icon destructive disabled={busy} onClick={onRemove} aria-label={`删除 ${agent.name}`}><IconTrash className="size-4" /></SettingsAction></Hint>
          </>}
          {hasDetails && <CollapsibleTrigger render={<SettingsAction icon aria-label={`${expanded ? '收起' : '配置提示'} ${agent.name}`} />}>
            <IconChevronRight className="size-4 transition-transform duration-(--hover-transition-duration) group-aria-expanded/button:rotate-90" />
          </CollapsibleTrigger>}
        </SettingsActions>}
      </div>
    </div>
    {hasDetails && <CollapsibleContent variant="settings"><div className="flex flex-col gap-1.5 pt-3 text-xs text-warning">
      {agent.diagnostics?.map((diagnostic, index) => <p key={index}>{diagnostic}</p>)}
      {(agent.unsupportedFields?.length ?? 0) > 0 && <p>未支持字段：{agent.unsupportedFields?.join('、')}</p>}
    </div></CollapsibleContent>}
  </Collapsible>
}
