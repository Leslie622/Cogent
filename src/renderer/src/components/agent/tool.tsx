/**
 * 工具调用卡 —— shadcn AI Elements Tool pattern 官方配方落地
 * （https://ui.shadcn.com/docs/ai-elements/base/tool：Tool = Trace + TraceCollapsible
 *  + CodeBlock 的组合件，官方即"装原语照配方组合"，无独立可 add 的组件）。
 * 头行结构（docs/模块/消息呈现.md，zcode ToolLayout 同构）：
 * 图标 + 类别词（tool-display）+ 主文案（summary 剥壳 / MCP server.tool）
 * + diff 计数尾标 + 状态词 —— 状态语义全在词上，不再整行变色。
 * 失败 = 行尾「执行失败」点状下划线，hover 出 Tooltip 看原因（含复制），
 * 折叠体仍是全量输出（手动展开，default 变体）。
 * 运行中：图标静态 + 类别词扫光（zcode 定调：旋转图标长期占用渲染资源）。
 * bash 的流式尾部快照收进折叠体：运行中默认仍是单行头行，用户主动展开才看输出，
 * 不再在头行下挂持续变化的进度行 / 扫光细条（避免行高跟着输出跳动）。
 */
import { useEffect, useRef, useState } from 'react'
import { DEEPSEEK_SEARCH_PROVIDER_ID } from '@shared/models/hosted-search'
import type { McpToolPresentation } from '@shared/mcp'
import { webStatusLabel, type WebToolResult } from '../../../../protocol'
import {
  CircleHelpIcon,
  GlobeIcon,
  KeyRoundIcon,
  FileDiffIcon,
  BanIcon,
  FileTextIcon,
  FolderSearchIcon,
  ListChecksIcon,
  ListIcon,
  SearchIcon,
  SendIcon,
  TimerIcon,
  TerminalIcon,
  WandSparklesIcon,
  WrenchIcon,
} from 'lucide-react'
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/agent/trace'
import { CodeBlock, CodeBlockContent } from '@/components/agent/code-block'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAppearanceStore } from '@/stores/appearance'
import { ApprovalMark, type ApprovalStatus } from '@/components/agent/approval-mark'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { askUserSummary, diffCount, mcpDisplayName, parseToolSummary, toolKindLabel, type ToolDisplayStatus } from './tool-display'

export type ToolStatus = ToolDisplayStatus

/** 工具名 → 图标（官方配方：TraceIcon 放工具自身的图标，状态走类别词扫光/状态词） */
const TOOL_ICON: Record<string, React.ReactNode> = {
  read: <FileTextIcon />,
  read_attachment: <FileTextIcon />,
  skill: <WandSparklesIcon />,
  tool_search: <SearchIcon />,
  glob: <FolderSearchIcon />,
  find: <FolderSearchIcon />,
  grep: <SearchIcon />,
  ls: <FolderSearchIcon />,
  write: <WrenchIcon />,
  edit: <FileDiffIcon />,
  ask_user: <CircleHelpIcon />,
  request_secret: <KeyRoundIcon />,
  todo_write: <ListChecksIcon />,
  bash: <TerminalIcon />,
  powershell: <TerminalIcon />,
  // 没绑到子会话记录的 subagent 调用才走通用卡（绑上的显示成子智能体行）：图标同用脸谱
  subagent: <SubagentFace state="waiting" name="general" className="size-4" />,
  send_message: <SendIcon />,
  list_agents: <ListIcon />,
  wait_agent: <TimerIcon />,
  interrupt_agent: <BanIcon />,
  web_fetch: <GlobeIcon />,
  web_search: <SearchIcon />
}

function safeExternalUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}

