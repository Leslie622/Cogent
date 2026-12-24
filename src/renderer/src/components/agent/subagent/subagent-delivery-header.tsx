/**
 * 合成回合的子智能体交付通知头（Phase 2 / T3 Code 对齐）：
 * 在淡色底的「子智能体对话块」顶部平铺一行（不单独框出背景盒，也不跟当前时钟）：
 * 来源子智能体脸谱（多合一时叠放各自随机色脸谱）、任务标题与结算状态快照；
 * 目录内仍可定位时点击直达过程页，悬停与键盘聚焦用身份色深一档的底色（不压中性灰）。
 */
import { ChevronRightIcon } from 'lucide-react'
import { cn } from 'cn'
import { Hint } from '@/components/Hint'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import {
  SUBAGENT_TURN_HOVER,
  resolveTurnSubagent,
  subagentBadgeLabel,
  subagentFaceState,
  subagentStatusHint,
  subagentTitle
} from '@/lib/subagents'
import { useChatStore } from '@/stores/chat'
import { useWorkspaceStore } from '@/stores/workspace'
import type { SubagentState, SubagentTurnOrigin } from '@/env.d'

const EMPTY_SUBAGENTS: SubagentState[] = []

export function SubagentDeliveryHeader({ origin, sessionId }: { origin: SubagentTurnOrigin; sessionId?: string }) {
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
  const statusHint = subagentStatusHint(displayStatus)
  const isError = displayStatus === 'failed' || displayStatus === 'lost'
  const statusTone = isError ? 'text-destructive' : 'text-muted-foreground'
  // 标题是各子智能体的任务概要；目录里对不上记录时只剩模型面的名字可用
  const title = matched.length > 0 ? matched.map(subagentTitle).join('、') : origin.names.join('、') || '子智能体'
  const clickable = sessionId !== undefined && primarySubagent !== undefined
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
      <span className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground">{title}</span>
      <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
        {statusHint === undefined ? (
          <span className={statusTone}>{statusLabel}</span>
        ) : (
          <Hint tip={statusHint} side="bottom">
            <span className={statusTone}>{statusLabel}</span>
          </Hint>
        )}
        {clickable && (
          <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
        )}
      </span>
    </>
  )

  if (clickable) {
    return (
      <button
        type="button"
        data-subagent-delivery
        aria-label={`打开子智能体 ${title} 的过程页`}
        onClick={() => useWorkspaceStore.getState().openSubagent({ sessionId, subagentId: primarySubagent.id, title: subagentTitle(primarySubagent) })}
        className={cn(
          'group -mx-2 flex w-[calc(100%+1rem)] min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none transition-colors select-none',
          SUBAGENT_TURN_HOVER[color]
        )}
      >
        {body}
      </button>
    )
  }

  return (
    <div
      data-subagent-delivery
      className="flex w-full min-w-0 items-center gap-2.5 py-1.5 text-left select-none"
    >
      {body}
    </div>
  )
}
