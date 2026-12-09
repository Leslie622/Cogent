/**
 * 使用热力图色阶图例（悬停浮卡见 charts/hover-portal）。
 */
import { heatCellColor } from './usage-view'

export function HeatLegend({ className }: { className?: string }) {
  return (
    <div className={`flex items-center gap-1.5 text-xs leading-none text-muted-foreground ${className ?? ''}`}>
      <span>少</span>
      <span className="flex items-center gap-0.5">
        {[0, 1, 2, 3, 4].map((tier) => (
          <span key={tier} className="size-2.5 rounded-[2px]" style={{ background: heatCellColor(tier) }} />
        ))}
      </span>
      <span>多</span>
    </div>
  )
}
