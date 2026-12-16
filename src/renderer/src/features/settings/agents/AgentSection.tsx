/** 子智能体设置：与技能页共用作用域/分组/动作配方——存放位置跟着页面的作用域菜单走；读取按代次，写操作按行，旧作用域回包不重开编辑器。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { IconChevronRight, IconFolderOpen, IconPlus, IconRefresh, IconSearch } from '@tabler/icons-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Button } from '@/components/ui/button'
import { SettingsAction } from '@/features/settings/SettingsAction'
import { showErrorToast } from '@/components/ui/sonner'
import { useDeleteConfirmation } from '@/components/DeleteConfirmation'
import { Hint } from '@/components/Hint'
import { useProjectScope, type ProjectScope } from '@/hooks/use-project-scope'
import { useScopedListCache } from '@/hooks/use-scoped-list-cache'
import { groupCapabilities, pluginPresentation } from '@/lib/capability-presentation'
import { onEngineEvent } from '@/lib/engine-events'
import { unwrapIpcError } from '@/lib/ipc'
import type { AgentConfig, AgentDefinitionScope, AgentDefinitionSummary, AgentModelOverride, AgentReadResult, AgentSaveParams } from '@/env.d'
import { SettingsGroup, SettingsLoading, SettingsPage } from '../SettingsParts'
import { ScopeMenu } from '../ScopeMenu'
import { AgentEditor } from './agent-editor'
import { AgentLimitsPanel } from './agent-limits'
import { AgentRow } from './agent-row'

interface AgentSettingsSnapshot { agents: AgentDefinitionSummary[]; errors: string[]; config: AgentConfig }
const agentsCache = new Map<string, AgentSettingsSnapshot>()
/** scope = 这次保存写到哪里；location = 编辑器顶栏标明的存放位置 */
type Editor = { kind: 'new'; scope: AgentDefinitionScope; location: string } | { kind: 'edit'; initial: AgentReadResult; scope: AgentDefinitionScope; location: string }

export function AgentSection() {
  const scopeState = useProjectScope()
  const scopeKey = JSON.stringify([scopeState.selectValue, scopeState.projectCwd])
  return <AgentScopeView key={scopeKey} scopeKey={scopeKey} scopeState={scopeState} />
}

