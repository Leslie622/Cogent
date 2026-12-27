import { ChatRow, EmptyHint, ProjectRow, SectionHeader } from './sidebar/Rows'
/**
 * content-sidebar 的首页内容（UI 件 4 → 2026-11-09 真实化）：Agent 对话导航。
 * 头部（路由标题：首页用应用名 Cogent + 右侧搜索钮）+ 列表四段：① 新聊天整行
 * 动作项 ② 置顶分区（pinnedAt 会话，按置顶时间倒序）③ 项目分区（两级：项目行
 * → 子会话，project store 真数据）④ 最近分区（一级会话行，按 updatedAt 倒序）。
 *
 * 数据源全部真实：会话 = chat store（引擎 session.list），
 * 项目 = project store（引擎 project.list）。行点击 = chat.selectSession（高亮看
 * activeSessionId，行与内容不再错位）；发起入口 startNew 优先看主体视图：
 * 新聊天入口始终回到同一未发送草稿；首条消息由 submit 物化。
 * 分区标题带折叠箭头（折叠态常显、展开态 hover 显现）；标题行 hover 浮现
 * [更多 ⋯ + 创建类] 双钮（项目=创建项目弹窗、最近=新建聊天）；项目行 hover
 * 浮现 [更多 + 新建聊天]；聊天行动作 [置顶 + 归档]（置顶接线 setPinned，
 * 归档弹带撤销的 sonner toast）。
 * 布局手法：行 = 相对定位容器（hover 底色 + group），主点击区是占满的 button，
 * 动作钮 absolute 贴其右 —— 避免 button 嵌 button（非法结构）。
 */
import { useSearchStore } from '@/stores/search'
import { getAppDisplayName } from '@shared/brand'

import { Hint } from '@/components/Hint'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible'
import { useHoverSlide } from '@/hooks/use-hover-slide'
import { useChatStore, type SessionSummary } from '@/stores/chat'
import { useHomeStore } from '@/stores/home'
import { useProjectStore } from '@/stores/project'
import {
  IconDots,
  IconFolderPlus,
  IconMessagePlus
} from '@tabler/icons-react'
import { SearchIcon } from 'lucide-react'
import { ShortcutKeys } from '@/components/ShortcutKeys'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { ProjectDialog } from './dialogs/ProjectDialog'
import { RemoveProjectDialog } from './dialogs/RemoveProjectDialog'
import { RenameChatDialog } from './dialogs/RenameChatDialog'

const EMPTY_SESSIONS: SessionSummary[] = []

