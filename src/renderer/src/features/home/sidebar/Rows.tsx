/** 首页侧栏的分区、会话和项目行；导航状态由 HomeSidebar 持有。 */
import { Hint } from '@/components/Hint'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/spinner'
import { chatDraftIdFor, draftHasContent, useAttachmentStore } from '@/stores/attachments'
import { useChatStore, type SessionSummary } from '@/stores/chat'
import { useProjectStore } from '@/stores/project'
import {
  IconArchive,
  IconChevronDown,
  IconDots,
  IconEdit,
  IconFolder,
  IconFolderOpen,
  IconFolderShare,
  IconMessagePlus,
  IconPencil,
  IconPin,
  IconPinFilled,
  IconTrash
} from '@tabler/icons-react'
import { cn } from 'cn'
import type { ReactNode } from 'react'
import { memo, useCallback } from 'react'
export const ACTIONS =
  'absolute right-1 flex items-center gap-0.5 opacity-0 transition-opacity duration-(--hover-transition-duration) motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 group-data-popup-open:opacity-100 group-has-[[data-popup-open]]:opacity-100'
export function SectionHeader({
  title,
  open,
  actions
}: {
  title: string
  open: boolean
  actions?: ReactNode
}) {
  return (
    <div
      data-hover-slide
      className="sidebar-row group relative flex h-7 items-center rounded-md px-2"
    >
      <CollapsibleTrigger
        render={<button type="button" />}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-1 text-sm text-muted-foreground transition-colors duration-(--hover-transition-duration) group-hover:text-foreground motion-reduce:transition-none',
          actions && 'pr-12'
        )}
      >
        <span>{title}</span>
        {/* 折叠箭头：折叠态常显（折叠了 = 有藏起的内容）；展开态纯 hover 显形 ——
            不能挂 focus-within（点击后焦点留住，箭头赖着不灭，用户实测踩坑）。
            opacity 藏而非条件渲染 —— 占位恒定，标题文字不随显隐跳动 */}
        <IconChevronDown
          className={cn(
            'size-[13px] shrink-0 transition-[rotate,opacity,color] duration-200 ease-out motion-reduce:transition-none',
            open && 'opacity-0 group-hover:opacity-100',
            !open && '-rotate-90'
          )}
        />
      </CollapsibleTrigger>
      {actions && <div className={ACTIONS}>{actions}</div>}
    </div>
  )
}
export function EmptyHint({ text }: { text: string }) {
  return <div className="px-2 py-1.5 text-sm text-empty-hint">{text}</div>
}
export const ChatRow = memo(function ChatRow({
  chat,
  active,
  indent,
  onSelect,
  onTogglePin,
  onArchive,
  onRename,
  actions,
  waitingApproval
}: {
  chat: SessionSummary
  active: boolean
  indent: boolean
  onSelect: (chatId: string) => void
  /** 置顶二值切换；目标态由行内计算（chat.pinnedAt 在场 = 当前已置顶） */
  onTogglePin: (chatId: string, pinned: boolean) => void
  /** 归档（回收站语义）：会话从主列表消失，设置页「归档」可恢复/删除 */
  onArchive: (chatId: string) => void
  onRename: (chatId: string) => void
  actions?: ReactNode
  /** 等待确认 tag（2026-11-11 用户定调形态）：会话有挂起
      *  审批即显，**占行尾动作钮簇的位置**（此时置顶/归档钮不渲染 —— 待审批
      *  是行当前的唯一状态，常显不随 hover 隐藏） */
  waitingApproval?: boolean
}) {
  // 按行订阅运行位，后台会话也能更新；消息增量不触发整份列表重渲染。
  const working = useChatStore((s) => {
    const runtime = s.bySession[chat.id]?.runtime
    return runtime !== undefined && (runtime.running || runtime.compacting)
  })
  // 草稿标记：本地已载入草稿按实际内容（编辑/清除即时生效），否则回落到 Host 列表
  // （重启后尚未打开的会话也能提示）。按行订阅，不让整份侧栏随输入重渲染。
  const hasDraft = useAttachmentStore((s) => {
    const draft = s.drafts[chatDraftIdFor(s.chatDrafts, chat.id)]
    return draft?.loaded === true ? draftHasContent(draft) : s.hostDraftSessions[chat.id] !== undefined
  })

  // 当前会话的草稿就在输入框里可见，不再用侧栏标记重复提示
  const showDraft = hasDraft && !active

  return (
    // 行 div 即右键菜单 trigger（render 注入保留原元素与类）：右键行内任意处
    // （含标题钮/hover 钮）都在指针处弹出；菜单开着 trigger 挂 data-popup-open，
    // ROW_HOVER/ACTIONS 据此保持高亮与钮簇显现
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            data-hover-slide
            data-active={active || undefined}
            data-draft={showDraft || undefined}
            className={cn(
              'sidebar-row group relative flex h-8 items-center rounded-md [content-visibility:auto] [contain-intrinsic-size:auto_2rem]',
              showDraft && 'bg-warning/15'
            )}
          />
        }
      >
        {/* 内边距归主按钮，且撑满行高，让文字外的空白与项目缩进也能选中会话。
            右侧动作仍是兄弟按钮，hover/菜单打开时主按钮给它们让出标题空间。 */}
        <button
          type="button"
          className={cn(
            'relative flex h-full min-w-0 flex-1 items-center gap-1.5 pr-4 text-sm text-foreground transition-[padding,outline-color] duration-100',
            indent ? 'pl-8' : showDraft ? 'pl-7' : 'pl-2',
            'group-hover:pr-14 group-focus-within:pr-14 group-data-popup-open:pr-14 group-has-[[data-popup-open]]:pr-14',
            working && 'pr-10',
            waitingApproval && 'pr-2!'
          )}
          aria-current={active ? 'true' : undefined}
          onClick={() => onSelect(chat.id)}
        >
          {showDraft && (
            <IconEdit
              className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-warning"
              aria-hidden="true"
              data-draft-indicator
            />
          )}
          <span className="truncate">{chat.title}</span>
          {working && !waitingApproval && (
            <Spinner
              className="absolute right-4 pointer-events-none transition-opacity duration-(--hover-transition-duration) motion-reduce:transition-none group-hover:opacity-0 group-focus-within:opacity-0 group-data-popup-open:opacity-0 group-has-[[data-popup-open]]:opacity-0"
              aria-label="工作中"
            />
          )}
          {waitingApproval && (
            // 浅绿底 + 实色深绿字（文字色纪律：透明度只许用在背景）+ 呼吸点
            // （控制台 timeline 同款 pulse 语言，「进行中」感）
            <span className="ml-auto flex shrink-0 items-center gap-1.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-700">
              <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
              等待确认
            </span>
          )}
        </button>
        {!waitingApproval && (
          <div className={ACTIONS}>
            {actions ?? (
              <>
                <Hint tip={chat.pinnedAt ? '取消置顶' : '置顶'} side="top">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={chat.pinnedAt ? '取消置顶' : '置顶聊天'}
                    onClick={() => onTogglePin(chat.id, chat.pinnedAt === undefined)}
                  >
                    {chat.pinnedAt ? <IconPinFilled className="size-4" /> : <IconPin className="size-4" />}
                  </Button>
                </Hint>
                {/* 归档 = 回收站语义（软删）：会话从主列表消失，设置页「已归档的
                    聊天」可恢复/彻底删除 */}
                <Hint tip="归档" side="top">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="归档聊天"
                    onClick={() => onArchive(chat.id)}
                  >
                    <IconArchive className="size-4" />
                  </Button>
                </Hint>
              </>
            )}
          </div>
        )}
      </ContextMenuTrigger>
      {/* 置顶/归档与 hover 钮同权，重命名由菜单打开弹窗；行距随原语统一放大档。 */}
      <ContextMenuContent>
        <ContextMenuItem onClick={() => onRename(chat.id)}>
          <IconPencil className="size-[17px]" />
          重命名
        </ContextMenuItem>
        <ContextMenuItem onClick={() => onTogglePin(chat.id, chat.pinnedAt === undefined)}>
          {chat.pinnedAt ? <IconPinFilled className="size-[17px]" /> : <IconPin className="size-[17px]" />}
          {chat.pinnedAt ? '取消置顶' : '置顶'}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => onArchive(chat.id)}>
          <IconArchive className="size-[17px]" />
          归档聊天
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})
export const ProjectRow = memo(function ProjectRow({
  projectId,
  projectName,
  chats,
  expanded,
  activeSessionId,
  onToggle,
  onSelectSession,
  onStartChat,
  onDeleteProject,
  onEditProject,
  onArchiveChat,
  onRenameChat,
  onTogglePin,
  isWaitingApproval,
  pinned
}: {
  projectId: string
  projectName: string
  /** 该项目下的会话（chat store 按 projectId 过滤） */
  chats: SessionSummary[]
  expanded: boolean
  activeSessionId: string | null
  onToggle: (projectId: string) => void
  onSelectSession: (chatId: string) => void
  onStartChat: (projectId: string) => void
  onDeleteProject: (projectId: string) => void
  /** 编辑项目（菜单项接线 → HomeSidebar 开编辑弹窗） */
  onEditProject: (projectId: string) => void
  /** 子会话归档（回收站语义，下传给 ChatRow） */
  onArchiveChat: (chatId: string) => void
  onRenameChat: (chatId: string) => void
  /** 项目置顶/取消（菜单项接线） */
  onTogglePin: (projectId: string) => void
  /** 会话是否有挂起审批（等待确认 tag；下传给子 ChatRow） */
  isWaitingApproval: (chatId: string) => boolean
  pinned: boolean
}) {
  // 子会话置顶回调：行内 useCallback —— ProjectRow 自身少渲染，但真渲染时
  // 也不能让全部子 ChatRow 因新闭包而陪跑
  const handleToggleChatPin = useCallback((chatId: string, next: boolean) => {
    void useChatStore.getState().setPinned(chatId, next).catch((error: unknown) => console.error('切换子会话置顶失败', error))
  }, [])

  /** 项目动作清单：「更多」dropdown 与右键 context menu 双入口同权同项 ——
      抽成单一数据源，两处 map 各配自己的 Item 组件，防两份手抄漂移。
      归档仍是空位，接线时改这里即可；「编辑」= 改名弹窗（引擎只有 rename，
      目录增删无通道）；「在资源管理器中打开」走 main 侧 shell.openPath
      （renderer 不碰文件系统，contextIsolation 纪律） */
  const actions: Array<{
    key: string
    icon: ReactNode
    label: string
    variant?: 'default' | 'destructive'
    onClick?: () => void
  }> = [
    {
      key: 'pin',
      icon: pinned ? <IconPinFilled className="size-[17px]" /> : <IconPin className="size-[17px]" />,
      label: pinned ? '取消置顶' : '置顶',
      onClick: () => onTogglePin(projectId)
    },
    { key: 'edit', icon: <IconPencil className="size-[17px]" />, label: '编辑', onClick: () => onEditProject(projectId) },
    {
      key: 'reveal',
      icon: <IconFolderShare className="size-[17px]" />,
      label: '在资源管理器中打开',
      // 打开项目主根目录（cwds 首个 = 创建时选的主根）。打开失败（目录已删等）
      // 是外部世界常态：错误串打到控制台即可诊断，不弹不打断菜单流
      onClick: () => {
        const project = useProjectStore.getState().projects.find((p) => p.id === projectId)
        if (project !== undefined) {
          void window.cogent.openPath({ kind: 'project', projectId: project.id, rootIndex: 0 }).then((error) => {
            if (error !== null) console.error(`打开项目目录失败：${error}`)
          }, (error: unknown) => {
            console.error('打开项目目录失败', error)
          })
        }
      }
    },
    { key: 'archive', icon: <IconArchive className="size-[17px]" />, label: '归档聊天' },
    { key: 'remove', icon: <IconTrash className="size-[17px]" />, label: '移除项目', variant: 'destructive' as const, onClick: () => onDeleteProject(projectId) }
  ]

  return (
    <Collapsible open={expanded} onOpenChange={() => onToggle(projectId)}>
      <ContextMenu>
        <ContextMenuTrigger
          render={<div data-hover-slide className="sidebar-row group relative flex h-8 items-center rounded-md px-2" />}
        >
          <CollapsibleTrigger
            render={<button type="button" />}
            className="flex min-w-0 flex-1 items-center gap-2 pr-12 text-sm text-foreground"
          >
            {/* 文件夹开/合两形态（IconFolder/IconFolderOpen，恢复此前语义）+
                CrossFade：两个 svg 叠放，透明度交叉渐变 150ms —— 不回到三元
                瞬跳（那是闪动参与因子之一），也不像旋转那样丢掉"打开"形态 */}
            <span className="sidebar-row-icon relative size-4 shrink-0 text-muted-foreground">
              <IconFolder
                className={cn(
                  'absolute inset-0 size-4 transition-opacity duration-150',
                  expanded && 'opacity-0'
                )}
              />
              <IconFolderOpen
                className={cn(
                  'absolute inset-0 size-4 transition-opacity duration-150',
                  !expanded && 'opacity-0'
                )}
              />
            </span>
            <span className="truncate">{projectName}</span>
          </CollapsibleTrigger>
          <div className={ACTIONS}>
            {/* 更多：项目级菜单；「移除项目」只删项目不级联删会话（引擎 delete 语义，
                会话落回"最近"，见 docs/模块/工作区与项目.md）。
                菜单项来自上方 actions 数据源（与右键菜单同权同项） */}
            <DropdownMenu>
              {/* Hint 包外层（塞 render 里 children 被吞，ProjectPicker 同教训） */}
              <Hint tip="更多" side="top">
                <DropdownMenuTrigger
                  render={<Button variant="ghost" size="icon-xs" aria-label="更多" />}
                >
                  <IconDots className="size-4" />
                </DropdownMenuTrigger>
              </Hint>
              {/* 原语已是统一放大档（2026-12-04，与模型菜单/设置菜单同一行距）。
                  w-auto 覆写原语 w-(--anchor-width)（锚点是 16px 小圆钮，不覆写
                  则菜单钉在 min-w-32 地板、长项折行）；min-w-36 与右键菜单地板
                  对齐 —— 双入口同项同宽 */}
              <DropdownMenuContent align="start" sideOffset={2} className="w-auto min-w-36">
                {actions.map(({ key, icon, label, variant, onClick }) => (
                  <DropdownMenuItem key={key} variant={variant} onClick={onClick}>
                    {icon}
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Hint tip="新建聊天" side="top">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="新建聊天"
                onClick={() => onStartChat(projectId)}
              >
                <IconMessagePlus className="size-4" />
              </Button>
            </Hint>
          </div>
        </ContextMenuTrigger>
        {/* 右键菜单：与「更多」dropdown 同一组动作（actions 数据源），双入口同权；
            行距随原语统一放大档 */}
        <ContextMenuContent>
          {actions.map(({ key, icon, label, variant, onClick }) => (
            <ContextMenuItem key={key} variant={variant} onClick={onClick}>
              {icon}
              {label}
            </ContextMenuItem>
          ))}
        </ContextMenuContent>
      </ContextMenu>
      <CollapsibleContent variant="navigation" inert={!expanded}>
        {chats.length > 0 ? (
          chats.map((chat) => (
            <ChatRow
              key={chat.id}
              chat={chat}
              active={activeSessionId === chat.id}
              indent
              onSelect={onSelectSession}
              onArchive={onArchiveChat}
              onRename={onRenameChat}
              onTogglePin={handleToggleChatPin}
              waitingApproval={isWaitingApproval(chat.id)}
            />
          ))
        ) : (
          <EmptyHint text="暂无聊天" />
        )}
      </CollapsibleContent>
    </Collapsible>
  )
})