function AgentScopeView({ scopeState, scopeKey }: { scopeState: ProjectScope; scopeKey: string }) {
  const deletion = useDeleteConfirmation()
  const { value: snapshot, setValue: setSnapshot, beginRead, isCurrentRead, cancelRead } = useScopedListCache(agentsCache, scopeKey)
  const [actionError, setActionError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const active = useRef(false)
  const alive = (): boolean => active.current
  const pending = useRef(new Set<string>())
  const latestEdit = useRef<symbol | null>(null)
  const { projectCwd } = scopeState

  const refresh = useCallback(async () => {
    const read = beginRead()
    const writing = pending.current.size > 0
    try {
      const [list, config] = await Promise.all([
        window.cogent.engineRequest('agents.list', projectCwd === undefined ? {} : { cwd: projectCwd }),
        window.cogent.engineRequest('agents.config.get', {})
      ])
      if (isCurrentRead(read) && !writing && pending.current.size === 0) setSnapshot({ ...list, config })
    } catch (error) {
      if (isCurrentRead(read)) setActionError(unwrapIpcError(error))
      throw error
    }
  }, [beginRead, isCurrentRead, projectCwd, setSnapshot])

  useLayoutEffect(() => {
    active.current = true
    void refresh().catch(() => {})
    return () => { active.current = false; latestEdit.current = null; cancelRead() }
  }, [refresh, cancelRead])
  useEffect(() => onEngineEvent(event => {
    if (event.method === 'plugins.changed') void refresh().catch(() => {})
  }), [refresh])

  const runAction = async (key: string, action: () => Promise<unknown>, afterSave?: () => void): Promise<void> => {
    if (pending.current.has(key)) return
    pending.current.add(key)
    setBusy(new Set(pending.current))
    cancelRead()
    if (key === '@save') setSaveError(null)
    else setActionError(null)
    let committed = false
    try {
      await action()
      committed = true
      agentsCache.clear()
      if (!active.current) return
      afterSave?.()
    } catch (error) {
      const message = `${committed ? '已保存，但列表刷新失败：' : ''}${unwrapIpcError(error)}`
      if (!active.current) showErrorToast(`子智能体设置：${message}`)
      else if (key === '@save' && !committed) setSaveError(message)
      else setActionError(message)
    } finally {
      pending.current.delete(key)
      if (alive() && pending.current.size === 0) {
        try { await refresh() }
        catch (error) { if (alive()) setActionError(`${committed ? '已保存，但列表刷新失败：' : '列表刷新失败：'}${unwrapIpcError(error)}`) }
      }
      if (active.current) setBusy(new Set(pending.current))
    }
  }

  // 存放位置跟着页面的作用域菜单走（技能页同一配方）：在项目视图里新建就存进该项目的 .cogent/agents
  const projectLocation = scopeState.items.find(item => item.value === scopeState.selectValue)?.label ?? '本机 · 用户'
  const openCreate = (): void => {
    latestEdit.current = null
    setSaveError(null)
    setEditor(projectCwd === undefined ? { kind: 'new', scope: 'user', location: '本机 · 用户' } : { kind: 'new', scope: 'project', location: projectLocation })
  }
  const openEdit = (agent: AgentDefinitionSummary): void => {
    // 项目里的定义按 cwd 在该项目的合并视图里读、原样改写；用户级的（哪怕是在项目视图里看到的）照旧读写用户目录
    const project = agent.source === 'project' && projectCwd !== undefined
    const read = Symbol(agent.name)
    latestEdit.current = read
    setActionError(null)
    void window.cogent.engineRequest('agents.read', { name: agent.name, ...(project && { cwd: projectCwd }) }).then(initial => {
      if (latestEdit.current === read) {
        setSaveError(null)
        setEditor(project ? { kind: 'edit', initial, scope: 'project', location: projectLocation } : { kind: 'edit', initial, scope: 'user', location: '本机 · 用户' })
      }
    }, error => { if (latestEdit.current === read) setActionError(unwrapIpcError(error)) })
  }
  const closeEditor = (): void => { latestEdit.current = null; setEditor(null); setSaveError(null) }
  const save = async (input: AgentSaveParams): Promise<void> => {
    const scope = editor?.scope ?? 'user'
    await runAction('@save', () => window.cogent.engineRequest('agents.save', { ...input, ...(scope === 'project' && projectCwd !== undefined && { scope, cwd: projectCwd }) }), closeEditor)
  }
  const remove = (agent: AgentDefinitionSummary): void => deletion.ask({
    title: `删除「${agent.name}」？`,
    description: agent.source === 'project' ? '删除项目里的这一份定义文件，删除后无法恢复。' : '删除后无法恢复。',
    run: () => { void runAction(agent.name, () => window.cogent.engineRequest('agents.delete', { name: agent.name, ...(agent.source === 'project' && projectCwd !== undefined && { cwd: projectCwd }) })) }
  })
  const selectModel = (agent: AgentDefinitionSummary, selection?: AgentModelOverride): void => {
    void runAction(agent.name, () => window.cogent.engineRequest('agents.setModelOverride', {
      name: agent.name, ...(projectCwd !== undefined && { cwd: projectCwd }),
      ...(selection !== undefined && { model: selection.model ?? 'inherit', ...(selection.thoughtLevel !== undefined && { thoughtLevel: selection.thoughtLevel }) })
    }))
  }

  if (editor !== null) return <AgentEditor
    key={editor.kind === 'edit' ? editor.initial.name : '@new'}
    initial={editor.kind === 'edit' ? editor.initial : undefined}
    scope={editor.scope} location={editor.location}
    saving={busy.has('@save')} error={saveError} onSave={save} onClose={closeEditor}
  />

  const agents = snapshot?.agents ?? []
  const q = query.trim().toLowerCase()
  const visible = q === '' ? agents : agents.filter(agent => [agent.name, agent.description, agent.model, agent.tools?.join(' '), pluginPresentation(agent.pluginId ?? '', '').name].join(' ').toLowerCase().includes(q))
  const grouped = groupCapabilities(visible, agent => ({ pluginId: agent.pluginId, bundled: agent.source === 'builtin' }))
  const groups = grouped.groups.sort((a, b) => Number(a.id === 'bundled-skills') - Number(b.id === 'bundled-skills'))
  const installedCount = agents.filter(agent => agent.source !== 'builtin' && agent.source !== 'plugin').length
  const renderAgent = (agent: AgentDefinitionSummary) => <AgentRow
    key={`${agent.source}:${agent.path ?? agent.name}`} agent={agent} busy={busy.has(agent.name)}
    onToggle={enabled => { void runAction(agent.name, () => window.cogent.engineRequest('agents.setEnabled', { name: agent.name, enabled, ...(projectCwd !== undefined && { cwd: projectCwd }) })) }}
    onEdit={() => openEdit(agent)} onRemove={() => remove(agent)} onModelChange={selection => selectModel(agent, selection)} onResetModel={() => selectModel(agent)}
  />

  return <>{deletion.dialog}<SettingsPage title="子智能体" toolbar={
    <div className="flex w-full flex-wrap items-center gap-2">
      <ScopeMenu state={scopeState} />
      <div className="mx-2 h-4 w-px shrink-0 bg-border" />
      <div className="text-sm">子智能体 <span className="text-muted-foreground">{agents.length}</span></div>
      <div className="flex h-8 w-full shrink-0 items-center gap-2 rounded-lg bg-accent-foreground/5 px-3 @min-[32rem]/settings:ml-auto @min-[32rem]/settings:w-64">
        <IconSearch className="size-4 shrink-0 text-muted-foreground" />
        <input type="search" aria-label="搜索子智能体" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索子智能体" className="h-full w-full min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder" />
      </div>
    </div>
  }>
    {snapshot === null ? <SettingsLoading label="正在读取子智能体…" /> : <>
      <SettingsGroup variant="plain" label="已安装" count={installedCount} empty={grouped.installed.length === 0} actions={<>
        <Hint tip={projectCwd === undefined ? '打开用户定义目录' : '打开项目定义目录'}><SettingsAction icon disabled={busy.size > 0} aria-label={projectCwd === undefined ? '打开子智能体定义目录' : '打开项目子智能体定义目录'} onClick={() => { void window.cogent.revealAgentDir(projectCwd === undefined ? undefined : { cwd: projectCwd }).catch(error => { if (active.current) setActionError(unwrapIpcError(error)) }) }}><IconFolderOpen className="size-4" /></SettingsAction></Hint>
        <Hint tip="刷新"><SettingsAction icon aria-label="刷新子智能体" onClick={() => { setActionError(null); void refresh().catch(() => {}) }}><IconRefresh className="size-4" /></SettingsAction></Hint>
        <Button disabled={busy.has('@save')} onClick={openCreate}><IconPlus className="size-4" />新建</Button>
      </>}>
        {grouped.installed.length > 0 ? grouped.installed.map(renderAgent) : <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
          <p className="text-sm font-medium">{q !== '' ? `没有匹配「${query.trim()}」的已安装子智能体` : '尚未添加子智能体'}</p>
          {q === '' && <><p className="text-xs text-muted-foreground">创建专门的角色，让主智能体分工处理任务。</p><Button className="mt-2" onClick={openCreate}><IconPlus className="size-4" />新建子智能体</Button></>}
        </div>}
      </SettingsGroup>
      {groups.map((group, index) => <SettingsGroup key={group.id} label={group.id === 'bundled-skills' ? '内置子智能体' : group.label} count={group.items.length} variant="plain" dense={index > 0}>{group.items.map(renderAgent)}</SettingsGroup>)}
      <AgentLimitsPanel config={snapshot.config} busy={busy.has('@config')} onLimit={(key, value) => { void runAction('@config', () => window.cogent.engineRequest('agents.config.set', { limits: { [key]: value } })) }} onBackground={defaultBackground => { void runAction('@config', () => window.cogent.engineRequest('agents.config.set', { defaultBackground })) }} />
      {snapshot.errors.length > 0 && <CollapsibleDiagnostics errors={snapshot.errors} />}
    </>}
    {actionError !== null && <p role="alert" className="mt-4 text-sm text-destructive">{actionError}</p>}
  </SettingsPage></>
}

function CollapsibleDiagnostics({ errors }: { errors: string[] }) {
  return <Collapsible className="mt-4"><CollapsibleTrigger render={<SettingsAction className="w-full justify-between" />}>
    发现 {errors.length} 条配置提示<IconChevronRight className="size-4 transition-transform duration-(--hover-transition-duration) group-aria-expanded/button:rotate-90" />
  </CollapsibleTrigger><CollapsibleContent variant="settings"><div className="flex flex-col gap-1.5 pt-2 text-xs text-warning">{errors.map((error, index) => <p key={index} className="break-words">{error}</p>)}</div></CollapsibleContent></Collapsible>
}
