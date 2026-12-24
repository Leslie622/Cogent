/**
 * 子智能体脸谱（素材库 resources/design-assets/agent-faces，规格见其 README；子会话座）。
 * 三个指定子智能体在运行时用像素角色，其他状态走通用脸谱的眼睛和徽标。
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

const loadingMascots = new Map([
  ['bundled:spreadsheets:sheet-agent', { animated: paperLoading, still: paperStill }],
  ['general', { animated: buckleLoading, still: buckleStill }],
  ['explore', { animated: whaleLoading, still: whaleStill }]
])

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
  const mascot = state === 'running' && !tinted ? loadingMascots.get(name) : undefined
  if (mascot !== undefined) {
    return (
      <picture aria-hidden="true" data-agent-face={state} className={cn('relative inline-block size-5 shrink-0', className)}>
        <source media="(prefers-reduced-motion: reduce)" srcSet={mascot.still} />
        <img src={mascot.animated} alt="" draggable={false} className="absolute inset-0 size-full select-none" />
      </picture>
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
