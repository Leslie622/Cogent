/** 子智能体页内编辑器：常用字段优先，继承与显式配置分开；未改的 frontmatter 字段不回写。顶栏标明存到哪里。 */
import { useId, useState } from 'react'
import { IconArrowLeft, IconChevronRight, IconDeviceDesktop } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupSwatch } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SettingsAction } from '@/features/settings/SettingsAction'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { defaultAgentColor } from '@/lib/subagents'
import { AGENT_COLORS, AGENT_DEFINITION_NAME_PATTERN, AGENT_MAX_TURNS_CAP } from '@shared/renderer-contracts'
import type { AgentDefinitionScope, AgentReadResult, AgentSaveParams } from '@/env.d'
import { SettingsPage } from '../SettingsParts'
import { AgentModelFields } from './agent-model-fields'

const COLORS = { red: '红色', blue: '蓝色', green: '绿色', yellow: '黄色', purple: '紫色', orange: '橙色', pink: '粉色', cyan: '青色' }
const TOOL_OPTIONS = [
  ['read', '读取文件'], ['grep', '搜索内容'], ['find', '查找文件'], ['ls', '列出目录'],
  ['write', '写入文件'], ['edit', '编辑文件'], ['bash', '终端命令'],
  ['skill', '调用技能'], ['tool_search', '搜索 MCP 工具'], ['ask_user', '向用户提问']
] as const
const TOOL_MODES = [{ value: 'inherit', label: '继承全部工具' }, { value: 'custom', label: '自定义可用工具' }, { value: 'none', label: '不提供工具' }] as const
const BACKGROUND = [{ value: 'inherit', label: '跟随全局默认' }, { value: 'background', label: '后台运行' }, { value: 'foreground', label: '前台等待' }]
type ToolMode = NonNullable<AgentSaveParams['toolsMode']>
const modeOf = (tools: string[] | undefined): ToolMode => tools === undefined || tools.includes('*') ? 'inherit' : tools.length === 0 ? 'none' : 'custom'
const listOf = (text: string): string[] => [...new Set(text.split(/[,\n]/).map(item => item.trim()).filter(Boolean))]

