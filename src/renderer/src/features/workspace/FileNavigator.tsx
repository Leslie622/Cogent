import { onEngineEvent } from '@/lib/engine-events'
/** 文件工作面的导航；数据所有者跨标签保留，视图只承担树与搜索结果的虚拟化。 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type HTMLAttributes, type RefAttributes } from 'react'
import { useTree } from '@headless-tree/react'
import {
  buildProxiedInstance, hotkeysCoreFeature, propMemoizationFeature, syncDataLoaderFeature,
  type ItemInstance, type TreeInstance
} from '@headless-tree/core'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight, Copy, Ellipsis, Folder, FolderOpen, FolderX, LoaderCircle, RefreshCw, Search, Square, X } from 'lucide-react'
import type { FileViewContext, FileViewEntry, FileViewRoot } from '@shared/file-views'
import { formatFileSystemError } from '@shared/file-errors'
import { toast } from 'sonner'
import { showErrorToast } from '@/components/ui/sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { Hint } from '@/components/Hint'
import { FileIcon } from '@/components/FileIcon'
import { cn } from 'cn'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { useProjectStore } from '@/stores/project'
import { acquireFile, releaseFile } from '../../lib/files/client'
import {
  activateFileNavigatorOwner, getFileNavigatorOwner, NAVIGATOR_ROOT, sameNavigatorPath,
  type FileNavigatorOwner, type NavigatorItem, type NavigatorSnapshot
} from '../../lib/files/navigator-owner'

export interface FileNavigatorProps {
  scopeId: string
  projectId?: string
  sessionId?: string
  grantIds?: string[]
  active?: boolean
  title?: string
  selectedPath?: string
  onOpen: (contextId: string, path: string) => void
  onContextChange?: (context: Pick<FileViewContext, 'contextId' | 'grantIds'>) => void
}

function itemLabel(item: NavigatorItem): string {
  return item.type === 'root' ? item.root.name : item.type === 'entry' ? item.entry.name : item.label
}

function itemFolder(item: NavigatorItem): boolean {
  return item.type === 'root' ? item.root.kind === 'directory'
    : item.type === 'entry' && item.entry.kind === 'directory' && item.entry.blockedReason === undefined
}

function itemPath(item: NavigatorItem): string | undefined {
  return item.type === 'root' ? item.root.path : item.type === 'entry' ? item.entry.path : undefined
}

const TREE_FEATURES = [syncDataLoaderFeature, hotkeysCoreFeature, propMemoizationFeature]
const TREE_HOTKEYS = {
  customOpenFile: {
    hotkey: 'Enter',
    handler: (_event: KeyboardEvent, instance: TreeInstance<NavigatorItem>) => instance.getFocusedItem().primaryAction()
  }
}
const getTreeItemName = (item: ItemInstance<NavigatorItem>): string => itemLabel(item.getItemData())
const isTreeItemFolder = (item: ItemInstance<NavigatorItem>): boolean => itemFolder(item.getItemData())

type TreeRowDomProps = HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>
interface FileTreeRowProps {
  itemProps: TreeRowDomProps
  label: string
  path: string | undefined
  folder: boolean
  expanded: boolean
  focused: boolean
  activeItem: boolean
  control: boolean
  symlink: boolean
  loading: boolean
  level: number
  start: number
}

function sameTreeRowProps(a: FileTreeRowProps, b: FileTreeRowProps): boolean {
  if (
    a.label !== b.label || a.path !== b.path || a.folder !== b.folder ||
    a.expanded !== b.expanded || a.focused !== b.focused || a.activeItem !== b.activeItem ||
    a.control !== b.control || a.symlink !== b.symlink || a.loading !== b.loading ||
    a.level !== b.level || a.start !== b.start
  ) return false
  // @headless-tree 的 propMemoizationFeature 复用 ref/onClick 函数但每次返回新外壳对象；逐键浅比较即可跳过未变化行的协调。
  const ap = a.itemProps as Record<string, unknown>
  const bp = b.itemProps as Record<string, unknown>
  const keysA = Object.keys(ap)
  if (keysA.length !== Object.keys(bp).length) return false
  for (const key of keysA) if (ap[key] !== bp[key]) return false
  return true
}

const FileTreeRow = memo(function FileTreeRow({
  itemProps, label, path, folder, expanded, focused, activeItem, control, symlink, loading, level, start
}: FileTreeRowProps) {
  return (
    <Hint tip={<span className="break-all">{path ?? label}</span>} side="right"><div
      {...itemProps}
      ref={itemProps.ref}
      data-focused={focused}
      data-hover-slide
      aria-current={activeItem ? 'page' : undefined}
      className={cn(
        'absolute inset-x-0 flex h-8 min-w-0 cursor-default items-center gap-1.5 rounded-md pr-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[focused=true]:bg-accent aria-[current=page]:bg-accent aria-[current=page]:font-medium aria-[current=page]:text-accent-foreground',
        control && 'text-muted-foreground'
      )}
      style={{ transform: `translateY(${start}px)`, paddingLeft: `${8 + level * 8}px` }}
    >
      {folder ? expanded ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" /> : <span className="size-3.5 shrink-0" />}
      {control ? null : folder ? <Folder className="size-4 shrink-0" /> : <FileIcon path={path!} />}
      <span className="min-w-0 truncate">{label}</span>
      {symlink && <span aria-label="符号链接" className="shrink-0 text-xs text-muted-foreground">↗</span>}
      {/* 子目录读取中：spinner 靠父行最右侧，不在下方合成「正在加载」行；祖先与后代同时读取时只提示最深一层 */}
      {loading && <Spinner aria-label="正在加载" className="ml-auto shrink-0 text-muted-foreground" />}
    </div></Hint>
  )
}, sameTreeRowProps)

