import { useScopedListCache } from '@/hooks/use-scoped-list-cache'
import { useDeleteConfirmation } from '@/components/DeleteConfirmation'
import { onEngineEvent } from '@/lib/engine-events'
/**
 * 设置 · 技能分区（docs/模块/技能座.md & docs/计划/技能座升级实现.md）：
 * 数据真源 = 引擎的多源技能目录（bundled 内置 + 用户/项目 .cogent/.agents/.claude
 * + 向上祖先至 .git）与两级启停状态文件（skills.* 经 engine:request 通用代理，
 * 导入/导出/打开目录经主进程受信任特权 IPC 直达 Host，不让 renderer 传任意本机路径）。
 *
 * 关键特性：
 * - 回合边界热刷新：编辑、启停、导入均在下一回合生效；
 * - 无损编辑：保存时保留既有 SKILL.md 的 license/compatibility/metadata/allowed-tools 等字段；
 * - 完整管理面：新建、编辑/只读查看、目录与 .zip 导入（含冲突覆盖确认）、导出 .zip、
 *   一键打开技能目录、附带文件（scripts/references/assets）清单展示与高级调用设置。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconDownload,
  IconEye,
  IconFileZip,
  IconFolderOpen,
  IconFolderPlus,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash
} from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { SettingsAction, SettingsActions } from '@/components/ui/settings-action'
import { showErrorToast } from '@/components/ui/sonner'
import { Switch } from '@/components/ui/switch'
import { Hint } from '@/components/Hint'
import { CapabilityIcon } from '@/components/CapabilityIcon'
import { capabilityIcon, groupCapabilities, pluginPresentation } from '@/lib/capability-presentation'
import { SettingsGroup, SettingsLoading, SettingsPage } from '../SettingsParts'
import { ScopeMenu } from '../ScopeMenu'
import { BADGE } from '../models/models-recipes'
import { unwrapIpcError } from '@/lib/ipc'
import { useProjectScope, type ProjectScope } from '@/hooks/use-project-scope'
import { SkillDialog, type SkillDraft, type SkillSaveInput } from './SkillDialog'
import type { SkillOrigin, SkillScope, SkillSummary } from '@/env.d'

function originBadgeLabel(origin: SkillOrigin | undefined, eco: boolean | undefined): string | null {
  if (origin === 'bundled') return '内置'
  if (origin === 'plugin') return '插件'
  if (origin === 'claude') return '生态 · .claude'
  if (origin === 'agents') return '生态 · .agents'
  if (origin === 'custom') return '自定义目录'
  if (eco) return '生态目录'
  return null
}

/** 列表缓存（模块级，按作用域键）：避免切分区重挂载塌成加载卡 */
const skillsCache = new Map<string, SkillSummary[]>()

export function SkillSection() {
  const scopeState = useProjectScope()
  const scopeKey = JSON.stringify([scopeState.selectValue, scopeState.projectCwd])
  return <SkillScopeView key={scopeKey} scopeKey={scopeKey} scopeState={scopeState} />
}

