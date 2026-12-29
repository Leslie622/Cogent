import { useScopedListCache } from '@/hooks/use-scoped-list-cache'
import { useDeleteConfirmation } from '@/components/DeleteConfirmation'
import { onEngineEvent } from '@/lib/engine-events'
/**
 * 设置 · 插件分区（docs/模块/插件座.md）：数据真源 = 引擎 PluginStore（bundled 内置 + ~/.cogent/plugins
 * 已装索引 + 项目 .cogent/plugins.json 开发目录）与两级启停状态文件。plugins.* 经 engine:request 通用代理；
 * 安装（目录 / ZIP）与打开目录经主进程受信任特权 IPC 直达 Host，不让 renderer 传任意本机路径。
 *
 * 关键特性：
 * - 来源域分开展示（内置 / 本地已装 / 项目开发目录），同名不同来源各自独立启停；
 * - 组件级诊断（manifest / 技能 / 子智能体 / MCP / 面板）就地展示，单个组件损坏不影响其余合法组件；
 * - 插件可携带子智能体（`agents/*.md`，限定名 `<pluginId>:<name>`）：这里列出组件，启停与点名在「子智能体」分区；
 * - 开发目录插件的 MCP 需项目显式审阅（pendingTrust 卡片 → 信任 / 拒绝），快照变更自动失效；
 * - 回合边界热刷新：启停 / 卸载 / 安装在下一回合生效，`plugins.changed` 事件即时刷新列表。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  IconAlertTriangle,
  IconChevronRight,
  IconFileZip,
  IconFolderOpen,
  IconFolderPlus,
  IconRefresh,
  IconTrash
} from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { SettingsAction, SettingsActions } from '@/features/settings/SettingsAction'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Switch } from '@/components/ui/switch'
import { Hint } from '@/components/Hint'
import { CapabilityIcon } from '@/components/CapabilityIcon'
import { pluginPresentation } from '@/lib/capability-presentation'
import { SettingsGroup, SettingsLoading, SettingsPage } from '../SettingsParts'
import { ScopeMenu } from '../ScopeMenu'
import { BADGE } from '../models/models-recipes'
import { unwrapIpcError } from '@/lib/ipc'
import { useProjectScope, type ProjectScope } from '@/hooks/use-project-scope'
import type { PluginDescriptor } from '@/env.d'
import { useHomeStore } from '@/stores/home'
import { useUiStore } from '@/stores/ui'
import { useWorkspaceStore } from '@/stores/workspace'
import { useAttachmentStore } from '@/stores/attachments'
import { ENTITY_SENTINEL } from '@/lib/composer/types'

/** 列表缓存（模块级，按作用域键）：避免切分区重挂载塌成加载卡 */
const pluginsCache = new Map<string, PluginDescriptor[]>()

function sourceBadge(plugin: PluginDescriptor): string {
  if (plugin.sourceKind === 'bundled') return '内置'
  if (plugin.sourceKind === 'dev') return '项目开发目录'
  return '本地已装'
}

function formatLabel(format: PluginDescriptor['manifestFormat']): string {
  if (format === 'agent-plugins-1.0') return 'Agent Plugins 1.0.0'
  if (format === 'claude-compat') return '.claude-plugin 兼容'
  if (format === 'codex-compat') return '.codex-plugin 兼容'
  return '.zcode-plugin 兼容'
}

export function PluginsSection() {
  const scopeState = useProjectScope()
  const scopeKey = JSON.stringify([scopeState.selectValue, scopeState.projectCwd])
  return <PluginScopeView key={scopeKey} scopeKey={scopeKey} scopeState={scopeState} />
}

