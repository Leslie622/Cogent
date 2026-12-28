/** 回合尾部本轮改动列表：汇总净变化文件与行数；新增二进制文件直接预览，其余条目在右侧工作区打开冻结 Diff。 */
import { useContext, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react'
import type { TurnChangeItem, TurnChangesSummary } from '@shared/changes'
import { formatFileSystemError } from '@shared/file-errors'
import type { FileApplicationInfo, FileViewAction } from '@shared/file-view-methods'
import { FileIcon } from '@/components/FileIcon'
import { ChangeKindBadge } from '@/components/agent/change-kind-badge'
import { FileActionMenuItems } from '@/components/files/FileActionMenuItems'
import { useFileApplications } from '@/components/files/open-with/use-file-applications'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Hint } from '@/components/Hint'
import { toast } from 'sonner'
import { showErrorToast } from '@/components/ui/sonner'
import { useChatStore } from '@/stores/chat'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { useWorkspaceStore } from '@/stores/workspace'
import { acquireFile, releaseFile } from '@/lib/files/client'
import { relativePathWithin } from '@/lib/files/relative-path'
import type { FileLinkScope } from '@/lib/files/types'
import { FileLinkContext } from '@/components/files/FileLink'

function splitDisplayPath(path: string): { name: string; dir: string } {
  const match = /^(.*[\\/])?([^\\/]+)$/.exec(path)
  return { name: match?.[2] ?? path, dir: (match?.[1] ?? '').replaceAll('\\', '/') }
}

