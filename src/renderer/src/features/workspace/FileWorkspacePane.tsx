/** 全局文件工作面保留每个文件的内容父树；当前scope只显示一份导航与工具行。 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { File, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { projectFileRoots, type FileViewRoot } from '@shared/file-views'
import { Button } from '@/components/ui/button'
import { RenderErrorBoundary } from '@/components/RenderErrorBoundary'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty'
import { Hint } from '@/components/Hint'
import { SidebarResizeHandle } from '@/components/SidebarResizeHandle'
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '@/components/ui/breadcrumb'
import { FilePanel, FileToolbar } from '@/features/files/FilePanel'
import { useFilePreviewStore } from '@/stores/file-preview'
import { useProjectStore } from '@/stores/project'
import type { WorkspaceTab } from '@/stores/workspace'
import { FileNavigator, type FileNavigatorProps } from './FileNavigator'
import { useContentTheme } from '@/lib/theme/content-theme'
import { activateFileNavigatorOwner, getFileNavigatorOwner, type NavigatorSnapshot } from '../../lib/files/navigator-owner'

export type FileWorkspaceTab = Extract<WorkspaceTab, { kind: 'file' | 'files' }>
export interface FileWorkspacePaneProps {
  tabs: FileWorkspaceTab[]
  scopeId: string
  projectId?: string
  sessionId?: string
  grantIds?: string[]
  active: boolean
  activeTabId: string | null
  onContextChange?: FileNavigatorProps['onContextChange']
}

const normalizedPath = (path: string): string => path.replaceAll('\\', '/').replace(/\/+$/, '')
const comparedPath = (path: string): string => /^[a-z]:/i.test(path) ? path.toLowerCase() : path
const subscribeEmpty = (): (() => void) => () => undefined
const emptySnapshot = (): null => null
const FILE_SIDEBAR_DEFAULT_WIDTH = 224
const FILE_SIDEBAR_MIN_WIDTH = 140
const FILE_SIDEBAR_MAX_WIDTH = 480
const FILE_PREVIEW_MIN_WIDTH = 160
/** 与 zcode 同阈值：组合宽窄于此不再并排，目录与预览二选一占满（384px）。 */
export const FILE_NARROW_WIDTH = 384

export function fileBreadcrumbs(projectName: string | undefined, roots: FileViewRoot[], path: string, name: string): string[] {
  const normalized = normalizedPath(path), comparison = comparedPath(normalized)
  const root = roots.filter(root => root.kind === 'directory').sort((a, b) => b.path.length - a.path.length).find(root => {
    const prefix = comparedPath(normalizedPath(root.path))
    return comparison === prefix || comparison.startsWith(prefix + '/')
  })
  if (root === undefined) {
    const segments = (normalized || name).split('/').filter(Boolean)
    if (normalized.startsWith('//')) segments[0] = '//' + segments[0]
    else if (normalized.startsWith('/')) segments.unshift('/')
    return segments
  }
  const relative = normalized.slice(normalizedPath(root.path).length + 1)
  return [projectName ?? root.name, ...relative.split('/').filter(Boolean)]
}

