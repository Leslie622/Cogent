/** 上下文 7 类的显示名与配色（与 styles/tokens.css 的 --chart-1…7 一一对应）。 */
import type { ContextPartKind } from '@/env.d'

export const CONTEXT_KINDS: readonly ContextPartKind[] = ['system', 'tools', 'skills', 'memory', 'files', 'results', 'chat']

export const CONTEXT_KIND_LABEL: Record<ContextPartKind, string> = {
  system: '系统提示词',
  tools: '工具',
  skills: '技能',
  memory: '记忆',
  files: '文件',
  results: '工具结果',
  chat: '会话内容'
}

/** Tailwind 背景类（构成条、图例点） */
export const CONTEXT_KIND_BG: Record<ContextPartKind, string> = {
  system: 'bg-chart-1',
  tools: 'bg-chart-2',
  skills: 'bg-chart-3',
  memory: 'bg-chart-4',
  files: 'bg-chart-5',
  results: 'bg-chart-6',
  chat: 'bg-chart-7'
}

/** CSS 变量（瓦片底色 / 文字混色用 inline style） */
export const CONTEXT_KIND_VAR: Record<ContextPartKind, string> = {
  system: 'var(--chart-1)',
  tools: 'var(--chart-2)',
  skills: 'var(--chart-3)',
  memory: 'var(--chart-4)',
  files: 'var(--chart-5)',
  results: 'var(--chart-6)',
  chat: 'var(--chart-7)'
}

export const CONTEXT_KIND_ORDER: Record<ContextPartKind, number> = {
  system: 0,
  tools: 1,
  skills: 2,
  memory: 3,
  files: 4,
  results: 5,
  chat: 6
}
