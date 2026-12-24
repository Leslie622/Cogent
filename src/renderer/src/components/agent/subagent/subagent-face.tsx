/**
 * 子智能体脸谱（素材库 resources/design-assets/agent-faces，规格见其 README；子会话座）：身份色机身
 * 加一对眼睛，状态只换眼睛与右下角的徽标——完成态是白底绿勾。五枚状态叠加层是本项目原创的 SVG，
 * 随包离线加载（生成器是唯一生成源，修改造型先改 scripts/maint/generate-agent-faces.mjs）。
 * 机身由 CSS 给：圆角 28% 的方块与八种身份色，所以每种状态只存一份 SVG。
 * 对话里的行、会话状态浮窗、标签页与过程页页头用实底档；设置页 40px 头像用浅底档（tinted：
 * 浅色机身、同色眼睛，眼睛以 waiting.svg 作 mask 呈现）。
 */
import { cn } from 'cn'
import { defaultAgentColor, SUBAGENT_FACE_INK, SUBAGENT_FACE_TILE, type SubagentFaceState } from '@/lib/subagents'
import type { AgentColor } from '@shared/renderer-contracts'

const assets = import.meta.glob<string>('../../../../../../resources/design-assets/agent-faces/*.svg', {
  eager: true, import: 'default', query: '?url&no-inline'
})
const overlay = (state: SubagentFaceState): string => assets[`../../../../../../resources/design-assets/agent-faces/${state}.svg`]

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
  /** 缺省色求值用的定义名（类型） */
  name: string
  /** 浅底档：设置页头像 */
  tinted?: boolean
  /** 尺寸经类名给（缺省 size-5，即画布的 20px；等比缩放） */
  className?: string
}) {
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
