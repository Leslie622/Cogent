/**
 * 合成回合的子智能体交付通知头（Phase 2 / T3 Code 对齐）：
 * 在最淡底色的「子智能体对话块」顶部平铺呈现（不单独框出深色背景盒，也不跟当前时钟）：
 * 来源子智能体脸谱（多合一时叠放各自随机色脸谱）、名称、结果一行预览与状态快照；
 * 目录内仍可定位时点击直达过程页。
 */
import { ChevronRightIcon } from 'lucide-react'
import { cn } from 'cn'
import { SubagentFace } from '@/components/agent/subagent-face'
import { resolveTurnSubagent, subagentBadgeLabel, subagentFaceState } from '@/lib/subagents'
import { useChatStore } from '@/stores/chat'
import { useWorkspaceStore } from '@/stores/workspace'
import type { SubagentState, SubagentTurnOrigin } from '@/env.d'

const EMPTY_SUBAGENTS: SubagentState[] = []

export function SubagentDeliveryHeader({
  origin,
  sessionId,
  fallbackSummary
}: {
  origin: SubagentTurnOrigin
  sessionId?: string
  fallbackSummary?: string
}) {
  const subagents = useChatStore((s) => (sessionId === undefined ? EMPTY_SUBAGENTS : s.bySession[sessionId]?.subagents ?? EMPTY_SUBAGENTS))
  const { subagent: primarySubagent, matched, color } = resolveTurnSubagent(origin, subagents)

  const displayStatus = origin.status ?? primarySubagent?.status ?? 'completed'
  const faceStateFor = (item?: SubagentState) =>
    item !== undefined && origin.status === undefined
      ? subagentFaceState(item)
      : subagentFaceState({
          status: displayStatus,
          waitingFor: displayStatus === 'running' ? item?.waitingFor : undefined
        })
  const statusLabel = subagentBadgeLabel(displayStatus)
  const title = origin.names.length <= 1 ? (origin.names[0] ?? '子智能体') : origin.names.join('、')
  const preview = origin.summary ?? primarySubagent?.description ?? fallbackSummary ?? '已交付执行结果'
  const clickable = sessionId !== undefined && primarySubagent !== undefined
  const isError = displayStatus === 'failed' || displayStatus === 'lost'
  const faces = matched.length > 1 ? matched.slice(0, 3) : [primarySubagent]

  const body = (
    <>
      {faces.length > 1 ? (
        <div className="flex shrink-0 items-center -space-x-1.5" aria-hidden="true">
          {faces.map((item, index) => (
            <span key={item?.id ?? index} className="inline-flex rounded-full ring-2 ring-background">
              <SubagentFace
                state={faceStateFor(item)}
                color={item?.color}
                name={item?.type ?? 'general'}
                className="size-5"
              />
            </span>
          ))}
        </div>
      ) : (
        <SubagentFace
          state={faceStateFor(primarySubagent)}
          color={color}
          name={primarySubagent?.type ?? 'general'}
          className="size-6 shrink-0"
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
        <div className="truncate text-sm font-medium text-foreground">{title}</div>
        {preview !== '' && (
          <div className="truncate text-xs text-muted-foreground">{preview}</div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
        <span className={cn(isError ? 'text-destructive' : 'text-muted-foreground')}>{statusLabel}</span>
        {clickable && (
          <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
        )}
      </div>
    </>
  )

  if (clickable) {
    return (
      <button
        type="button"
        data-subagent-delivery
        aria-label={`打开子智能体 ${primarySubagent.name} 的过程页`}
        onClick={() => useWorkspaceStore.getState().openSubagent({ sessionId, subagentId: primarySubagent.id, title: primarySubagent.name })}
        className="group -mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-1.5 py-1 text-left outline-none transition-colors select-none hover:bg-foreground/[0.03]"
      >
        {body}
      </button>
    )
  }

  return (
    <div
      data-subagent-delivery
      className="flex w-full min-w-0 items-center gap-2.5 py-1 text-left select-none"
    >
      {body}
    </div>
  )
}