function FileTree({ owner, snapshot, onOpen, selectedPath }: {
  owner: FileNavigatorOwner
  snapshot: NavigatorSnapshot
  onOpen: FileNavigatorProps['onOpen']
  selectedPath?: string
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const scrollToIndex = useRef<(index: number) => void>(() => undefined)
  // 树行之间的悬停滑动：虚拟化的行是容器内绝对定位 + translateY，胶囊按视口盒子落位；
  // 焦点行 / 当前文件行自带底色，不停上去
  const treeSlide = useHoverSlide()
  const activateRef = useRef<(item: NavigatorItem) => void>(() => undefined)
  activateRef.current = (item: NavigatorItem): void => {
    if (item.type === 'control') {
      if (item.action !== 'none') void owner.loadDirectory(item.directoryId, item.action === 'retry')
      return
    }
    if (item.type === 'entry' && item.entry.blockedReason !== undefined) {
      toast.warning(item.entry.blockedReason)
      return
    }
    if (!itemFolder(item)) onOpen(snapshot.context!.contextId, itemPath(item)!)
  }
  const onPrimaryAction = useCallback((item: ItemInstance<NavigatorItem>) => activateRef.current(item.getItemData()), [])
  const scrollToItem = useCallback((item: ItemInstance<NavigatorItem>) => scrollToIndex.current(item.getItemMeta().index), [])
  const dataLoader = useMemo(() => ({ getItem: owner.getItem, getChildren: owner.getChildren }), [owner])
  const tree = useTree<NavigatorItem>({
    rootItemId: NAVIGATOR_ROOT,
    state: { expandedItems: snapshot.expandedItems, focusedItem: snapshot.focusedItem },
    setExpandedItems: owner.setExpandedItems,
    setFocusedItem: owner.setFocusedItem,
    getItemName: getTreeItemName,
    isItemFolder: isTreeItemFolder,
    onPrimaryAction,
    scrollToItem,
    dataLoader,
    instanceBuilder: buildProxiedInstance,
    features: TREE_FEATURES,
    hotkeys: TREE_HOTKEYS
  })
  const items = useMemo(() => {
    // 先使库的扁平视图失效，再读取同一批目录快照；提交后才重建会短暂引用已删除的控制行。
    tree.scheduleRebuildTree()
    return tree.getItems()
  }, [tree, snapshot.nodes, snapshot.directories, snapshot.roots, snapshot.expandedItems])
  // 同一条已渲染链上祖先与后代同时读取时，spinner 只落在最深一层：后代可见即表示当前等待的是它的子树，祖先不重复提示。
  const loadingAncestors = useMemo(() => {
    const hidden = new Set<string>()
    let loading = 0
    for (const directory of snapshot.directories.values()) if (directory.status === 'loading' && ++loading > 1) break
    if (loading < 2) return hidden
    const chain: { id: string; level: number }[] = []
    for (const item of items) {
      const data = item.getItemData()
      if (!itemFolder(data) || snapshot.directories.get(data.id)?.status !== 'loading') continue
      const level = item.getItemMeta().level
      while (chain.length > 0 && chain[chain.length - 1].level >= level) chain.pop()
      if (chain.length > 0) hidden.add(chain[chain.length - 1].id)
      chain.push({ id: data.id, level })
    }
    return hidden
  }, [items, snapshot.directories])
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => 32,
    getItemKey: (index) => items[index].getId(),
    overscan: 8,
    initialRect: { width: 280, height: 400 }
  })
  scrollToIndex.current = (index) => virtualizer.scrollToIndex(index, { align: 'auto' })
  const scrolledKey = useRef<string | undefined>(undefined)
  const selectedIndex = useMemo(
    () => (selectedPath === undefined ? -1 : items.findIndex((item) => sameNavigatorPath(itemPath(item.getItemData()), selectedPath))),
    [items, selectedPath]
  )
  useEffect(() => {
    if (selectedPath === undefined) {
      scrolledKey.current = undefined
      return
    }
    if (selectedIndex >= 0 && scrolledKey.current !== selectedPath) {
      scrolledKey.current = selectedPath
      virtualizer.scrollToIndex(selectedIndex, { align: 'auto' })
    }
  }, [selectedIndex, selectedPath, virtualizer])
  return (
    <div ref={viewport} className="scrollbar-native min-h-0 flex-1 overflow-auto px-2 pb-2" data-testid="file-navigator-tree-scroll">
      <div
        {...tree.getContainerProps('项目文件') as HTMLAttributes<HTMLDivElement>}
        ref={treeSlide.containerRef}
        className={cn(treeSlide.containerClassName, 'relative min-w-full')}
        style={{ height: virtualizer.getTotalSize() }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.currentTarget.closest<HTMLElement>('[data-file-navigator]')?.querySelector<HTMLInputElement>('input')?.focus()
        }}
      >
        {treeSlide.pill}
        {virtualizer.getVirtualItems().map((row) => {
          // 虚拟器可在收拢目录的提交帧暂留旧范围，不能把过期下标当成仍存在的文件。
          const item = items.at(row.index)
          if (item === undefined) return null
          const data = item.getItemData()
          // getProps 的 ref 必须在卸载前捕获；被回收的虚拟项不能在 ref(null) 时再次读取元数据。
          const props = item.getProps() as TreeRowDomProps
          const folder = itemFolder(data)
          const path = itemPath(data)
          return (
            <FileTreeRow
              key={item.getId()}
              itemProps={props}
              label={itemLabel(data)}
              path={path}
              folder={folder}
              expanded={folder && item.isExpanded()}
              focused={item.isFocused()}
              activeItem={sameNavigatorPath(path, selectedPath)}
              control={data.type === 'control'}
              symlink={data.type === 'entry' && data.entry.symlink}
              loading={folder && snapshot.directories.get(data.id)?.status === 'loading' && !loadingAncestors.has(data.id)}
              level={item.getItemMeta().level}
              start={row.start}
            />
          )
        })}
      </div>
    </div>
  )
}

