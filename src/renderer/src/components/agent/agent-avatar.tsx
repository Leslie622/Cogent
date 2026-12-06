/** 子智能体定义头像：同能力列表的 40px 槽位，颜色来自定义；无声明时内置探索用青色、其余蓝色。 */
import { IconRobot } from '@tabler/icons-react'
import { SUBAGENT_COLOR_TEXT } from '@/lib/subagents'
import type { AgentColor } from '@shared/renderer-contracts'

export function AgentAvatar({ name, color }: { name: string; color?: AgentColor }) {
  return <span aria-hidden="true" data-agent-avatar={name} className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent-foreground/5">
    <IconRobot className={`size-6 ${SUBAGENT_COLOR_TEXT[color ?? (name === 'explore' ? 'cyan' : 'blue')]}`} stroke={1.75} />
  </span>
}
