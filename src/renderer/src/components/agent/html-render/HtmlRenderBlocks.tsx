/**
 * 一个回合里的全部可视化块（对话内 HTML 可视化）：由 html_render 的成功工具结果派生，按调用顺序排列，
 * 排在最终答复之前——工具并发完成的先后不改变这里的次序。块不进过程折叠（RunTrace）。
 *
 * TurnGroup 的直播与终态两个相位把它放在片段的同一位置：换相时是同一批实例，页面不重载。
 * 工具失败没有引用，过程里只有真实的失败原因；旧转录没有这个字段，照旧不显示。
 */
import { memo } from 'react'
import { RenderErrorBoundary } from '@/components/RenderErrorBoundary'
import type { ToolItem } from '@/stores/chat'
import { HtmlRenderBlock } from './HtmlRenderBlock'

function HtmlRenderBlocksImpl({ items, sessionId }: { items: ToolItem[]; sessionId?: string }) {
  return items.map((item) => {
    const reference = item.htmlRender
    // 呈现失败按块收口：一块出错不拖走整段对话
    return reference === undefined ? null : (
      <RenderErrorBoundary key={reference.renderId} label="可视化" resetKey={reference.sha256}>
        <HtmlRenderBlock reference={reference} sessionId={sessionId} />
      </RenderErrorBoundary>
    )
  })
}

/** 按项引用比较：流式期间回合反复重渲染，已发布的块不跟着重渲染。 */
export const HtmlRenderBlocks = memo(
  HtmlRenderBlocksImpl,
  (prev, next) =>
    prev.sessionId === next.sessionId &&
    prev.items.length === next.items.length &&
    prev.items.every((item, index) => item === next.items[index])
)