function SearchResults({ owner, snapshot, onOpen }: {
  owner: FileNavigatorOwner
  snapshot: NavigatorSnapshot
  onOpen: FileNavigatorProps['onOpen']
}) {
  const viewport = useRef<HTMLDivElement>(null)
  // 搜索结果行之间的悬停滑动
  const searchSlide = useHoverSlide()
  const search = snapshot.search
  const virtualizer = useVirtualizer({
    count: search.entries.length, getScrollElement: () => viewport.current,
    estimateSize: () => 52, overscan: 6, initialRect: { width: 280, height: 400 }
  })
  const openEntry = (entry: FileViewEntry): void => {
    if (entry.blockedReason !== undefined) toast.warning(entry.blockedReason)
    else if (entry.kind === 'file') onOpen(snapshot.context!.contextId, entry.path)
  }
  return (
    <>
      <div role="status" className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground">
        <span>{search.status === 'loading' ? '正在搜索…' : `已扫描 ${search.scanned.toLocaleString()} 项 · 第 ${search.pageIndex + 1} 页`}</span>
        {search.status === 'loading' && <Button size="icon-xs" variant="ghost" aria-label="取消搜索" onClick={owner.cancelSearch}><Square /></Button>}
      </div>
      {search.error !== null && <div role="alert" className="px-2 py-2 text-sm">{search.error}<Button size="xs" variant="ghost" onClick={() => void owner.retrySearch()}>重试搜索</Button></div>}
      {search.warnings.map((warning) => <p key={warning} className="px-2 py-1 text-xs text-muted-foreground">{warning}</p>)}
      <div ref={viewport} className="scrollbar-native min-h-0 flex-1 overflow-auto" role="list" aria-label="文件搜索结果">
        <div ref={searchSlide.containerRef} className={cn(searchSlide.containerClassName, 'relative')} style={{ height: virtualizer.getTotalSize() }}>
          {searchSlide.pill}
          {virtualizer.getVirtualItems().map((row) => {
            const entry = search.entries.at(row.index)
            if (entry === undefined) return null
            return <div key={entry.id} role="listitem" className="absolute inset-x-0 px-2" style={{ transform: `translateY(${row.start}px)` }}>
              <Hint tip={<span className="break-all">{entry.path}</span>} side="right"><Button variant="ghost" data-hover-slide className="w-full justify-start" onClick={() => openEntry(entry)}>
                {entry.kind === 'directory' ? <Folder /> : <FileIcon path={entry.path} />}
                <span className="flex min-w-0 flex-1 flex-col items-start"><span className="max-w-full truncate">{entry.name}</span><span className="max-w-full truncate text-xs text-muted-foreground">{entry.relativePath}</span></span>
              </Button></Hint>
            </div>
          })}
        </div>
        {search.status === 'ready' && search.entries.length === 0 && <p className="p-4 text-center text-sm text-muted-foreground">{search.complete ? '没有匹配文件' : '当前已扫描范围内尚无匹配文件'}</p>}
      </div>
      {(search.pageIndex > 0 || search.nextCursor !== undefined) && <div className="flex items-center justify-between gap-2 px-2 py-1">
        <Button variant="ghost" size="sm" disabled={search.pageIndex === 0 || search.status === 'loading'} onClick={() => void owner.previousSearchPage()}>上一页</Button>
        <Button variant="ghost" size="sm" disabled={search.nextCursor === undefined || search.status === 'loading'} onClick={() => void owner.search(true)}>{search.paused ? '继续搜索' : '下一页'}</Button>
      </div>}
      {search.truncated && <p role="status" className="px-2 py-2 text-xs text-muted-foreground">结果超出预算，请缩小搜索范围。</p>}
      {search.paused && search.nextCursor === undefined && !search.truncated && <Button variant="ghost" size="sm" onClick={() => void owner.search()}>重新搜索</Button>}
    </>
  )
}

