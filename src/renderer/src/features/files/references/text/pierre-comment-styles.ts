/** 对齐 T3 Code 的 Pierre Diffs 样式覆盖：行号旁 + 不遮挡代码、柔和蓝底选中与引用高亮、横向滚动时评论框锁死视口宽度。 */
export function pierreCommentUnsafeCss(extra = ''): string {
  return `
:host { --diffs-gap-block: 0px; }
/* 修复 @pierre/diffs 默认 margin-right: calc(1ch - 1lh) 让 + 钮压住代码首字符的问题。 */
[data-gutter-utility-slot] {
  align-items: center;
  padding-right: 2px;
}
[data-utility-button] {
  margin-right: 0 !important;
  width: 18px !important;
  height: 18px !important;
  border-radius: 5px !important;
  background-color: var(--diffs-modified-base) !important;
  color: #fff !important;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
}
[data-utility-button]:hover {
  filter: brightness(1.08);
}
/* 横向滚动模式下将行内评论框锁在当前可见宽度内，防止取消/引用/评论按钮被裁到右侧视口外。 */
[data-overflow="scroll"] [data-annotation-content] {
  position: sticky !important;
  left: var(--diffs-column-number-width, 0px) !important;
  width: calc(var(--cogent-annotation-max-width, 100vw) - var(--diffs-column-number-width, 0px)) !important;
  max-width: calc(var(--cogent-annotation-max-width, 100vw) - var(--diffs-column-number-width, 0px)) !important;
  box-sizing: border-box !important;
}
[data-annotation-content] {
  box-sizing: border-box;
  max-width: 100%;
}
/* 柔和蓝底 + 左侧 3px 指示条（替换系统高亮反色）。 */
:is([data-line], [data-line-annotation], [data-no-newline])[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(in lab, var(--diffs-bg) 86%, var(--diffs-modified-base)),
    color-mix(in lab, var(--diffs-bg) 78%, var(--diffs-modified-base))
  ) !important;
}
:is([data-gutter-buffer], [data-column-number])[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(in lab, var(--diffs-bg) 89%, var(--diffs-modified-base)),
    color-mix(in lab, var(--diffs-bg) 82%, var(--diffs-modified-base))
  ) !important;
}
:is([data-column-number], [data-gutter-buffer="annotation"])[data-selected-line] {
  position: relative;
}
:is([data-column-number], [data-gutter-buffer="annotation"])[data-selected-line]::before {
  position: absolute !important;
  inset-block: 0 !important;
  inset-inline-start: 0 !important;
  width: 3px !important;
  content: "" !important;
  background-color: var(--diffs-modified-base) !important;
}
[data-cogent-diff-reference] {
  --diffs-line-bg: light-dark(
    color-mix(in lab, var(--diffs-bg) 82%, var(--diffs-modified-base)),
    color-mix(in lab, var(--diffs-bg) 72%, var(--diffs-modified-base))
  ) !important;
  box-shadow: inset 3px 0 0 var(--diffs-modified-base);
}
${extra}
`
}