function searchCountSummary(webResult: WebToolResult): string {
  const parts: string[] = []
  if (webResult.queryCount !== undefined) {
    parts.push(`查询 ${webResult.executedQueries ?? webResult.queryCount}/${webResult.queryCount} 条`)
  }
  if (webResult.serverSearchCount !== undefined) {
    parts.push(
      webResult.serverSearchCountMissing !== undefined && webResult.serverSearchCountMissing > 0
        ? `服务端搜索尝试 ${webResult.serverSearchCount} 次（另有 ${webResult.serverSearchCountMissing} 条查询未回报）`
        : `服务端搜索尝试 ${webResult.serverSearchCount} 次`
    )
  } else if (webResult.serverSearchCountMissing !== undefined && webResult.serverSearchCountMissing > 0) {
    parts.push(`服务端搜索尝试次数未知（${webResult.serverSearchCountMissing} 条查询未回报）`)
  }
  if (webResult.serverSearchSuccessCount !== undefined) {
    parts.push(
      webResult.serverSearchSuccessCountMissing !== undefined && webResult.serverSearchSuccessCountMissing > 0
        ? `有效结果请求 ${webResult.serverSearchSuccessCount} 次（另有 ${webResult.serverSearchSuccessCountMissing} 条查询未回报）`
        : `有效结果请求 ${webResult.serverSearchSuccessCount} 次`
    )
  }
  if (webResult.unexecutedCount !== undefined && webResult.unexecutedCount > 0) {
    parts.push(`未执行 ${webResult.unexecutedCount} 条`)
  }
  return parts.join(' · ')
}