export function HomeSidebar() {
  const slide = useHoverSlide()
  const [pinnedOpen, setPinnedOpen] = useState(true)
  const [projectsOpen, setProjectsOpen] = useState(true)
  const [recentOpen, setRecentOpen] = useState(true)
  // 展开的项目集合；首个项目默认展开（项目列表加载后补一次）
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  // 创建项目弹窗（入口 = 项目分区标题的「创建项目」钮）
  const [createOpen, setCreateOpen] = useState(false)
  // 编辑项目弹窗（入口 = 项目行菜单「编辑」）：持 projectId 而非布尔 —— key
  // 之用，弹窗每次打开都是全新实例（name 初值从 store 取，免手写重置）
  const [editProjectId, setEditProjectId] = useState<string | null>(null)
  const [removeProjectId, setRemoveProjectId] = useState<string | null>(null)
  const [renameChatId, setRenameChatId] = useState<string | null>(null)
  const renameChat = useCallback((chatId: string) => setRenameChatId(chatId), [])

  // 会话/项目都是引擎真数据：chat store（session.list）+ project store（project.list）
  const sessions = useChatStore((s) => s.sessions)
  const renamingChat = sessions.find((chat) => chat.id === renameChatId)
  // 等待确认 tag 的派生源：会话桶的 pendingApprovals 非空即显。函数签名
  // 下传（useCallback 稳定引用保 ProjectRow/ChatRow memo；pending 变化只让
  // 涉事行因 waitingApproval 布尔翻转而重渲染）
  const waitingIds = useChatStore(useShallow((s) =>
    Object.entries(s.bySession).filter(([, bucket]) => bucket !== undefined && bucket.pendingApprovals.length > 0).map(([id]) => id)
  ))
  const isWaitingApproval = useCallback(
    (chatId: string): boolean => waitingIds.includes(chatId),
    [waitingIds]
  )
  // 行点击真选中：selectSession 拉历史 + 置 activeSessionId（HomeChat 呈现源）——
  // 此前只切 home 视图态不选会话，行与内容错位（真实化要修的核心之一）
  const selectSession = useChatStore((s) => s.selectSession)
  const projects = useProjectStore((s) => s.projects)
  const projectsLoaded = useProjectStore((s) => s.loaded)
  const loadProjects = useProjectStore((s) => s.load)
  const setPinnedProject = useProjectStore((s) => s.setPinned)
  // 视图态只管"新聊天进行中"的信息区/无行选中；chat 行高亮直接看 chat store 的
  // activeSessionId（选中后两者同源同变）
  const session = useHomeStore((s) => s.session)
  const startNewChat = useHomeStore((s) => s.startNewChat)

  /** 行点击 = 真选中（chat.selectSession）+ 视图态对齐（kind:'chat'）。
      动作回调一律 useCallback（依赖只有 store action 稳定引用）：这是
      ChatRow/ProjectRow memo 生效的前提 —— 内联闭包会让浅比较每次必败 */
  const openSession = useCallback(
    (chatId: string) => {
      void selectSession(chatId)
      useHomeStore.getState().openChat(chatId)
    },
    [selectSession]
  )

  // project store 初载（App 启动已并发拉取；此处只在未加载时兜底，避免重复请求）
  useEffect(() => {
    if (!useProjectStore.getState().loaded) void loadProjects()
  }, [loadProjects])

  // 首个项目默认展开：只在项目列表**首次落定**时补一次（ref 锁），此后展开集
  // 完全归用户操作管。此前条件写 "expanded.size === 0 就补"——收起唯一展开的
  // 项目时 size 归 0，effect 立即又自动展开 → 项目根本折不起来、点击闪一下
  // （effect 与用户操作打架，2026-11-09 折叠失效的真凶）
  const defaultExpandedDone = useRef(false)
  useEffect(() => {
    if (!defaultExpandedDone.current && projects.length > 0) {
      defaultExpandedDone.current = true
      setExpanded(new Set([projects[0].id]))
    }
  }, [projects])

  // 分区数据派生（全从真数据来）。置顶 = **移动语义**（用户 2026-11-09 拍板，
  // 对齐 ChatGPT）：被置顶的会话/项目从原分区消失，只在置顶分区出现——置顶是
  // "把最常用的东西放到最上面"，原处重复反而噪音；取消置顶即回原分区。
  // 置顶分区 = 会话 + 项目混合，各自按 pinnedAt 倒序（新置顶在上）
  const pinnedChats = useMemo(
    () => sessions.filter((s) => s.pinnedAt !== undefined).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)),
    [sessions]
  )
  const pinnedProjects = useMemo(
    () => projects.filter((p) => p.pinnedAt !== undefined).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)),
    [projects]
  )
  // 项目分区排除已置顶（移动语义）；子会话按归属过滤 + updatedAt 倒序。
  // byProject 做成 useMemo 的查表 Map：此前是每次 render 调用的函数，返回新数组
  // 引用 → ProjectRow/ChatRow 的 memo 全部失效（props 每次都"变"），任何一次
  // setExpanded 都让整棵列表树重渲染（闪动的参与因子之一）
  const listedProjects = useMemo(() => projects.filter((p) => p.pinnedAt === undefined), [projects])
  // 编辑弹窗的目标（菜单打开时行在渲染 = store 必有；编辑中项目被删则 undefined
  // → 弹窗条件渲染自然消失）
  const editingProject = editProjectId !== null ? projects.find((p) => p.id === editProjectId) : undefined
  const removingProject = projects.find((p) => p.id === removeProjectId)
  const chatsByProject = useMemo(() => {
    const map = new Map<string, SessionSummary[]>()
    for (const project of projects) {
      map.set(
        project.id,
        sessions.filter((s) => s.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt)
      )
    }
    return map
  }, [projects, sessions])
  const byProject = (projectId: string) => chatsByProject.get(projectId) ?? EMPTY_SESSIONS
  // 最近 = 无归属且未置顶的会话（移动语义下不重复）。项目删除不级联（悬挂
  // projectId 保留），悬空归属的会话按契约（project.ts / 归档视图恢复路径
  // archive-view.ts）也落「最近」——否则项目一移除，会话从侧栏消失却仍在盘
  // 上，看不见删不掉，重启还会被 load() 自动选中成"幽灵聊天"。项目表未
  // 加载完不猜归属：避免项目会话先闪进「最近」再跳回项目分区。
  const recent = useMemo(() => {
    const knownProjectIds = new Set(projects.map((p) => p.id))
    return sessions
      .filter((s) => (s.projectId === undefined || (projectsLoaded && !knownProjectIds.has(s.projectId))) && s.pinnedAt === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [projects, projectsLoaded, sessions])

  // 新聊天入口只回到同一份未发送草稿；首条提交才创建引擎会话和侧栏列表项。
  const startNew = useCallback(
    (projectId?: string) => {
      useChatStore.setState({ activeSessionId: null })
      startNewChat(projectId)
    },
    [startNewChat]
  )

  /** 归档（回收站语义）：归档的活动会话 → 视图落 kind:'new'（chat store 内已处理）。
   *  成功弹 sonner 带「撤销」action：撤销 = archive(false)（store 恢复时重拉
   *  session.list 回主栏）；归档时正开着的会话撤销连视图一起还原
   *  （selectSession + openChat；导航只由撤销发起方决定，不借启动入口）。归档失败只进
   *  控制台 —— 菜单流不打断的既定口径（移动/删除同款） */
  const archiveChat = useCallback((chatId: string) => {
    const { sessions, activeSessionId, archive } = useChatStore.getState()
    const title = sessions.find((s) => s.id === chatId)?.title
    const wasActive = activeSessionId === chatId
    void archive(chatId, true).then(
      () => {
        toast.success('已归档', {
          description: title,
          duration: 5000,
          action: {
            label: '撤销',
            onClick: () => {
              void (async () => {
                await useChatStore.getState().archive(chatId, false)
                if (!wasActive) return
                await useChatStore.getState().selectSession(chatId)
                useHomeStore.getState().openChat(chatId)
              })()
            }
          }
        })
      },
      (error: unknown) => console.error('[archive] 归档失败', error)
    )
  }, [])

  /** 会话置顶二值切换（id 签名直传 ChatRow） */
  const toggleChatPin = useCallback((chatId: string, pinned: boolean) => {
    void useChatStore.getState().setPinned(chatId, pinned)
  }, [])

  /** 双菜单入口只打开确认层，移除请求由弹窗在用户确认后发起。 */
  const deleteProject = useCallback((projectId: string) => setRemoveProjectId(projectId), [])

  /** 编辑项目（开改名弹窗）；id 签名 + 稳定引用（ProjectRow memo 前提） */
  const editProject = useCallback((projectId: string) => {
    setEditProjectId(projectId)
  }, [])

  /** 项目置顶/取消（project store 接引擎；移动语义由分区渲染实现）。
      查找走 getState 快照而非闭包捕获 projects —— 依赖数组少一项，引用更稳定 */
  const toggleProjectPin = useCallback(
    (projectId: string) => {
      const target = useProjectStore.getState().projects.find((p) => p.id === projectId)
      void setPinnedProject(projectId, target?.pinnedAt === undefined)
    },
    [setPinnedProject]
  )

  const toggleProject = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  return (
    <div className="flex h-full flex-col">
      {/* 头部：路由标题（首页 = 应用名）+ 搜索钮（行为空位） */}
      <div className="flex h-12 shrink-0 items-center justify-between pl-4 pr-2.5">
        <span className="text-base font-semibold">{getAppDisplayName()}</span>
        <Hint tip={<span className="flex items-center gap-2">搜索<ShortcutKeys shortcut="search.open" /></span>} side="bottom">
          <Button
            variant="ghost-soft"
            size="sm"
            className="gap-1.5 px-2"
            aria-label="搜索"
            onClick={() => useSearchStore.getState().setOpen(true)}
          >
            <ShortcutKeys shortcut="search.open" />
            <SearchIcon className="size-4" />
          </Button>
        </Hint>
      </div>

      {/* 原生细滚动条保留系统箭头并持续可见，未溢出时不预留轨道；独立合成层避免 scroll-fade 切换 mask 牵连头部图标抗锯齿。 */}
      <div className="scroll-fade-y scroll-fade-edges scrollbar-native min-h-0 flex-1 transform-gpu overflow-y-auto px-2 pb-3">
        <div ref={slide.containerRef} className={slide.containerClassName}>
          {slide.pill}
          {/* 新聊天：整行动作项 → 无项目发起，主体信息区出"选择项目" */}
          <button
            type="button"
            data-hover-slide
            onClick={() => startNew()}
            className="sidebar-row group relative flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm text-foreground"
          >
            <IconMessagePlus className="sidebar-row-icon size-4 text-muted-foreground" />
            新聊天
          </button>

          {/* 置顶分区：会话 + 项目混合（移动语义，各自 pinnedAt 倒序）。
            项目行复用 ProjectRow（完整动作簇：更多菜单/新建聊天/置顶菜单）——
            置顶只是换个分区渲染，行本身的能力不该变（自造紧凑行会丢右侧
            按钮）。子会话展开就地可见。
            无置顶项时整节不渲染（用户 2026-11-13）：空着还占一行标题 +
            "暂无置顶"是纯噪音，首个置顶动作落地时分区自然出现 */}
          {pinnedProjects.length + pinnedChats.length > 0 && (
            <Collapsible render={<section className="mt-4" />} open={pinnedOpen} onOpenChange={setPinnedOpen}>
              {/* 无 actions：置顶分区无分区级操作（"更多"钮本就没接线，纯占位噪音，
              用户 2026-11-13 要求去掉）；折叠箭头仍在，行内动作在各自行上 */}
              <SectionHeader
                title="置顶"
                open={pinnedOpen}
              />
              <CollapsibleContent variant="navigation" inert={!pinnedOpen}>
                {pinnedProjects.map((project) => (
                  <ProjectRow
                    key={project.id}
                    projectId={project.id}
                    projectName={project.name}
                    chats={byProject(project.id)}
                    expanded={expanded.has(project.id)}
                    activeSessionId={session.kind === 'chat' ? session.chatId : null}
                    onToggle={toggleProject}
                    onSelectSession={openSession}
                    onStartChat={startNew}
                    onDeleteProject={deleteProject}
                    onEditProject={editProject}
                    onArchiveChat={archiveChat}
                    onRenameChat={renameChat}
                    onTogglePin={toggleProjectPin}
                    isWaitingApproval={isWaitingApproval}
                    pinned
                  />
                ))}
                {pinnedChats.map((chat) => (
                  <ChatRow
                    key={chat.id}
                    chat={chat}
                    active={session.kind === 'chat' && session.chatId === chat.id}
                    indent={false}
                    onSelect={openSession}
                    onArchive={archiveChat}
                    onRename={renameChat}
                    onTogglePin={toggleChatPin}
                    waitingApproval={isWaitingApproval(chat.id)}
                  />
                ))}
              </CollapsibleContent>
            </Collapsible>
          )}

          {/* 项目分区：project store 真数据 + 「创建项目」弹窗入口 */}
          <Collapsible render={<section className="mt-4" />} open={projectsOpen} onOpenChange={setProjectsOpen}>
            <SectionHeader
              title="项目"
              open={projectsOpen}
              actions={
                <>
                  <Button variant="ghost" size="icon-xs" aria-label="更多">
                    <IconDots className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="创建项目"
                    onClick={() => setCreateOpen(true)}
                  >
                    <IconFolderPlus className="size-4" />
                  </Button>
                </>
              }
            />
            <CollapsibleContent variant="navigation" inert={!projectsOpen}>
              {listedProjects.length > 0 ? (
                listedProjects.map((project) => (
                  <ProjectRow
                    key={project.id}
                    projectId={project.id}
                    projectName={project.name}
                    chats={byProject(project.id)}
                    expanded={expanded.has(project.id)}
                    activeSessionId={session.kind === 'chat' ? session.chatId : null}
                    onToggle={toggleProject}
                    onSelectSession={openSession}
                    onStartChat={startNew}
                    onDeleteProject={deleteProject}
                    onEditProject={editProject}
                    onArchiveChat={archiveChat}
                    onRenameChat={renameChat}
                    onTogglePin={toggleProjectPin}
                    isWaitingApproval={isWaitingApproval}
                    pinned={project.pinnedAt !== undefined}
                  />
                ))
              ) : (
                <EmptyHint text="暂无项目" />
              )}
            </CollapsibleContent>
          </Collapsible>

          {/* 最近分区：无归属且未置顶的会话（移动语义，置顶的不重复出现） */}
          <Collapsible render={<section className="mt-4" />} open={recentOpen} onOpenChange={setRecentOpen}>
            <SectionHeader
              title="最近"
              open={recentOpen}
              actions={
                <>
                  <Button variant="ghost" size="icon-xs" aria-label="更多">
                    <IconDots className="size-4" />
                  </Button>
                  {/* 最近无项目归属：同顶部"新聊天" = 无项目发起 */}
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="新建聊天"
                    onClick={() => startNew()}
                  >
                    <IconMessagePlus className="size-4" />
                  </Button>
                </>
              }
            />
            <CollapsibleContent variant="navigation" inert={!recentOpen}>
              {recent.length > 0 ? (
                recent.map((chat) => (
                  <ChatRow
                    key={chat.id}
                    chat={chat}
                    active={session.kind === 'chat' && session.chatId === chat.id}
                    indent={false}
                    onSelect={openSession}
                    onArchive={archiveChat}
                    onRename={renameChat}
                    onTogglePin={toggleChatPin}
                    waitingApproval={isWaitingApproval(chat.id)}
                  />
                ))
              ) : (
                <EmptyHint text="无聊天" />
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
      </div>

      {/* 创建项目（两步流）。创建成功 → 主体落该项目下的新会话（startNew 自带
          同项目空会话复用，信息区回显项目卡）+ 展开其分区 */}
      <ProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(projectId) => {
          setExpanded((prev) => new Set(prev).add(projectId))
          startNew(projectId)
        }}
      />

      {renamingChat !== undefined && (
        <RenameChatDialog key={renamingChat.id} chat={renamingChat} onClose={() => setRenameChatId(null)} />
      )}

      {removingProject !== undefined && (
        <RemoveProjectDialog key={removingProject.id} project={removingProject} onClose={() => setRemoveProjectId(null)} />
      )}

      {/* 编辑项目：与创建同一张表单（改名 + 目录增删，新加目录才走信任确认）。
          key = projectId 每次打开全新实例（预填即初值免重置）；项目被删
        （编辑中他人移除）则不渲染，弹窗自然消失 */}
      {editingProject !== undefined && (
        <ProjectDialog
          key={editingProject.id}
          open
          project={editingProject}
          onOpenChange={(next) => {
            if (!next) setEditProjectId(null)
          }}
        />
      )}
    </div>
  )
}
