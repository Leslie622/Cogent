/**
 * 桌面壳的展示桥（对话内 HTML 可视化）：preload 暴露的 `window.cogent.htmlRender` 的唯一出口。
 * 网络查看器没有 preload，这里返回 undefined —— 调用方只显示占位，不申请授权、不请求页面字节。
 */
import type { CogentApi } from '@shared/cogent-api'

export type HtmlRenderBridge = CogentApi['htmlRender']

export function htmlRenderBridge(): HtmlRenderBridge | undefined {
  const cogent = 'cogent' in window ? window.cogent : undefined
  return cogent === undefined ? undefined : cogent.htmlRender
}