function PluginScopeView({ scopeState, scopeKey }: { scopeState: ProjectScope; scopeKey: string }) {
  const deletion = useDeleteConfirmation()

  const { value: plugins, setValue: setPlugins, beginRead, isCurrentRead, cancelRead } = useScopedListCache(pluginsCache, scopeKey)
  const [errors, setErrors] = useState<string[]>([])
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const active = useRef(false)

  const scope = scopeState.scope
  const projectId = scopeState.project?.id
  const projectCwd = scopeState.projectCwd
  const scopeParams = useMemo(() => scope === 'project' && projectCwd !== undefined ? { cwd: projectCwd, projectId } : {}, [scope, projectCwd, projectId])

  const refresh = useCallback(async () => {
    const read = beginRead()
    const result = await window.cogent.engineRequest('plugins.list', scopeParams)
    if (!active.current || !isCurrentRead(read)) return
    pluginsCache.set(scopeKey, result.plugins)
    setPlugins(result.plugins)
    setErrors(result.errors)
  }, [scopeParams, scopeKey])

  useLayoutEffect(() => {
    active.current = true
    void refresh().catch((error) => { if (active.current) setActionError(unwrapIpcError(error)) })
    return () => { active.current = false; cancelRead() }
  }, [refresh])

  useEffect(() => onEngineEvent((event) => {
    if (event.method !== 'plugins.changed') return
    void refresh().catch(() => undefined)
  }), [refresh])

  const runAction = async (operation: () => Promise<string | void>, reload = true): Promise<void> => {
    setBusy(true)
    setActionError(null)
    setActionNotice(null)
    try {
      const notice = await operation()
      if (reload) await refresh()
      if (active.current && notice !== undefined) setActionNotice(notice)
    } catch (error) {
      if (active.current) setActionError(unwrapIpcError(error))
    } finally {
      if (active.current) setBusy(false)
    }
  }

  const toggle = (plugin: PluginDescriptor, enabled: boolean): void => {
    void runAction(async () => {
      await window.cogent.engineRequest('plugins.setEnabled', {
        pluginId: plugin.pluginId,
        scope,
        value: enabled ? 'enabled' : 'disabled',
        ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
      })
    })
  }

  const resetOverride = (plugin: PluginDescriptor): void => {
    if (projectCwd === undefined) return
    void runAction(async () => {
      await window.cogent.engineRequest('plugins.setEnabled', { pluginId: plugin.pluginId, scope: 'project', cwd: projectCwd, value: 'inherit' })
    })
  }

  const uninstall = (plugin: PluginDescriptor): void => {
    deletion.ask({
      title: `删除「${plugin.name}」？`, description: "将卸载插件，已有插件数据目录会保留。", run: () => {
void runAction(async () => {
          await window.cogent.engineRequest('plugins.uninstall', { pluginId: plugin.pluginId })
          return `已卸载插件「${plugin.name}」（插件数据目录默认保留）`
        })
      }
    })
  }

  const decideTrust = (plugin: PluginDescriptor, decision: 'trust' | 'reject'): void => {
    if (plugin.pendingTrust === undefined || projectCwd === undefined || projectId === undefined) return
    void runAction(async () => {
      await window.cogent.engineRequest('plugins.trust.decide', {
        projectId, cwd: projectCwd, pluginId: plugin.pluginId,
        snapshotSha256: plugin.pendingTrust!.snapshotSha256, decision
      })
      return decision === 'trust' ? `已信任「${plugin.name}」的 MCP 定义（内容变更后需重新审阅）` : `已拒绝「${plugin.name}」的 MCP 定义`
    })
  }

  const install = (kind: 'directory' | 'zip'): void => {
    void runAction(async () => {
      const result = await window.cogent.installPlugin({ kind })
      if (result.canceled) return
      const parts = [`已安装插件「${result.pluginId}」${result.version !== undefined ? ` ${result.version}` : ''}：${result.skills.length} 枚技能、${result.agents?.length ?? 0} 个子智能体、${result.mcpServers.length} 个 MCP 服务`]
      if (result.diagnostics.some((d) => d.level === 'error')) parts.push(`${result.diagnostics.filter((d) => d.level === 'error').length} 个组件因错误被隔离，详见列表诊断`)
      return parts.join('；')
    })
  }

  const reveal = (plugin: PluginDescriptor): void => {
    void (async () => {
      setActionError(null)
      try {
        await window.cogent.revealPluginDir({ pluginId: plugin.pluginId, ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd }) })
      } catch (error) {
        if (active.current) setActionError(unwrapIpcError(error))
      }
    })()
  }

  const tryPlugin = (plugin: PluginDescriptor): void => {
    void runAction(async () => {
      useHomeStore.getState().startNewChat(scope === 'project' ? projectId : undefined)
      const current = useHomeStore.getState().session
      if (current.kind !== 'new') return
      const scopeId = `draft:${current.draftId ?? 'default'}`
      const workspace = useWorkspaceStore.getState()
      workspace.setScope(scopeId, current.projectId)
      const surface = plugin.surfaces.at(0)
      if (surface !== undefined) workspace.openMcpApp({ sessionId: scopeId, launchMode: 'surface', serverName: surface.serverName, resourceUri: surface.resourceUri, title: surface.title, pluginId: plugin.pluginId, surfaceId: surface.id }, scopeId)
      else {
        const draftId = `new-${current.draftId ?? 'default'}`
        await useAttachmentStore.getState().load(draftId)
        const attachments = useAttachmentStore.getState(), draft = attachments.drafts[draftId]!
        const skill = plugin.skills.at(0)
        if (skill === undefined) attachments.setContent(draftId, `${draft.text}\n试用插件 ${plugin.name}：`, draft.entities)
        else attachments.setContent(draftId, `${draft.text}${ENTITY_SENTINEL} `, [...draft.entities, { id: crypto.randomUUID(), kind: 'skill', name: skill.name, pluginId: plugin.pluginId, ref: skill.qualifiedRef, scope: plugin.sourceKind === 'bundled' ? 'bundled' : 'user' }])
      }
      useUiStore.getState().setView('home')
    }, false)
  }

  const cogentApi = window.cogent as Partial<typeof window.cogent> | undefined
  const canInstall = typeof cogentApi?.installPlugin === 'function'
  const count = plugins?.length ?? 0
  const installed = plugins?.filter((plugin) => plugin.sourceKind === 'local') ?? []
  const development = plugins?.filter((plugin) => plugin.sourceKind === 'dev') ?? []
  const bundled = plugins?.filter((plugin) => plugin.sourceKind === 'bundled') ?? []

  const renderPlugin = (plugin: PluginDescriptor) => {
    const display = pluginPresentation(plugin.pluginId, plugin.name, plugin.description)
    const diags = plugin.diagnostics
    const hasError = diags.some((d) => d.level === 'error')
    const hasWarning = diags.some((d) => d.level === 'warn')
    const isOpen = expanded === plugin.pluginId
    const agents = plugin.agents ?? []
    const componentSummary = [
      plugin.skills.length > 0 ? `${plugin.skills.length} 技能` : null,
      agents.length > 0 ? `${agents.length} 子智能体` : null,
      plugin.mcpServers.length > 0 ? `${plugin.mcpServers.length} MCP` : null,
      plugin.surfaces.length > 0 ? `${plugin.surfaces.length} 面板` : null
    ].filter((v): v is string => v !== null).join(' · ')
    return (
      <Collapsible key={plugin.pluginId} open={isOpen} onOpenChange={(open) => setExpanded(open ? plugin.pluginId : null)} className="min-w-0 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
            <CapabilityIcon kind={display.icon} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium">{display.name}</span>
                {plugin.sourceKind !== 'bundled' && plugin.version !== undefined && <span className={BADGE}>{plugin.version}</span>}
                {plugin.sourceKind !== 'bundled' && <span className={BADGE}>{sourceBadge(plugin)}</span>}
                {!plugin.enabled && <span className={BADGE}>已禁用</span>}
                {plugin.override !== undefined && <span className={BADGE}>项目覆盖</span>}
                {plugin.pendingTrust !== undefined && (
                  <span className="rounded-md bg-warning/10 px-1.5 py-0.5 text-xs text-warning">待审阅 MCP</span>
                )}
                {hasError && <span className="rounded-md bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">组件错误</span>}
                {hasWarning && !hasError && <span className="rounded-md bg-warning/10 px-1.5 py-0.5 text-xs text-warning">规范提示</span>}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                {display.description !== undefined && <span className="truncate">{display.description}</span>}
              </div>
            </div>
          </div>
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-4">
            <Switch
              checked={plugin.enabled}
              disabled={busy}
              onCheckedChange={(checked: boolean) => toggle(plugin, checked)}
              aria-label={`${plugin.name} 启用`}
            />
            <SettingsActions>
              <SettingsAction disabled={busy || !plugin.enabled || plugin.pendingTrust !== undefined} onClick={() => tryPlugin(plugin)}>立即试用</SettingsAction>
              {canInstall && (
                <Hint tip="打开插件目录" side="top">
                  <SettingsAction icon disabled={busy} onClick={() => reveal(plugin)} aria-label={`打开 ${plugin.name} 目录`}>
                    <IconFolderOpen className="size-4" />
                  </SettingsAction>
                </Hint>
              )}
              {plugin.uninstallable && (
                <Hint tip="卸载（保留插件数据目录）" side="top">
                  <SettingsAction icon destructive disabled={busy} onClick={() => uninstall(plugin)} aria-label={`卸载 ${plugin.name}`}>
                    <IconTrash className="size-4" />
                  </SettingsAction>
                </Hint>
              )}
              <CollapsibleTrigger render={<SettingsAction icon aria-label={`${isOpen ? '收起' : '详情'} ${display.name}`} />}>
                <IconChevronRight className="size-4 transition-transform duration-(--hover-transition-duration) group-aria-expanded/button:rotate-90 motion-reduce:transition-none" />
              </CollapsibleTrigger>
            </SettingsActions>
          </div>
        </div>

        {plugin.pendingTrust !== undefined && (
          <div className="mt-3 rounded-md border border-warning/40 bg-warning/5 px-3.5 py-2.5 text-xs">
            <div className="flex items-start gap-2 font-medium text-foreground">
              <IconAlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <span>此开发目录插件声明了 MCP 服务，需审阅后才会在本项目中启动</span>
            </div>
            <ul className="mt-1.5 flex flex-col gap-1 text-muted-foreground">
              {plugin.pendingTrust.servers.map((server) => (
                <li key={server.name} className="break-all">
                  <span className="font-mono text-foreground">{server.name}</span>（{server.type}）<span className="ml-1 font-mono">{server.detail}</span>
                  {server.envKeys.length > 0 && <span className="ml-1">env: {server.envKeys.join(', ')}</span>}
                  {server.headerKeys.length > 0 && <span className="ml-1">headers: {server.headerKeys.join(', ')}</span>}
                </li>
              ))}
            </ul>
            <div className="mt-2 flex gap-2">
              <Button size="sm" disabled={busy} onClick={() => decideTrust(plugin, 'trust')}>信任并启用</Button>
              <SettingsAction disabled={busy} onClick={() => decideTrust(plugin, 'reject')}>拒绝</SettingsAction>
            </div>
          </div>
        )}

        <CollapsibleContent variant="settings">
          <div className="flex min-w-0 flex-col gap-4 pt-4 text-sm">
            {componentSummary !== '' && <div className="text-xs text-muted-foreground">{componentSummary}</div>}
            <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm text-muted-foreground">
              {plugin.version !== undefined && <><span>版本</span><span>{plugin.version}</span></>}
              <span>格式</span><span>{formatLabel(plugin.manifestFormat)}</span>
              <span>身份</span><span className="break-all font-mono text-foreground">{plugin.pluginId}</span>
              {plugin.storageKey !== undefined && (<><span>版本键</span><span className="break-all font-mono text-foreground">{plugin.storageKey}</span></>)}
              <span>目录</span><span className="break-all font-mono text-foreground">{plugin.root}</span>
              <span>数据</span><span className="break-all font-mono text-foreground">{plugin.dataDir}</span>
              {plugin.author !== undefined && (<><span>作者</span><span>{plugin.author}</span></>)}
              {plugin.license !== undefined && (<><span>许可</span><span>{plugin.license}</span></>)}
            </div>
            {plugin.skills.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-foreground">技能（{plugin.skills.length}）</div>
                <ul className="flex flex-col gap-0.5 text-muted-foreground">
                  {plugin.skills.map((skill) => (
                    <li key={skill.qualifiedRef} className="break-all">
                      <span className="font-mono text-foreground">{skill.name}</span>
                      <span className="ml-1 font-mono">限定引用 {skill.qualifiedRef}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {agents.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-foreground">子智能体（{agents.length}）</div>
                <ul className="flex flex-col gap-0.5 text-muted-foreground">
                  {agents.map((agent) => (
                    <li key={agent.qualifiedRef} className="break-all">
                      <span className="font-mono text-foreground">{agent.name}</span>
                      {agent.description !== undefined && <span className="ml-1">{agent.description}</span>}
                      <span className="ml-1 font-mono">限定名 {agent.qualifiedRef}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {plugin.mcpServers.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-foreground">MCP 服务（{plugin.mcpServers.length}）</div>
                <ul className="flex flex-col gap-0.5 text-muted-foreground">
                  {plugin.mcpServers.map((server) => (
                    <li key={server.serverKey} className="break-all">
                      <span className="font-mono text-foreground">{server.serverKey}</span>
                      <span className="ml-1 font-mono">{server.detail}</span>
                      <span className="ml-1">· {server.isolation === 'workspace' ? '按工作区隔离' : '全局共享'}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {plugin.surfaces.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-foreground">交互面板（{plugin.surfaces.length}）</div>
                <ul className="flex flex-col gap-0.5 text-muted-foreground">
                  {plugin.surfaces.map((surface) => (
                    <li key={surface.id} className="break-all">
                      <span className="text-foreground">{surface.title}</span>
                      <span className="ml-1 font-mono">{surface.serverName} · {surface.resourceUri}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {diags.length > 0 && (
              <div>
                <div className="mb-1 font-medium text-foreground">诊断（{diags.length}）</div>
                <ul className="flex flex-col gap-0.5">
                  {diags.map((d, idx) => (
                    <li key={idx} className={`flex items-start gap-1.5 break-words leading-relaxed ${d.level === 'error' ? 'text-destructive' : 'text-warning'}`}>
                      <IconAlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span className="min-w-0">
                        {d.component !== undefined && <span className="mr-1 font-mono">[{d.component}·{d.code}]</span>}
                        {d.message}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {!plugin.enabled && plugin.sourceKind === 'dev' && scope === 'project' && (
              <SettingsAction disabled={busy} onClick={() => resetOverride(plugin)}>
                清除项目覆盖（回落用户级）
              </SettingsAction>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    )
  }

  return (<>{deletion.dialog}<SettingsPage
    title="插件"
    toolbar={
      <>
        <ScopeMenu state={scopeState} />
        <div className="mx-2 h-4 w-px shrink-0 bg-border" />
        <div className="text-sm">
          插件 <span className="text-muted-foreground">{count}</span>
        </div>
      </>
    }
  >
    {plugins === null ? (
      <SettingsLoading />
    ) : (
      <>
        <SettingsGroup variant="plain" label="已安装" count={installed.length} empty={installed.length === 0} actions={
          <>
            <SettingsAction icon disabled={busy} onClick={() => void refresh()} aria-label="刷新"><IconRefresh className="size-4" /></SettingsAction>
            {canInstall && <>
              <SettingsAction disabled={busy} onClick={() => install('directory')}><IconFolderPlus className="size-4" />安装目录</SettingsAction>
              <SettingsAction disabled={busy} onClick={() => install('zip')}><IconFileZip className="size-4" />安装 ZIP</SettingsAction>
            </>}
          </>
        }>
          {installed.length === 0 ? <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
            <p className="text-sm font-medium">尚未安装插件</p>
            <p className="text-xs text-muted-foreground">从本地目录或 ZIP 安装插件。</p>
          </div> : installed.map(renderPlugin)}
        </SettingsGroup>
        {development.length > 0 && <SettingsGroup variant="plain" label="项目开发目录" count={development.length} dense={installed.length > 0}>{development.map(renderPlugin)}</SettingsGroup>}
        {bundled.length > 0 && <SettingsGroup label="内置" count={bundled.length} variant="plain" dense={installed.length > 0 || development.length > 0}>{bundled.map(renderPlugin)}</SettingsGroup>}
      </>
    )}

    {errors.length > 0 && (
      <div role="alert" className="mt-4 flex flex-col gap-1 rounded-lg border border-destructive/30 px-4 py-3 text-sm text-destructive">
        {errors.map((e, i) => (
          <div key={i} className="break-words">{e}</div>
        ))}
      </div>
    )}

    {actionNotice !== null && (
      <div role="status" className="mt-4 rounded-lg border border-border bg-muted/30 px-4 py-3 text-sm text-foreground">
        {actionNotice}
      </div>
    )}

    {actionError !== null && (
      <div role="alert" className="mt-4 rounded-lg border border-destructive/30 px-4 py-3 text-sm text-destructive">
        {actionError}
      </div>
    )}
    {busy && plugins !== null && (
      <div className="sr-only" aria-live="polite">处理中</div>
    )}
  </SettingsPage></>)
}