function SkillScopeView({ scopeState, scopeKey }: { scopeState: ProjectScope; scopeKey: string }) {
  const deletion = useDeleteConfirmation()

  const { value: skills, setValue: setSkills, beginRead, isCurrentRead, cancelRead } = useScopedListCache(skillsCache, scopeKey)
  const [stateErrors, setStateErrors] = useState<string[]>([])
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [editing, setEditing] = useState<SkillDraft | null>(null)
  const [query, setQuery] = useState('')
  const active = useRef(false)
  const latestEdit = useRef<symbol | null>(null)

  const { scope, projectCwd } = scopeState

  const refresh = useCallback(async () => {
    if (!active.current) return
    const read = beginRead()
    try {
      const r = await window.cogent.engineRequest('skills.list', scope === 'project' ? { cwd: projectCwd } : {})
      if (!isCurrentRead(read)) return
      skillsCache.set(scopeKey, r.skills)
      setSkills(r.skills)
      setStateErrors(r.stateErrors ?? [])
    } catch (error) {
      if (isCurrentRead(read)) setActionError(unwrapIpcError(error))
    }
  }, [scope, projectCwd, scopeKey])

  useLayoutEffect(() => {
    active.current = true
    void refresh()
    return () => {
      active.current = false
      cancelRead()
      latestEdit.current = null
    }
  }, [refresh])

  useEffect(() => onEngineEvent((event) => {
    if (event.method === 'plugins.changed') void refresh()
  }), [refresh])

  const runAction = async (
    call: () => Promise<string | void>,
    savingDialog = false
  ): Promise<void> => {
    setBusy(true)
    if (savingDialog) setSaveError(null)
    setActionNotice(null)
    try {
      const notice = await call()
      if (scope === 'user') skillsCache.clear()
      else skillsCache.delete(scopeKey)
      if (active.current) {
        if (savingDialog) setDialogOpen(false)
        setActionError(null)
        if (typeof notice === 'string' && notice.length > 0) setActionNotice(notice)
        await refresh()
      }
    } catch (error) {
      const message = unwrapIpcError(error)
      if (!active.current) showErrorToast(`${scopeState.project?.name ?? '本机 · 用户'}的技能设置：${message}`)
      else if (savingDialog) setSaveError(message)
      else setActionError(message)
    } finally {
      if (active.current) setBusy(false)
    }
  }

  const openCreate = (): void => {
    latestEdit.current = null
    setEditing(null)
    setSaveError(null)
    setDialogOpen(true)
  }

  const openEditOrView = (s: SkillSummary): void => {
    const edit = Symbol(s.name)
    latestEdit.current = edit
    void (async () => {
      try {
        const r = await window.cogent.engineRequest('skills.read', {
          scope: s.scope,
          name: s.name,
          ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
        })
        if (latestEdit.current !== edit) return
        const isReadonly =
          s.readonly === true ||
          s.eco === true ||
          s.scope === 'bundled' ||
          (!userScope && s.scope !== 'project') ||
          s.editable === false
        setEditing({
          name: s.name,
          scope: s.scope,
          description: r.description,
          body: r.body,
          whenToUse: r.whenToUse ?? '',
          manualOnly: r.manualOnly === true,
          userInvocable: r.userInvocable !== false,
          argumentHint: r.argumentHint ?? '',
          license: r.license,
          compatibility: r.compatibility,
          allowedTools: r.allowedTools,
          unsupportedRuntime: r.unsupportedRuntime,
          resourceFiles: r.resourceFiles ?? [],
          readonly: isReadonly
        })
        setSaveError(null)
        setDialogOpen(true)
      } catch (error) {
        if (latestEdit.current === edit) setActionError(unwrapIpcError(error))
      }
    })()
  }

  const saveFromDialog = (draft: SkillSaveInput): void => {
    const prev = editing
    const includeWhenToUse =
      prev !== null ? draft.whenToUse !== prev.whenToUse : draft.whenToUse.length > 0
    const includeManualOnly =
      prev !== null ? draft.manualOnly !== prev.manualOnly : draft.manualOnly
    const includeUserInvocable =
      prev !== null ? draft.userInvocable !== prev.userInvocable : !draft.userInvocable
    const includeArgumentHint =
      prev !== null ? draft.argumentHint !== prev.argumentHint : draft.argumentHint.length > 0
    void runAction(async () => {
      await window.cogent.engineRequest('skills.save', {
        scope,
        name: draft.name,
        description: draft.description,
        body: draft.body,
        ...(includeWhenToUse && { whenToUse: draft.whenToUse }),
        ...(includeManualOnly && { manualOnly: draft.manualOnly }),
        ...(includeUserInvocable && { userInvocable: draft.userInvocable }),
        ...(includeArgumentHint && { argumentHint: draft.argumentHint }),
        ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
      })
    }, true)
  }

  const toggle = (s: SkillSummary, enabled: boolean): void => {
    void runAction(async () => {
      await window.cogent.engineRequest('skills.setEnabled', {
        scope,
        name: s.name,
        value: enabled ? 'enabled' : 'disabled',
        ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
      })
    })
  }

  const resetOverride = (s: SkillSummary): void => {
    if (projectCwd === undefined) return
    void runAction(async () => {
      await window.cogent.engineRequest('skills.setEnabled', {
        scope: 'project',
        cwd: projectCwd,
        name: s.name,
        value: 'inherit'
      })
    })
  }

  const remove = (s: SkillSummary): void => {
    deletion.ask({
      title: `删除「${s.name}」？`, description: "删除后需重新导入或配置才能恢复。", run: () => {
void runAction(async () => {
          await window.cogent.engineRequest('skills.delete', {
            scope: s.scope,
            name: s.name,
            ...(s.scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
          })
        })
      }
    })
  }

  const importSkills = (kind: 'directory' | 'zip', overwrite = false): void => {
    void runAction(async () => {
      const result = await window.cogent.importSkills({
        scope,
        kind,
        overwrite,
        ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
      })
      if (result.canceled) return
      const parts = [`已导入 ${result.imported.length} 枚技能：${result.imported.join('、')}`]
      if (result.skipped.length > 0) parts.push(`已跳过同名：${result.skipped.join('、')}`)
      return parts.join('；')
    })
  }

  const exportSkill = (s: SkillSummary): void => {
    void (async () => {
      setActionError(null)
      setActionNotice(null)
      try {
        const res = await window.cogent.exportSkill({
          scope: s.scope,
          name: s.name,
          ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
        })
        if (!res.canceled && active.current) setActionNotice(`已导出技能「${s.name}」为 .zip`)
      } catch (error) {
        if (active.current) setActionError(unwrapIpcError(error))
      }
    })()
  }

  const revealDir = (name: string, targetScope: SkillScope): void => {
    void (async () => {
      setActionError(null)
      try {
        await window.cogent.revealSkillDir({
          scope: targetScope,
          name,
          ...(scope === 'project' && projectCwd !== undefined && { cwd: projectCwd })
        })
      } catch (error) {
        if (active.current) setActionError(unwrapIpcError(error))
      }
    })()
  }

  const userScope = scope === 'user'
  const count = skills?.filter((s) => s.invalid !== true).length ?? 0
  const q = query.trim().toLowerCase()
  const visible =
    q === ''
      ? (skills ?? [])
      : (skills ?? []).filter((s) => {
        const diagText = s.diagnostics?.map((d) => d.message).join(' ') ?? ''
        return `${s.name} ${pluginPresentation(s.pluginId ?? '', '').name} ${s.description} ${s.whenToUse ?? ''} ${diagText}`.toLowerCase().includes(q)
      })

  const grouped = groupCapabilities(visible, (skill) => ({ pluginId: skill.pluginId, bundled: skill.scope === 'bundled' }))
  const installed = groupCapabilities(skills ?? [], (skill) => ({ pluginId: skill.pluginId, bundled: skill.scope === 'bundled' })).installed
  const installedCount = installed.filter((skill) => skill.invalid !== true).length

  const cogentApi = window.cogent as Partial<typeof window.cogent> | undefined
  const canImportExport = typeof cogentApi?.importSkills === 'function'

  const renderSkill = (s: SkillSummary) => {
    const originTag = originBadgeLabel(s.origin, s.eco)
    const isInvalid = s.invalid === true
    const diags = s.diagnostics ?? []
    const hasError = isInvalid || diags.some((d) => d.severity === 'error')
    const hasWarning = !hasError && diags.some((d) => d.severity === 'warning')
    const isWritableDir =
      s.readonly !== true &&
      s.eco !== true &&
      s.scope !== 'bundled' &&
      (userScope || s.scope === 'project')
    const isEditable = isWritableDir && s.editable !== false
    const isViewable = !isEditable && !(isInvalid && s.editable === false)

    return (
      <div key={`${s.scope}:${s.path}`} className="flex flex-wrap items-center gap-3 py-4">
        <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
          {hasError ? <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-destructive/5"><IconAlertTriangle className="size-5 text-destructive" /></div> : <CapabilityIcon kind={capabilityIcon(s.pluginId, 'skill', s.scope === 'bundled' ? s.name : undefined)} />}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-medium">{s.name}</span>
              {isInvalid ? (
                <span className="rounded-md bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">不可用</span>
              ) : (
                !s.enabled && <span className={BADGE}>已禁用</span>
              )}
              {hasWarning && (
                <span className="rounded-md bg-warning/10 px-1.5 py-0.5 text-xs text-warning">规范提示</span>
              )}
              {s.manualOnly && <span className={BADGE}>仅手动</span>}
              {s.userInvocable === false && <span className={BADGE}>仅模型</span>}
              {s.pluginId === undefined && s.scope !== 'bundled' && originTag !== null && <span className={BADGE}>{originTag}</span>}
              {!userScope && s.scope === 'project' && <span className={BADGE}>项目定义</span>}
              {s.override !== undefined && <span className={BADGE}>项目覆盖</span>}
              {s.resourceCount !== undefined && s.resourceCount > 0 && (
                <span className={BADGE}>{s.resourceCount} 个附带文件</span>
              )}
              {s.unsupportedRuntime === 'context-fork' && <span className={BADGE}>主会话兼容</span>}
            </div>
            {s.description.length > 0 && (
              <Hint tip={s.whenToUse !== undefined ? `${s.description}\n触发场景：${s.whenToUse}` : s.description} side="top">
                <div className="mt-0.5 min-w-0 truncate text-xs text-muted-foreground">
                  {s.description}
                </div>
              </Hint>
            )}
            {diags.length > 0 && (
              <div className="mt-1 flex flex-col gap-0.5">
                {diags.map((d, idx) => (
                  <div
                    key={idx}
                    className={`flex items-start gap-1.5 text-xs leading-relaxed ${d.severity === 'error' ? 'text-destructive' : 'text-warning'
                      }`}
                  >
                    <IconAlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{d.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-4">
          {isInvalid ? (
            <Hint tip="技能存在错误，修复后才可启用" side="top">
              <span className="inline-flex">
                <Switch checked={false} disabled aria-label={`${s.name} 启用`} />
              </span>
            </Hint>
          ) : (
            <Switch
              checked={s.enabled}
              disabled={busy}
              onCheckedChange={(checked: boolean) => toggle(s, checked)}
              aria-label={`${s.name} 启用`}
            />
          )}
          <SettingsActions>
            {canImportExport && (
              <>
                <Hint tip="打开技能目录" side="top">
                  <SettingsAction icon
                    disabled={busy}
                    onClick={() => revealDir(s.name, s.scope)}
                    aria-label={`打开 ${s.name} 目录`}
                  >
                    <IconFolderOpen className="size-4" />
                  </SettingsAction>
                </Hint>
                {!isInvalid && (
                  <Hint tip="导出为 .zip" side="top">
                    <SettingsAction icon
                      disabled={busy}
                      onClick={() => exportSkill(s)}
                      aria-label={`导出 ${s.name}`}
                    >
                      <IconDownload className="size-4" />
                    </SettingsAction>
                  </Hint>
                )}
              </>
            )}
            {isEditable ? (
              <SettingsAction icon
                disabled={busy}
                onClick={() => openEditOrView(s)}
                aria-label={`编辑 ${s.name}`}
              >
                <IconPencil className="size-4" />
              </SettingsAction>
            ) : (
              isViewable && (
                <Hint tip="查看技能正文与附带文件" side="top">
                  <SettingsAction icon
                    disabled={busy}
                    onClick={() => openEditOrView(s)}
                    aria-label={`查看 ${s.name}`}
                  >
                    <IconEye className="size-4" />
                  </SettingsAction>
                </Hint>
              )
            )}
            {isWritableDir && (
              <SettingsAction icon
                disabled={busy}
                onClick={() => remove(s)}
                aria-label={`删除 ${s.name}`}
              >
                <IconTrash className="size-4" />
              </SettingsAction>
            )}
            {!userScope && s.override !== undefined && (
              <SettingsAction icon
                disabled={busy}
                onClick={() => resetOverride(s)}
                aria-label={`重置 ${s.name} 的项目覆盖`}
              >
                <IconArrowBackUp className="size-4" />
              </SettingsAction>
            )}
          </SettingsActions>
        </div>
      </div>
    )
  }

  return (<>{deletion.dialog}<SettingsPage
    title="技能"
    toolbar={
      <div className="flex w-full flex-wrap items-center gap-2">
        <ScopeMenu state={scopeState} />
        <div className="mx-2 h-4 w-px shrink-0 bg-border" />
        <div className="text-sm">
          技能 <span className="text-muted-foreground">{count}</span>
        </div>
        <div className="ml-auto flex h-8 w-64 max-w-full shrink-0 items-center gap-2 rounded-lg bg-accent-foreground/5 px-3">
          <IconSearch className="size-4 shrink-0 text-muted-foreground" />
          <input aria-label="搜索技能"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索技能"
            className="h-full w-full min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-placeholder"
          />
        </div>
      </div>
    }
  >
    {skills === null ? (
      <SettingsLoading />
    ) : (
      <>
        <SettingsGroup variant="plain" label="已安装" count={installedCount} empty={grouped.installed.length === 0} actions={
          <>
            <SettingsAction icon disabled={busy} onClick={() => void refresh()} aria-label="刷新"><IconRefresh className="size-4" /></SettingsAction>
            {canImportExport && <>
              <SettingsAction disabled={busy} onClick={() => importSkills('directory')}><IconFolderPlus className="size-4" />导入目录</SettingsAction>
              <SettingsAction disabled={busy} onClick={() => importSkills('zip')}><IconFileZip className="size-4" />导入 ZIP</SettingsAction>
            </>}
            <Button disabled={busy} onClick={openCreate}><IconPlus className="size-4" />新建</Button>
          </>
        }>
          {grouped.installed.length === 0 ? <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
            <p className="text-sm font-medium">{q !== '' ? `没有匹配「${query.trim()}」的已安装技能` : '尚未安装技能'}</p>
            {q === '' && <p className="text-xs text-muted-foreground">新建技能，或导入已有技能。</p>}
          </div> : grouped.installed.map(renderSkill)}
        </SettingsGroup>
        {grouped.groups.map((group, i) => <SettingsGroup key={group.id} label={group.label} count={group.items.filter((skill) => skill.invalid !== true).length} variant="plain" dense={i > 0}>{group.items.map(renderSkill)}</SettingsGroup>)}
      </>
    )}

    {stateErrors.length > 0 && (
      <div role="alert" className="mt-4 flex flex-col gap-1 rounded-lg border border-destructive/30 px-4 py-3 text-sm text-destructive">
        {stateErrors.map((e, i) => (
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
      <div role="alert" className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 px-4 py-3 text-sm text-destructive">
        <span className="min-w-0 flex-1">{actionError}</span>
        {canImportExport && actionError.includes('覆盖导入') && (
          <div className="flex shrink-0 items-center gap-2">
            <SettingsAction disabled={busy} onClick={() => importSkills('directory', true)}>
              覆盖导入目录
            </SettingsAction>
            <SettingsAction disabled={busy} onClick={() => importSkills('zip', true)}>
              覆盖导入 ZIP
            </SettingsAction>
          </div>
        )}
      </div>
    )}

    <SkillDialog
      open={dialogOpen}
      initial={editing}
      saving={busy}
      saveError={saveError}
      onClose={() => setDialogOpen(false)}
      onSave={saveFromDialog}
      onReveal={canImportExport ? revealDir : undefined}
    />
  </SettingsPage></>)
}