export function FileWorkspacePane({ tabs, scopeId, projectId, sessionId, grantIds, active, activeTabId, onContextChange }: FileWorkspacePaneProps) {
  /* 内容主题挂预览容器（与聊天消息流同一 hook）：Markdown 渲染页的 .md-body 与
     源码页 .code-typography 消费 --t-* 变量，否则回落系统字体栈；工具行/面包屑/
     文件树在容器外不受影响。diff 标签走 WorkspacePanel，不在此挂载范围。 */
  const themeProps = useContentTheme()
  const [treeOpen, setTreeOpen] = useState(true)
  // 窄布局只改一列的显隐，不动宽布局偏好；回宽屏自动还原并丢弃临时覆盖。
  const [narrow, setNarrow] = useState(false)
  const [compactOverride, setCompactOverride] = useState<{ tabId: string | null; visible: boolean } | null>(null)
  const compactTree = compactOverride?.tabId === activeTabId ? compactOverride.visible : null
  const [sidebarWidth, setSidebarWidth] = useState(FILE_SIDEBAR_DEFAULT_WIDTH)
  const [maxSidebarWidth, setMaxSidebarWidth] = useState(FILE_SIDEBAR_MAX_WIDTH)
  const bodyRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const breadcrumbRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const node = bodyRef.current
    if (node === null || typeof ResizeObserver === 'undefined') return
    // 只存影响文件树的上限：宽屏开合侧栏时上限不变，查看器无需逐帧重渲染。
    const measure = () => setMaxSidebarWidth(node.clientWidth > 0
      ? Math.max(FILE_SIDEBAR_MIN_WIDTH, Math.min(FILE_SIDEBAR_MAX_WIDTH, node.clientWidth - FILE_PREVIEW_MIN_WIDTH))
      : FILE_SIDEBAR_MAX_WIDTH)
    const observer = new ResizeObserver(entries => {
      measure()
      // 窄宽只切布尔值，同一侧内不重建树也不卸载预览。
      const width = entries[0].contentRect.width
      if (width > 0) setNarrow(width < FILE_NARROW_WIDTH)
    })
    measure()
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const effectiveSidebarWidth = Math.min(sidebarWidth, maxSidebarWidth)
  useEffect(() => { if (!narrow) setCompactOverride(null) }, [narrow])
  const hasScopeFiles = tabs.some(tab => tab.scopeId === scopeId)
  const project = useProjectStore(state => state.projects.find(project => project.id === projectId))
  // 最后逻辑tab关闭会销毁registry中的owner；常驻面板重开时必须读取新owner。
  const owner = hasScopeFiles ? getFileNavigatorOwner({ scopeId, projectId, sessionId, grantIds }) : null
  useEffect(() => { if (owner !== null) void activateFileNavigatorOwner(owner).catch(error => console.error('文件导航交接失败', error)) }, [owner])
  const snapshot = useSyncExternalStore<NavigatorSnapshot | null>(owner?.subscribe ?? subscribeEmpty, owner?.getSnapshot ?? emptySnapshot)
  const projectName = project?.name
  const selected = tabs.find(tab => tab.id === activeTabId && tab.scopeId === scopeId)
  const file = selected?.kind === 'file' ? selected : undefined
  const preview = useFilePreviewStore(state => file === undefined ? undefined : state.byTab[file.id])
  const descriptor = preview?.descriptor
  const path = descriptor?.delivery?.sourcePath ?? descriptor?.path ?? file?.source.target
  const roots = projectFileRoots(snapshot?.context?.roots ?? [])
  const parts = path === undefined
    ? [projectName ?? roots.find(root => root.kind === 'directory')?.name ?? '文件']
    : fileBreadcrumbs(projectName, roots, path, descriptor?.name ?? file!.title)
  const breadcrumbText = parts.join(' / ')
  /* 窄布局单列：有文件时预览撑满、目录折叠；空白标签（无可预览文件）仍先给目录选择。
     宽布局仍按用户的开合偏好并排。 */
  const treeVisible = narrow ? (compactTree ?? file === undefined) : treeOpen
  const previewVisible = !narrow || !treeVisible
  useLayoutEffect(() => {
    // 长路径保留各段原宽；切换文件或恢复显示时先让末尾文件名可见。
    if (active) breadcrumbRef.current!.scrollLeft = breadcrumbRef.current!.scrollWidth
  }, [active, activeTabId, breadcrumbText])
  const toggleLabel = treeVisible ? '收起文件树' : '展开文件树'
  const toggleTree = () => { if (narrow) setCompactOverride({ tabId: activeTabId, visible: !treeVisible }); else setTreeOpen(value => !value) }
  const toggle = <Hint tip={toggleLabel}><Button variant="disclosure" size="icon-sm" aria-label={toggleLabel} aria-expanded={treeVisible} onClick={toggleTree}>{treeVisible ? <PanelLeftClose /> : <PanelLeftOpen />}</Button></Hint>
  // 窄宽度选定文件即让预览占满，把目录收起；回宽屏时目录恢复原偏好。
  const openFile = (contextId: string, path: string): void => {
    void useFilePreviewStore.getState().navigate(activeTabId!, { contextId, refs: [], workspaceScopeId: scopeId }, path)
    if (narrow) setCompactOverride({ tabId: activeTabId, visible: false })
  }
  const chooseFile = async (): Promise<void> => {
    const targetTabId = activeTabId!
    const context = await owner!.openContext('file')
    if (narrow && context !== null) setCompactOverride({ tabId: targetTabId, visible: false })
    if (context !== null) context.selectedPaths.forEach((path, index) => {
      const source = { contextId: context.contextId, refs: [], workspaceScopeId: scopeId }
      if (index === 0) void useFilePreviewStore.getState().navigate(targetTabId, source, path)
      else void useFilePreviewStore.getState().open(source, path)
    })
  }
  const breadcrumb = <Breadcrumb ref={breadcrumbRef} variant="scroll" aria-label="文件位置" className="min-w-0">
    <BreadcrumbList className="w-max flex-nowrap whitespace-nowrap">
      {parts.map((part, index) => <Fragment key={index}>
        {index > 0 && <BreadcrumbSeparator className="shrink-0" />}
        <BreadcrumbItem className="shrink-0">{index === parts.length - 1 ? <Hint tip={<span className="break-all">{path ?? breadcrumbText}</span>}><BreadcrumbPage>{part}</BreadcrumbPage></Hint> : <span>{part}</span>}</BreadcrumbItem>
      </Fragment>)}
    </BreadcrumbList>
  </Breadcrumb>
  return <div data-file-workspace className="flex h-full min-h-0 min-w-0 flex-col" hidden={!active} inert={!active} style={{ display: active ? 'flex' : 'none' }}>
    <RenderErrorBoundary label="文件工具栏" resetKey={file === undefined ? 'files' : file.id + ':' + preview?.generation}>
      <FileToolbar key={file === undefined ? 'files' : file.id + ':' + preview?.generation} tabId={file?.id ?? null} active={active} leading={toggle} label={breadcrumb} onChooseFile={owner === null ? undefined : () => void chooseFile()} choosingFile={snapshot?.opening} />
    </RenderErrorBoundary>
    <div ref={bodyRef} data-file-workspace-body className="flex min-h-0 min-w-0 flex-1">
      <div ref={sidebarRef} data-file-sidebar data-file-workspace-sidebar hidden={!treeVisible} inert={!treeVisible} className="shrink-0 overflow-hidden" style={{ display: treeVisible ? 'block' : 'none', width: narrow ? '100%' : effectiveSidebarWidth }}>
        {hasScopeFiles && <RenderErrorBoundary label="文件目录" resetKey={scopeId}>
          <FileNavigator key={scopeId} scopeId={scopeId} projectId={projectId} sessionId={sessionId} grantIds={grantIds} active={active} title={projectName} selectedPath={path} onContextChange={onContextChange}
            onOpen={openFile} />
        </RenderErrorBoundary>}
      </div>
      {!narrow && treeOpen && (
        <SidebarResizeHandle
          min={FILE_SIDEBAR_MIN_WIDTH}
          max={maxSidebarWidth}
          label="调整文件树宽度"
          readWidth={() => sidebarRef.current?.getBoundingClientRect().width || effectiveSidebarWidth}
          writeWidth={(px) => {
            if (px === 0) {
              setTreeOpen(false)
              return
            }
            if (sidebarRef.current) sidebarRef.current.style.width = `${px}px`
          }}
          onCommit={(px) => {
            if (px === 0) setTreeOpen(false)
            else setSidebarWidth(px)
          }}
          onReset={() => setSidebarWidth(FILE_SIDEBAR_DEFAULT_WIDTH)}
        />
      )}
      <div data-file-workspace-preview data-content-theme {...themeProps} hidden={!previewVisible} inert={!previewVisible} className="min-h-0 min-w-0 flex-1" style={{ ...themeProps.style, display: previewVisible ? undefined : 'none' }}>
        {tabs.map(tab => {
          const visible = active && tab.scopeId === scopeId && tab.id === activeTabId
          return <section key={tab.id} id={'workspace-panel-' + tab.id} role="tabpanel" aria-labelledby={'workspace-tab-' + tab.id} hidden={!visible} inert={!visible} data-workspace-panel={tab.id} data-tab-kind={tab.kind} className="h-full min-h-0 min-w-0" style={{ display: visible ? 'block' : 'none' }}>
            {/* 边界归单个文件，不随显隐重建，避免一个解析器错误卸载所有健康预览。 */}
            <RenderErrorBoundary label="文件预览" resetKey={tab.kind === 'file' ? tab.navigation : tab.id}>
              {tab.kind === 'file' ? <FilePanel tabId={tab.id} active={visible} showHeader={false} /> : <Empty className="h-full p-4"><EmptyHeader><EmptyMedia variant="icon"><File aria-hidden="true" /></EmptyMedia><EmptyDescription>选择文件以预览</EmptyDescription></EmptyHeader></Empty>}
            </RenderErrorBoundary>
          </section>
        })}
      </div>
    </div>
  </div>
}
