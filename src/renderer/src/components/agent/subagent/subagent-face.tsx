/**
 * 子智能体脸谱（素材库 resources/design-assets/agent-faces，规格见其 README；子会话座）。
 * 三个指定子智能体在任何状态与设置页都用像素角色：运行时播放动图，其余状态用静帧并叠加
 * 结果徽标；其他类型走通用脸谱的眼睛和徽标。
 * 机身由 CSS 给：圆角 28% 的方块与八种身份色，所以每种状态只存一份 SVG。
 * 对话里的行、会话状态浮窗、标签页与过程页页头用实底档；设置页 40px 头像用浅底档（tinted：
 * 浅色机身、同色眼睛，眼睛以 waiting.svg 作 mask 呈现）。
 */
import { cn } from 'cn'
import { defaultAgentColor, SUBAGENT_FACE_INK, SUBAGENT_FACE_TILE, type SubagentFaceState } from '@/lib/subagents'
import type { AgentColor } from '@shared/renderer-contracts'
import buckleLoading from '../../../../../../resources/design-assets/agent-faces/mascots/buckle-loading.png?no-inline'
import buckleStill from '../../../../../../resources/design-assets/agent-faces/mascots/buckle-still.png?no-inline'
import paperLoading from '../../../../../../resources/design-assets/agent-faces/mascots/paper-loading.png?no-inline'
import paperStill from '../../../../../../resources/design-assets/agent-faces/mascots/paper-still.png?no-inline'
import whaleLoading from '../../../../../../resources/design-assets/agent-faces/mascots/whale-loading.png?no-inline'
import whaleStill from '../../../../../../resources/design-assets/agent-faces/mascots/whale-still.png?no-inline'

const assets = import.meta.glob<string>('../../../../../../resources/design-assets/agent-faces/*.svg', {
  eager: true, import: 'default', query: '?url&no-inline'
})
const overlay = (state: SubagentFaceState): string => assets[`../../../../../../resources/design-assets/agent-faces/${state}.svg`]

const mascots = new Map([
  ['bundled:spreadsheets:sheet-agent', { animated: paperLoading, still: paperStill }],
  ['general', { animated: buckleLoading, still: buckleStill }],
  ['explore', { animated: whaleLoading, still: whaleStill }]
])

const badge = (state: SubagentFaceState): string | undefined => {
  if (state !== 'completed' && state !== 'failed' && state !== 'stopped') return undefined
  return assets[`../../../../../../resources/design-assets/agent-faces/badge-${state}.svg`]
}

export function SubagentFace({
  state,
  color,
  name,
  tinted = false,
  className
}: {
  state: SubagentFaceState
  /** 身份色；缺省按定义名求值（内置探索青、通用蓝，其余按名字哈希） */
  color?: AgentColor
  /** 子智能体定义名（类型），用于匹配角色与缺省色 */
  name: string
  /** 浅底档：设置页头像 */
  tinted?: boolean
  /** 尺寸经类名给（缺省 size-5，即画布的 20px；等比缩放） */
  className?: string
}) {
  const mascot = mascots.get(name)
  if (mascot !== undefined) {
    const running = state === 'running'
    const badgeSrc = badge(state)
    return (
      <span aria-hidden="true" data-agent-face={state} className={cn('group/face relative inline-block size-5 shrink-0', className)}>
        {running ? (
          <picture className="absolute inset-0 block size-full">
            <source media="(prefers-reduced-motion: reduce)" srcSet={mascot.still} />
            <img src={mascot.animated} alt="" draggable={false} className="size-full select-none" />
          </picture>
        ) : (
          <>
            <img src={mascot.still} alt="" draggable={false} className="absolute inset-0 size-full select-none group-hover/face:hidden group-hover:hidden" />
            {/* 悬停头像或带 group 的父行时用动图替换静帧（不叠加，避免两帧错位成残影）；减少动态效果时动图回落静帧 */}
            <picture className="absolute inset-0 hidden size-full group-hover/face:block group-hover:block">
              <source media="(prefers-reduced-motion: reduce)" srcSet={mascot.still} />
              <img src={mascot.animated} alt="" draggable={false} className="size-full select-none" />
            </picture>
          </>
        )}
        {badgeSrc !== undefined && (
          <img src={badgeSrc} alt="" draggable={false} className="absolute inset-0 size-full select-none" />
        )}
      </span>
    )
  }

  const tone = color ?? defaultAgentColor(name)
  // 浅底档的眼睛：waiting.svg 当 mask，底色取身份色
  const eyes = `url("${overlay('waiting')}")`
  return (
    <span
      aria-hidden="true"
      data-agent-face={state}
      className={cn('relative inline-block size-5 shrink-0 overflow-hidden rounded-[28%]', tinted ? 'bg-accent-foreground/5' : SUBAGENT_FACE_TILE[tone], className)}
    >
      {tinted ? (
        <span className={cn('absolute inset-0', SUBAGENT_FACE_INK[tone])} style={{ maskImage: eyes, maskSize: '100% 100%', WebkitMaskImage: eyes, WebkitMaskSize: '100% 100%' }} />
      ) : (
        <img src={overlay(state)} alt="" draggable={false} className="absolute inset-0 size-full select-none" />
      )}
    </span>
  )
}