function TurnChangeRow({ item, doc, relativeAnchor, onOpen, onOpenOriginal }: {
  item: TurnChangeItem
  doc: TurnChangesSummary
  relativeAnchor?: string
  onOpen: () => void
  onOpenOriginal: () => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuLeaseId, setMenuLeaseId] = useState<string | null>(null)
  const buttonSlide = useHoverSlide()
  const scope = useMemo<FileLinkScope>(() => ({ sessionId: doc.sessionId, turnId: doc.turnId, refs: [] }), [doc.sessionId, doc.turnId])
  const openWith = useFileApplications(menuOpen ? menuLeaseId : null, menuOpen, true)
  const relativeTarget = relativeAnchor !== undefined
    ? relativePathWithin(relativeAnchor, item.absolutePath)
    : item.outsideWorkspace === true ? null : item.path

  // 菜单打开期间持一份临时租约供应用列表查询；关闭即释放。动作各自再取短租约，不把整棵列表绑在轮询上。
  useEffect(() => {
    if (!menuOpen) {
      setMenuLeaseId(null)
      return
    }
    let cancelled = false
    let leaseId: string | null = null
    void acquireFile(scope, item.absolutePath, crypto.randomUUID()).then((lease) => {
      if (cancelled) { void releaseFile(lease.leaseId).catch(() => {}); return }
      leaseId = lease.leaseId
      setMenuLeaseId(lease.leaseId)
    }, () => {
      // 已删除或不可达条目可能无法建立租约；动作各自重试并给出错误提示，不把查询失败先行弹给用户。
    })
    return () => {
      cancelled = true
      if (leaseId !== null) void releaseFile(leaseId).catch(() => {})
    }
  }, [menuOpen, item.absolutePath, scope])

  const withLease = async (work: (leaseId: string) => Promise<void>): Promise<void> => {
    const lease = await acquireFile(scope, item.absolutePath, crypto.randomUUID())
    try { await work(lease.leaseId) } finally { await releaseFile(lease.leaseId).catch(() => {}) }
  }
  const runAction = async (action: FileViewAction, appId?: string): Promise<void> => {
    try {
      await withLease(async (leaseId) => {
        await window.cogent.fileViewsRequest('fileViews.action', { leaseId, action, ...(appId === undefined ? {} : { appId }) })
      })
    } catch (error) { showErrorToast(formatFileSystemError(error, 'file'), '文件操作失败') }
  }
  const copy = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(item.absolutePath); toast.success('已复制路径') }
    catch (error) { showErrorToast(formatFileSystemError(error, 'path'), '复制路径失败') }
  }
  const copyRelative = async (): Promise<void> => {
    if (relativeTarget === null) return
    try { await navigator.clipboard.writeText(relativeTarget); toast.success('已复制相对路径') }
    catch (error) { showErrorToast(formatFileSystemError(error, 'path'), '复制相对路径失败') }
  }
  const selectApp = (application: FileApplicationInfo): void => { void runAction('openWith', application.id) }
  const current = splitDisplayPath(item.path)
  const previous = item.oldPath === undefined ? undefined : splitDisplayPath(item.oldPath)
  const displayName = previous === undefined ? current.name : `${previous.name} → ${current.name}`
  const displayDir = previous === undefined
    ? current.dir
    : previous.dir === current.dir ? current.dir : `${previous.dir} → ${current.dir}`

  return (
    <div
      data-change-item={item.changeId}
      className="group flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2 py-0.5 text-sm"
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        onClick={onOpen}
      >
        <FileIcon path={item.path} className="size-4 shrink-0" />
        <Hint tip={<span className="break-all">{item.oldPath !== undefined ? `${item.oldPath} → ${item.absolutePath}` : item.absolutePath}</span>}>
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
            <span className="min-w-0 max-w-full shrink-0 truncate text-sm text-foreground">{displayName}</span>
            {displayDir !== '' && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{displayDir}</span>}
          </span>
        </Hint>
        <ChangeKindBadge kind={item.kind} />
        <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
          {item.added !== null && item.deleted !== null ? (
            <>
              <span className="text-emerald-600 dark:text-emerald-400">+{item.added}</span>
              <span className="text-red-600 dark:text-red-400">-{item.deleted}</span>
            </>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </span>
      </button>
      <ButtonGroup ref={buttonSlide.containerRef} className={buttonSlide.containerClassName + ' shrink-0'} aria-label={`${item.path} 打开操作`}>
        {buttonSlide.pill}
        <Hint tip={item.kind === 'deleted' ? '定位原文件路径' : '打开当前原文件'}>
          <Button variant="outline" size="sm" data-hover-slide aria-label={`打开原文件 ${item.path}`} onClick={() => (item.kind === 'deleted' ? void runAction('reveal') : onOpenOriginal())}>打开</Button>
        </Hint>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <Hint tip="更多打开操作"><DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" data-hover-slide aria-label={`更多打开操作 ${item.path}`} />}><ChevronDown /></DropdownMenuTrigger></Hint>
          <DropdownMenuContent align="end" className="w-64 min-w-0 max-w-(--available-width)">
            <FileActionMenuItems
              apps={openWith.apps}
              appsLoading={openWith.loading}
              canReveal
              canSave
              canCopy
              canCopyRelative={relativeTarget !== null}
              onSelectApp={selectApp}
              onReveal={() => void runAction('reveal')}
              onSave={() => void runAction('save')}
              onCopy={() => void copy()}
              onCopyRelative={() => void copyRelative()}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
    </div>
  )
}

export function TurnChangesBar() {
  const scope = useContext(FileLinkContext)
  const doc = useChatStore((state) =>
    scope?.turnId === undefined ? undefined : state.bySession[scope.sessionId]?.changes[scope.turnId]
  )
  const error = useChatStore((state) =>
    scope?.turnId === undefined ? undefined : state.bySession[scope.sessionId]?.changeErrors[scope.turnId]
  )
  const [open, setOpen] = useState(false)

  if (doc === undefined) {
    return error !== undefined ? <p role="alert" className="text-xs text-destructive">改动追踪失败：{error}</p> : null
  }
  // 仅当统计不完整（partial）、存在告警或有未统计项时保留展示；complete/tools-only 零改动静默隐藏。
  if (doc.items.length === 0 && doc.warnings.length === 0 && doc.incompleteCount === 0 && doc.coverage !== 'partial') {
    return null
  }

  const openDiff = (item: TurnChangeItem) => {
    useWorkspaceStore.getState().openDiff(
      {
        sessionId: doc.sessionId,
        turnId: doc.turnId,
        changeId: item.changeId,
        path: item.path,
        absolutePath: item.absolutePath,
        revision: doc.revision
      },
      doc.sessionId
    )
  }

  const openOriginal = (item: TurnChangeItem) => {
    useWorkspaceStore.getState().openFile(
      { scope: { sessionId: doc.sessionId, turnId: doc.turnId, refs: [] }, target: item.absolutePath },
      doc.sessionId
    )
  }

  return (
    <section aria-label="本轮改动列表" data-turn-changes={doc.turnId} data-changes-coverage={doc.coverage}>
      <Collapsible open={open} onOpenChange={setOpen} className="min-w-0 overflow-hidden rounded-lg bg-muted/70">
        <CollapsibleTrigger className="group/changes-trigger flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors duration-(--hover-transition-duration) outline-none select-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRight className="size-3.5 shrink-0 transition-transform duration-200 group-aria-expanded/changes-trigger:rotate-90" />
          <FileDiff className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-medium">
            {doc.items.length > 0 ? `${doc.items.length} 个文件已更改` : '本轮无净文件更改'}
          </span>
          {doc.items.length > 0 && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">+{doc.totalAdded}</span>
              <span className="text-red-600 dark:text-red-400">-{doc.totalDeleted}</span>
            </span>
          )}
          {(doc.coverage === 'partial' || doc.incompleteCount > 0) && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {doc.coverage === 'partial' ? '部分统计' : `${doc.incompleteCount} 项未统计`}
            </span>
          )}
        </CollapsibleTrigger>

        <CollapsibleContent
          keepMounted
          className="grid min-w-0 grid-rows-[minmax(0,0fr)] transition-[grid-template-rows] duration-200 ease-out data-open:grid-rows-[minmax(0,1fr)] data-starting-style:starting:grid-rows-[minmax(0,0fr)] data-ending-style:grid-rows-[minmax(0,0fr)] motion-reduce:transition-none"
        >
          <div className="min-h-0 min-w-0 overflow-hidden border-t border-border/70">
            <div className="flex flex-col gap-0.5 px-1.5 py-1.5">
              {doc.warnings.map((warning, index) => (
                <p key={index} role="status" className="px-2 py-0.5 text-xs text-muted-foreground">
                  {warning}
                </p>
              ))}
              {doc.items.map((item) => (
                <TurnChangeRow
                  key={item.changeId}
                  item={item}
                  doc={doc}
                  relativeAnchor={scope?.relativeTo}
                  onOpen={() => (item.kind === 'added' && item.binary === true ? openOriginal(item) : openDiff(item))}
                  onOpenOriginal={() => openOriginal(item)}
                />
              ))}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}