function WebResultBlock({ webResult }: { webResult: WebToolResult }) {
  const safeSources = (webResult.sources ?? [])
    .map((source) => ({ ...source, href: safeExternalUrl(source.url) }))
    .filter((source): source is { url: string; title?: string; href: string } => source.href !== undefined)
  const localScope = webResult.scope === 'private' || webResult.scope === 'loopback'
  const countLine = webResult.kind === 'search' ? searchCountSummary(webResult) : ''
  return (
    <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs text-muted-foreground">
      {webResult.reason !== undefined && webResult.reason !== '' && (
        <div className="break-words text-foreground/90">{webResult.reason}</div>
      )}
      {localScope && (
        <div>内网或本机正文可能随会话发送给当前模型。</div>
      )}
      {webResult.provider === DEEPSEEK_SEARCH_PROVIDER_ID && <div>DeepSeek 官方托管搜索</div>}
      {countLine !== '' && <div>{countLine}</div>}
      {(webResult.sourceTruncated || webResult.inlineTruncated) && (
        <div>
          {webResult.sourceTruncated
            ? (webResult.kind === 'search' ? '搜索结果已按上限截断或仅部分完成。' : 'HTML 输入超过转换上限已截断。')
            : ''}
          {webResult.inlineTruncated
            ? (webResult.spilled ? ' 正文已截断内联，完整提取文本已转存供模型分页读取。' : ' 正文已截断内联（未落盘全文）。')
            : ''}
        </div>
      )}
      {safeSources.length > 0 && (
        <div className="space-y-1">
          {safeSources.map((source, index) => (
            <div key={`${source.href}-${index}`} className="truncate">
              <a
                href={source.href}
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono text-foreground/90 underline decoration-border underline-offset-2 hover:text-foreground"
              >
                {source.title ? `${source.title} · ${source.href}` : source.href}
              </a>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** skill 工具专属展开体：顶栏展示「技能 [name]」徽章，下方保留换行展示 `<skill_content>` */
function SkillBlock({ name, content }: { name: string; content: string }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border/70 bg-card/60">
      <div className="flex items-center gap-2 border-b border-border/50 px-3 py-2 text-xs">
        <span className="text-muted-foreground">技能</span>
        {name !== '' && (
          <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-foreground">
            {name}
          </span>
        )}
      </div>
      <div className="scroll-fade-xy scroll-fade-edges code-typography max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-foreground/90">
        {content}
      </div>
    </div>
  )
}

/** edit 的展示 diff 行染色：+ 增 / - 删 / 其余（行号上下文）灰 */
function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split('\n')
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-64 font-mono">
        {lines.map((line, i) => (
          <div
            key={i}
            className={
              line.startsWith('+')
                ? 'text-emerald-600 dark:text-emerald-400'
                : line.startsWith('-')
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-muted-foreground'
            }
          >
            {line === '' ? '\u00A0' : line}
          </div>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

/** 失败状态词：点状下划线 + Tooltip（原因 + 复制）。无原因（result 缺失）
 *  时退化为纯文字 —— 悬停目标只属于有详情可看的场合 */
function ErrorStatus({ message }: { message?: string }) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current) }, [])
  if (message === undefined || message === '') {
    return <TraceDescription>执行失败</TraceDescription>
  }
  return (
    /* delay 与 Hint 同口径（400ms）：消息流快速划过时不闪气泡 */
    <TooltipProvider delay={400}>
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="shrink-0 cursor-help whitespace-nowrap text-xs text-muted-foreground/70 underline decoration-dotted underline-offset-2" />
          }
        >
          执行失败
        </TooltipTrigger>
        <TooltipContent align="start" className="max-w-[min(24rem,calc(100vw-2rem))]">
          <div className="flex max-w-[min(24rem,calc(100vw-2rem))] items-start gap-2">
            <span className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap break-words">
              {message}
            </span>
            <Button
              variant="ghost"
              size="xs"
              className="h-6 shrink-0 px-2 text-background/70 hover:bg-background/10 hover:text-background"
              aria-label="复制失败原因"
              onClick={() => {
                void navigator.clipboard.writeText(message).then(() => {
                  setCopied(true)
                  if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
                  copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
                }).catch((error: unknown) => {
                  console.error('复制失败原因失败', error)
                })
              }}
            >
              <span className="text-xs">{copied ? '已复制' : '复制'}</span>
            </Button>
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function ToolCard({
  name,
  summary,
  status,
  mcpResult,
  webResult,
  result,
  progress,
  diff,
  approval
}: {
  /** 工具名（read/glob/grep/write/edit/bash…，图标与类别词映射键） */
  name: string
  /** 参数一行摘要（引擎生成 `read(src/index.ts)` 形态），剥壳出主文案 */
  summary: string
  status: ToolStatus
  /** 结果一行摘要（截断；错误时为失败原因 —— Tooltip 内容源） */
  result?: string
  mcpResult?: McpToolPresentation
  webResult?: WebToolResult
  /** 执行中的流式尾部快照（bash；终态由 result 接管） */
  progress?: string
  /** edit 的展示 diff（带行号 +-/ 上下文） */
  diff?: string
  /** 人工裁决痕迹按 callId 关联；与工具执行状态独立。 */
  approval?: ApprovalStatus
}) {
  // 开合只在"有输出可看"时有意义；运行中/拒绝是单行（官方同款），
  // 折叠状态留给完成/失败态
  const [open, setOpen] = useState(false)
  const showDetails = useAppearanceStore((state) => state.outputVerbosity === 'high')
  const toolIcon = TOOL_ICON[name] ?? <WrenchIcon />
  const kindLabel = toolKindLabel(name)
  // 主文案：MCP 显示 server · tool；详细档另保留核心参数摘要。
  // （参数是 questions 数组，裸剥壳会给用户看原始 JSON），其余剥 summary 壳
  const primary =
    mcpDisplayName(name) ?? (showDetails
      ? (name === 'ask_user' ? askUserSummary(summary) : parseToolSummary(name, summary))
      : name)
  const counts = showDetails && diff !== undefined ? diffCount(diff) : undefined

  const webLocalScope = webResult !== undefined
    && (webResult.scope === 'private' || webResult.scope === 'loopback')
    && webResult.status !== 'error'
    && webResult.status !== 'blocked'
  const webCompactReason = !showDetails && (webResult?.status === 'blocked' || webResult?.status === 'error')
    ? webResult.reason
    : undefined

  /** 头行（icon + 类别词 + 主文案 + 尾标）；running 的扫光由 TraceLine
   *  data-status=running 对 trace-title 的 shimmer 带出（类别词即标题） */
  const line = (
    <TraceLine status={status === 'running' ? 'running' : status === 'blocked' ? 'pending' : undefined}>
      <TraceIcon>{toolIcon}</TraceIcon>
      <TraceTitle className="shrink-0">{kindLabel}</TraceTitle>
      {primary !== '' && (
        <span className="min-w-0 truncate font-mono text-xs">{primary}</span>
      )}
      {showDetails && name.startsWith('mcp__') && parseToolSummary(name, summary) !== '' && (
        <span className="min-w-0 truncate text-xs text-muted-foreground">{parseToolSummary(name, summary)}</span>
      )}
      {counts !== undefined && (
        <span className="shrink-0 font-mono text-xs tabular-nums">
          <span className="text-emerald-600 dark:text-emerald-400">+{counts.added}</span>{' '}
          <span className="text-red-600 dark:text-red-400">-{counts.removed}</span>
        </span>
      )}
      {approval !== undefined && <ApprovalMark status={approval} />}
      {webResult !== undefined && webResult.status !== 'error' && (
        <TraceDescription className="shrink-0">{webStatusLabel(webResult)}</TraceDescription>
      )}
      {status === 'error' && webResult?.status !== 'blocked' && <ErrorStatus message={showDetails ? result : undefined} />}
      {webCompactReason !== undefined && webCompactReason !== '' && (
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={webCompactReason}>
          {webCompactReason}
        </span>
      )}
      {!showDetails && webLocalScope && (
        <TraceDescription className="shrink-0">内网/本机 · 可能发给模型</TraceDescription>
      )}
      {status === 'blocked' && <TraceDescription>已拒绝</TraceDescription>}
    </TraceLine>
  )

  // 简洁档不挂载具体内容及展开入口；只改变显示，不丢弃工具记录。
  if (!showDetails) return <div>{line}</div>

  if (status === 'blocked') {
    // 拒绝：置灰单行，不提供展开体
    return <div>{line}</div>
  }

  if (status === 'running') {
    // 运行中终端只保留头行；流式尾部快照收进默认关闭的折叠体，用户主动展开才看输出。
    // 不挂定高直播窗/扫光细条 —— 输出每 100ms 变化，行高跟着跳会带着下方内容来回抖。
    if (progress === undefined || progress === '') return <div>{line}</div>
    return (
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <CodeBlock size="sm">
            <CodeBlockContent wrap className="max-h-64">{progress}</CodeBlockContent>
          </CodeBlock>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    )
  }

  const hasResult = result !== undefined && result !== ''
  const hasDiff = diff !== undefined && diff !== ''
  if (!hasResult && !hasDiff && mcpResult === undefined && webResult === undefined) return <div>{line}</div>
  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
          {/* diff 块在前（edit 的"改了什么"是主内容），结果摘要在后；
              失败原因已由行尾 Tooltip 承担，CodeBlock 统一 default 变体不再红 */}
          {hasDiff && <DiffBlock diff={diff} />}
          {webResult !== undefined && <WebResultBlock webResult={webResult} />}
          {mcpResult?.structuredContent !== undefined && <CodeBlock size="sm"><CodeBlockContent wrap className="max-h-64">{JSON.stringify(mcpResult.structuredContent, null, 2)}</CodeBlockContent></CodeBlock>}
          {mcpResult?.images?.map((image, index) => <img key={index} alt={`MCP 返回的图片 ${index + 1}`} src={`data:${image.mimeType};base64,${image.data}`} className="max-h-80 max-w-full rounded-lg border object-contain" />)}
          {mcpResult?.resourceLinks?.map((resource) => <div key={resource.uri} className="rounded-lg border p-3 text-sm"><div>{resource.name}</div><div className="break-all text-xs text-muted-foreground">{resource.uri}</div>{resource.description && <p className="text-xs">{resource.description}</p>}</div>)}
          {hasResult && (
            name === 'skill' && status !== 'error' ? (
              <SkillBlock name={primary} content={result} />
            ) : (
              <CodeBlock size="sm">
                <CodeBlockContent wrap className="max-h-64">
                  {result}
                </CodeBlockContent>
              </CodeBlock>
            )
          )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}