export function AgentEditor({ initial, scope, location, saving, error, onSave, onClose }: {
  initial?: AgentReadResult
  /** 存到哪里（跟页面的作用域菜单走）；这里只管说明文字，落点由保存时的 scope 与 cwd 决定 */
  scope: AgentDefinitionScope
  /** 顶栏的存放位置文案，与作用域菜单的触发器同一说法 */
  location: string
  saving: boolean
  error: string | null
  onSave: (input: AgentSaveParams) => Promise<void>
  onClose: () => void
}) {
  const id = useId()
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [body, setBody] = useState(initial?.body ?? '')
  const [color, setColor] = useState(initial?.color ?? defaultAgentColor(initial?.name ?? 'general'))
  const [colorTouched, setColorTouched] = useState(false)
  const [model, setModel] = useState(initial?.model)
  const [thoughtLevel, setThoughtLevel] = useState(initial?.thoughtLevel)
  const [modelTouched, setModelTouched] = useState(false)
  const [toolMode, setToolMode] = useState<ToolMode>(modeOf(initial?.tools))
  const [tools, setTools] = useState(initial?.tools ?? [])
  const [toolsTouched, setToolsTouched] = useState(false)
  const known = new Set<string>(TOOL_OPTIONS.map(([tool]) => tool))
  const [extraTools, setExtraTools] = useState((initial?.tools ?? []).filter(tool => !known.has(tool) && tool !== '*').join(', '))
  const [disallowedTools, setDisallowedTools] = useState(initial?.disallowedTools?.join(', ') ?? '')
  const [maxTurns, setMaxTurns] = useState(initial?.maxTurns?.toString() ?? '')
  const [background, setBackground] = useState(initial?.background === undefined ? 'inherit' : initial.background ? 'background' : 'foreground')
  const [injectAgentsMd, setInjectAgentsMd] = useState(initial?.injectAgentsMd !== false)
  const [advanced, setAdvanced] = useState(false)
  const [validation, setValidation] = useState<string | null>(null)
  const editing = initial !== undefined

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (saving) return
    if (!AGENT_DEFINITION_NAME_PATTERN.test(name.trim())) { setValidation('名称只能包含小写字母、数字、连字符，长度为 1–64 个字符。'); return }
    if (description.trim().length > 1024) { setValidation('描述不能超过 1024 个字符。'); return }
    const turns = maxTurns.trim() === '' ? null : Number(maxTurns)
    if (turns !== null && (!Number.isInteger(turns) || turns < 1 || turns > AGENT_MAX_TURNS_CAP)) { setValidation(`轮数上限须为 1–${AGENT_MAX_TURNS_CAP} 的整数。`); return }
    const selectedTools = [...new Set([...tools.filter(tool => known.has(tool)), ...listOf(extraTools)])]
    if (toolMode === 'custom' && selectedTools.length === 0) { setValidation('请至少选择一个工具，或改为「不提供工具」。'); return }
    setValidation(null)
    await onSave({
      name: name.trim(), description: description.trim(), body,
      ...((!editing || colorTouched) && { color }),
      ...(modelTouched && { model: model ?? '', thoughtLevel: thoughtLevel ?? '' }),
      ...((!editing || toolsTouched) && { toolsMode: toolMode, ...(toolMode === 'custom' && { tools: selectedTools }) }),
      ...(disallowedTools !== (initial?.disallowedTools?.join(', ') ?? '') && { disallowedTools: listOf(disallowedTools) }),
      ...(maxTurns !== (initial?.maxTurns?.toString() ?? '') && { maxTurns: turns }),
      ...(background !== (initial?.background === undefined ? 'inherit' : initial.background ? 'background' : 'foreground') && { background: background === 'inherit' ? null : background === 'background' }),
      ...((!editing || injectAgentsMd !== (initial.injectAgentsMd !== false)) && { injectAgentsMd })
    })
  }

  return <SettingsPage title={editing ? '编辑子智能体' : '新建子智能体'} desc={editing ? '修改配置，保存后返回列表。' : scope === 'project' ? '设置角色、模型和工具，交给主智能体按需调用。只在这个项目的会话里生效，同名的用户级定义被它覆盖。' : '设置角色、模型和工具，交给主智能体按需调用。'} toolbar={
    <div className="flex w-full items-center justify-between gap-3">
      <SettingsAction disabled={saving} onClick={onClose}><IconArrowLeft className="size-4" />返回列表</SettingsAction>
      <span data-editor-location className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"><IconDeviceDesktop className="size-4 shrink-0" /><span className="truncate">{location}</span></span>
    </div>
  }>
    <form onSubmit={event => { void submit(event) }} className="mt-6 flex min-w-0 flex-col gap-5 rounded-lg border border-border p-5" aria-label={editing ? `编辑 ${initial.name}` : '新建子智能体'}>
      <div className="grid min-w-0 gap-5 @min-[36rem]/settings:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <label htmlFor={`${id}-name`} className="text-sm">名称</label>
          <Input id={`${id}-name`} className="mt-1.5" value={name} onChange={event => setName(event.target.value)} placeholder="code-reviewer" disabled={editing || saving} autoFocus={!editing} maxLength={64} />
        </div>
        <div className="min-w-0">
          <span id={`${id}-color`} className="text-sm">颜色标记</span>
          <RadioGroup value={color} onValueChange={value => { setColor(value); setColorTouched(true) }} disabled={saving} aria-labelledby={`${id}-color`} className="mt-1.5 flex flex-wrap gap-0.5">
            {AGENT_COLORS.map(value => <RadioGroupSwatch key={value} value={value} label={COLORS[value]}>
              <SubagentFace state="waiting" tinted color={value} name={value} className="size-5" />
            </RadioGroupSwatch>)}
          </RadioGroup>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-sm">模型与思考</span>
        <AgentModelFields model={model} thoughtLevel={thoughtLevel} disabled={saving} align="start" onChange={next => { setModel(next.model); setThoughtLevel(next.thoughtLevel); setModelTouched(true) }} />
      </div>
      <div>
        <label htmlFor={`${id}-description`} className="text-sm">描述</label>
        <Input id={`${id}-description`} className="mt-1.5" value={description} onChange={event => setDescription(event.target.value)} placeholder="主智能体根据这段说明决定何时委派" disabled={saving} maxLength={1024} />
      </div>
      <div>
        <span className="text-sm">可用工具</span>
        <div className="mt-1.5 flex flex-wrap items-center gap-3">
          <Select value={toolMode} items={TOOL_MODES} disabled={saving} onValueChange={next => { if (next !== null) { setToolMode(next); setToolsTouched(true) } }}>
            <SelectTrigger aria-label="可用工具" className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent><SelectGroup>{TOOL_MODES.map(mode => <SelectItem key={mode.value} value={mode.value}>{mode.label}</SelectItem>)}</SelectGroup></SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">只能使用主会话已经提供的工具。</span>
        </div>
        {toolMode === 'custom' && <div className="mt-3 flex flex-col gap-3 rounded-lg border border-border p-3">
          <div className="grid gap-x-4 gap-y-3 @min-[32rem]/settings:grid-cols-2">
            {TOOL_OPTIONS.map(([tool, label]) => <label key={tool} className="flex items-center gap-2 text-sm">
              <Checkbox checked={tools.includes(tool)} disabled={saving} onCheckedChange={checked => { setTools(checked ? [...tools, tool] : tools.filter(item => item !== tool)); setToolsTouched(true) }} />
              {label}<span className="text-xs text-muted-foreground">{tool}</span>
            </label>)}
          </div>
          <label className="text-xs text-muted-foreground" htmlFor={`${id}-extra-tools`}>其他工具名（含 MCP 工具，逗号分隔）</label>
          <Input id={`${id}-extra-tools`} value={extraTools} disabled={saving} onChange={event => { setExtraTools(event.target.value); setToolsTouched(true) }} placeholder="mcp__server__tool" />
        </div>}
      </div>
      <div>
        <label htmlFor={`${id}-body`} className="text-sm">系统提示词</label>
        <Textarea id={`${id}-body`} value={body} onChange={event => setBody(event.target.value)} rows={7} className="mt-1.5 min-h-40 resize-y" placeholder="描述这个子智能体的角色、边界和工作规则…" disabled={saving} />
      </div>
      <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-3 py-2.5">
        <label htmlFor={`${id}-instructions`} className="text-sm">注入 AGENTS.md</label>
        <Switch id={`${id}-instructions`} checked={injectAgentsMd} disabled={saving} onCheckedChange={setInjectAgentsMd} />
      </div>
      <Collapsible open={advanced} onOpenChange={setAdvanced}>
        <CollapsibleTrigger render={<SettingsAction disabled={saving} className="w-full justify-between" />}>
          高级设置<IconChevronRight className="size-4 transition-transform duration-(--hover-transition-duration) group-aria-expanded/button:rotate-90" />
        </CollapsibleTrigger>
        <CollapsibleContent variant="settings"><div className="grid gap-4 pt-4 @min-[32rem]/settings:grid-cols-2">
          <div><label htmlFor={`${id}-turns`} className="text-sm">轮数上限</label><Input id={`${id}-turns`} type="number" min={1} max={AGENT_MAX_TURNS_CAP} value={maxTurns} onChange={event => setMaxTurns(event.target.value)} placeholder="跟随全局默认" disabled={saving} className="mt-1.5" /></div>
          <div><span className="text-sm">默认运行方式</span><Select value={background} items={BACKGROUND} disabled={saving} onValueChange={next => { if (next !== null) setBackground(next) }}><SelectTrigger aria-label="默认运行方式" className="mt-1.5 w-full"><SelectValue /></SelectTrigger><SelectContent><SelectGroup>{BACKGROUND.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectGroup></SelectContent></Select></div>
          <div className="@min-[32rem]/settings:col-span-2"><label htmlFor={`${id}-disallowed`} className="text-sm">排除工具</label><Input id={`${id}-disallowed`} value={disallowedTools} onChange={event => setDisallowedTools(event.target.value)} disabled={saving} placeholder="逗号分隔，例如 bash, write" className="mt-1.5" /></div>
        </div></CollapsibleContent>
      </Collapsible>
      {(validation ?? error) !== null && <p role="alert" className="text-sm text-destructive">{validation ?? error}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <SettingsAction type="button" disabled={saving} onClick={onClose}>取消</SettingsAction>
        <Button type="submit" disabled={saving || name.trim() === '' || description.trim() === '' || body.trim() === ''}>{saving ? '保存中…' : '保存'}</Button>
      </div>
    </form>
  </SettingsPage>
}