/** 树头根目录菜单：打开走显式 lease + fileViews.action（目录由 main 走 shell.openPath），
    复制路径只在 renderer 写剪贴板。图标用中性前景色，不消费皮肤主色。 */
function RootMenu({ contextId, root, retainedRoot }: {
  contextId: string
  root: Extract<NavigatorItem, { type: 'root' }>
  retainedRoot?: FileViewRoot
}) {
  const [opening, setOpening] = useState(false)
  const reveal = async (path = root.root.path): Promise<void> => {
    setOpening(true)
    try {
      const lease = await acquireFile({ contextId, refs: [] }, path, crypto.randomUUID())
      try { await window.cogent.fileViewsRequest('fileViews.action', { leaseId: lease.leaseId, action: 'reveal' }) }
      finally { await releaseFile(lease.leaseId) }
    } catch (error) {
      showErrorToast(formatFileSystemError(error, 'directory'), '打开目录失败')
    } finally {
      setOpening(false)
    }
  }
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(root.root.path)
      toast.success('已复制路径')
    } catch (error) {
      showErrorToast(formatFileSystemError(error, 'path'), '复制路径失败')
    }
  }
  return (
    <DropdownMenu>
      <Hint tip="更多文件操作">
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label="更多文件操作" disabled={opening}><Ellipsis /></Button>} />
      </Hint>
      <DropdownMenuContent align="end" className="w-48 max-w-[calc(100vw-1rem)] whitespace-nowrap">
        <DropdownMenuItem disabled={opening} onClick={() => void reveal()}><FolderOpen />在资源管理器中打开</DropdownMenuItem>
        {retainedRoot !== undefined && <DropdownMenuItem disabled={opening} onClick={() => void reveal(retainedRoot.path)}><FolderOpen />打开原草稿目录</DropdownMenuItem>}
        <DropdownMenuItem onClick={() => void copy()}><Copy />复制路径</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const FileNavigator = memo(function FileNavigator({ scopeId, projectId, sessionId, grantIds, active = true, title, selectedPath, onOpen, onContextChange }: FileNavigatorProps) {
  const rootsKey = useProjectStore(state => JSON.stringify(state.projects.find(project => project.id === projectId)?.cwds))
  const owner = useMemo(() => getFileNavigatorOwner({ scopeId, projectId, sessionId, grantIds }), [scopeId, projectId, sessionId, grantIds, rootsKey])
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot)
  const contextCallback = useRef(onContextChange)
  contextCallback.current = onContextChange
  const openCallback = useRef(onOpen)
  openCallback.current = onOpen
  useEffect(() => { void activateFileNavigatorOwner(owner).then(() => owner.initialize()).catch(error => console.error('文件导航交接失败', error)) }, [owner])
  const revealedTarget = useRef<string>('')
  // 树内直接点击的文件本身已展开且可见；记录已定位键避免重复走一遍 revealPath 扫描。
  const handleTreeOpen = useCallback((contextId: string, targetPath: string) => {
    revealedTarget.current = `${contextId}:${targetPath}`
    openCallback.current(contextId, targetPath)
  }, [])
  useEffect(() => {
    if (!active || selectedPath === undefined || snapshot.context === null || snapshot.roots.length === 0 || snapshot.query.trim() !== '') return
    const key = `${snapshot.context.contextId}:${selectedPath}`
    if (revealedTarget.current === key) return
    revealedTarget.current = key
    void owner.revealPath(selectedPath)
  }, [active, owner, selectedPath, snapshot.context, snapshot.query, snapshot.roots.length])
  useEffect(() => {
    if (snapshot.context !== null) contextCallback.current?.({ contextId: snapshot.context.contextId, grantIds: snapshot.context.grantIds })
  }, [snapshot.context])
  useEffect(() => { if (!active) owner.cancelSearch() }, [owner, active])
  useEffect(() => onEngineEvent((event) => {
    if (event.method === 'fileViews.directoryChanged') owner.directoryChanged(event.params, active)
  }), [owner, active])
  const navigationRoots = snapshot.roots.map(id => snapshot.nodes.get(id)!).filter((item): item is Extract<NavigatorItem, { type: 'root' }> => item.type === 'root')
  const primaryRoot = navigationRoots.at(0)
  const retainedRoot = snapshot.context?.roots.find(root => root.navigation === false)
  const rootLabel = title?.trim() || (primaryRoot === undefined ? '文件' : primaryRoot.root.name)
  const rootHint = navigationRoots.map(item => item.root.path).join('\n') || rootLabel
  return (
    <section data-file-navigator="" className="flex h-full min-h-0 min-w-0 flex-col" aria-label="文件导航">
      <div className="flex items-center gap-1 p-2">
        <InputGroup>
          <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput aria-label="搜索项目文件" placeholder="搜索文件名或路径…" disabled={snapshot.roots.length === 0} value={snapshot.query} onChange={(event) => owner.setQuery(event.target.value)} />
          {snapshot.query !== '' && <InputGroupAddon align="inline-end"><Hint tip="清除文件搜索"><InputGroupButton size="icon-xs" aria-label="清除文件搜索" onClick={() => owner.setQuery('')}><X /></InputGroupButton></Hint></InputGroupAddon>}
        </InputGroup>
      </div>
      <div className="flex items-center gap-1 px-2 pb-2">
        <div className="min-w-0 flex-1"><Hint tip={<span className="whitespace-pre-wrap break-all">{rootHint}</span>}><span className="inline-block max-w-full truncate align-middle text-xs text-muted-foreground" data-file-root-label>{rootLabel}</span></Hint></div>
        {primaryRoot !== undefined && snapshot.context !== null && <RootMenu contextId={snapshot.context.contextId} root={primaryRoot} retainedRoot={retainedRoot} />}
        {snapshot.roots.length > 0 && <Hint tip="刷新文件"><Button variant="ghost" size="icon-xs" aria-label="刷新文件" disabled={snapshot.opening} onClick={() => void owner.refresh()}><RefreshCw /></Button></Hint>}
      </div>
      {snapshot.query.trim() !== '' && <label className="flex items-center gap-1.5 px-2 pb-2 text-xs"><Checkbox checked={snapshot.includeIgnored} onCheckedChange={owner.setIncludeIgnored} />包含忽略项</label>}
      {snapshot.notice !== null && <div role="status" className="px-2 py-2 text-xs text-muted-foreground">{snapshot.notice}</div>}
      {snapshot.error !== null ? (
        <Empty role="alert" className="p-4">
          <EmptyHeader>
            <EmptyMedia variant="icon"><FolderX aria-hidden="true" /></EmptyMedia>
            <EmptyTitle className="break-words">{snapshot.error}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="xs" onClick={() => void owner.openContext()}>重试</Button>
          </EmptyContent>
        </Empty>
      ) : snapshot.opening && snapshot.context === null ? (
        <div role="status" className="flex flex-1 items-center justify-center gap-2 p-4 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />正在打开文件导航…</div>
      ) : snapshot.context !== null && snapshot.roots.length === 0 ? (
        <Empty className="p-4">
          <EmptyHeader>
            <EmptyMedia variant="icon"><FolderOpen aria-hidden="true" /></EmptyMedia>
            <EmptyDescription>当前目录为空</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : snapshot.query.trim() !== '' ? (
        <SearchResults owner={owner} snapshot={snapshot} onOpen={onOpen} />
      ) : (
        <FileTree owner={owner} snapshot={snapshot} onOpen={handleTreeOpen} selectedPath={selectedPath} />
      )}
    </section>
  )
})

export { releaseFileNavigatorScope, invalidateFileNavigators, bindFileNavigatorScope } from '../../lib/files/navigator-owner'
