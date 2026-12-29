/**
 * 观测条目的呈现映射：kind → 图标 / 层（过滤分组）/ 一句话学习注释。
 * 时间线（行图标 + 过滤）与详情面板（类型徽标 + "这是什么"注释）共用，
 * 改呈现只动这里。层色只用于装饰点（背景色），文字仍实色 token（AGENTS 方针 3）。
 */
import type { ComponentType } from 'react'
import {
  IconApi,
  IconArrowsExchange,
  IconBook,
  IconCircleCheck,
  IconCircleX,
  IconFileText,
  IconPlayerPlay,
  IconPlayerStop,
  IconPlayerTrackNext,
  IconPrompt,
  IconShield,
  IconShieldCheck,
  IconTool,
  IconWaveSine,
} from '@tabler/icons-react'
import type { InspectEntryKind, InspectEntrySummary } from '@/env.d'
import type { ConsoleLayer } from '@/stores/console'

interface KindPresentation {
  icon: ComponentType<{ className?: string }>
  /** 层归属（过滤开关）+ 层色（装饰点背景类） */
  layer: ConsoleLayer
  /** 详情面板的类型徽标文案 */
  label: string
  /** 学习注释：这条记录在引擎里对应发生了什么（详情面板顶部） */
  explain: string
}

export const LAYERS: Array<{ id: ConsoleLayer; label: string; dot: string }> = [
  { id: 'api', label: '接口', dot: 'bg-blue-500' },
  { id: 'engine', label: '引擎', dot: 'bg-emerald-600' },
  { id: 'tool', label: '工具', dot: 'bg-amber-500' },
  { id: 'session', label: '会话', dot: 'bg-foreground' },
]

/** 层 → 装饰点色类（LAYERS 全集查找；缺项回退黑点属编码错误，不该发生） */
export function layerDot(layer: ConsoleLayer): string {
  return LAYERS.find((l) => l.id === layer)?.dot ?? 'bg-foreground'
}

export const KINDS: Record<InspectEntryKind, KindPresentation> = {
  'title.started': {
    icon: IconPrompt, layer: 'api', label: '标题 · 独立请求',
    explain: '首条真实输入触发的后台标题请求，与聊天上下文隔离；请求标识和所属 Run 在启动时冻结。',
  },
  'title.finished': {
    icon: IconFileText, layer: 'api', label: '标题 · 辅助结果',
    explain: '标题生成、保存或取消的结果。辅助用量单独记账，不增加聊天消息用量；缺少定价的自定义模型成本显示未知。',
  },
  'retry.state': {
    icon: IconArrowsExchange, layer: 'engine', label: '引擎 · 重试统计',
    explain: '脱敏记录对话、子会话或压缩的重试次数、计划与实际等待、是否部分输出后重试、压缩回退及最终结果；不含响应头、错误体原文与工具输入。',
  },
  'run.started': {
    icon: IconPlayerTrackNext,
    layer: 'session',
    label: '会话 · run 开始',
    explain: '你在主窗口发了一条消息（agent.submit 被受理）。一个 run = 一次完整的提问到收尾，下面的一切都发生在它内部。',
  },
  'run.completed': {
    icon: IconCircleCheck,
    layer: 'session',
    label: '会话 · run 完成',
    explain: '引擎循环收尾：最终回复已经过 run.completed 事件送回聊天界面。此处复用同 run 最后一轮的终态消息展示完整回复；记录信息是本次运行各轮次的总账（tokens/成本/耗时）。',
  },
  'run.configured': {
    icon: IconTool,
    layer: 'session',
    label: '会话 · 生效配置',
    explain: '模型与思考档位已应用；这里记录实际生效的力度，受理时的请求力度保留在 run 开始条目。',
  },
  'run.failed': {
    icon: IconCircleX,
    layer: 'session',
    label: '会话 · run 失败',
    explain: 'run 异常收尾（接口报错 / 主动停止）。pi 的失败语义：半截回复保留进转录，错误文案经 run.failed 送回 UI。',
  },
  'system.prompt': {
    icon: IconPrompt,
    layer: 'engine',
    label: '提示词 · 系统提示词',
    explain: '本轮实际生效的系统提示词：基础人设 + 工作区声明 + 环境块 + 各根目录 AGENTS.md 拼装的结果（引擎 buildSystemPrompt 组装）。',
  },
  'turn.started': {
    icon: IconPlayerPlay,
    layer: 'engine',
    label: '引擎 · turn 开始',
    explain: 'pi Agent 循环的一轮开始。一轮 = 一次完整的厂商请求 + （若模型要求）工具执行；带工具的对话一个 run 会有多轮。',
  },
  'turn.completed': {
    icon: IconPlayerStop,
    layer: 'engine',
    label: '引擎 · turn 结束',
    explain: '本轮收尾。详情是 pi 归一化后的 assistant 终态消息（与 api.stream 的原始分片对照着看，就是"归一化前 vs 后"）。',
  },
  'api.request': {
    icon: IconApi,
    layer: 'api',
    label: '接口 · 请求',
    explain: 'pi onPayload 在 SDK 发送前提供的请求观测。较大二进制可投影为 SHA-256 引用，真实请求不变；完整诊断同时包含引用字节。POST 是展示标签；未采集实际 HTTP 方法、URL、请求头、SDK 重试或最终线上字节，不能当作完整网络抓包。超过采集上限的 JSON 会带截断标记。',
  },
  'context.edited': {
    icon: IconFileText,
    layer: 'engine',
    label: '引擎 · 上下文替换',
    explain: '文字裁剪与已被新版本审阅替代的生成页图在同一有效投影上合成替换。前缀变化可能导致冷重算；字节与token估算不是性能收益，须对照后续请求缓存命中及耗时。',
  },
  'api.response': {
    icon: IconArrowsExchange,
    layer: 'api',
    label: '接口 · 响应头',
    explain: '厂商响应头到达（响应体尚未开始消费，pi onResponse 截获）。状态码与请求 id 在这里。',
  },
  'api.stream': {
    icon: IconWaveSine,
    layer: 'api',
    label: '接口 · SSE 流',
    explain: 'pi onProviderStreamEvent 提供的已解析厂商事件，在 pi 消息归一化之前采集，轮次或 run 收尾时汇总为每行一条 JSON。它不保留线上 SSE 帧的原始字节、帧头或逐片时间戳；首块延迟指首个可观察事件，不等同于首个正文 token 延迟。',
  },
  'tool.started': {
    icon: IconTool,
    layer: 'tool',
    label: '工具 · 开始',
    explain: '引擎开始执行模型要求的工具调用。详情是模型给出的调用参数（模型"想做什么"的结构化表达）。',
  },
  'tool.completed': {
    icon: IconFileText,
    layer: 'tool',
    label: '工具 · 完成',
    explain: '工具执行收尾，结果将作为下一轮请求的上下文发回模型（工具循环的闭环）。',
  },
  'tool.progress': {
    icon: IconWaveSine,
    layer: 'tool',
    label: '工具 · 进度',
    explain: '工具仍在执行，记录本次调用报告的阶段与进展。',
  },
  'approval.asked': {
    icon: IconShield,
    layer: 'tool',
    label: '审批 · 询问',
    explain: '工具调用被审批链拦下并弹面板等你裁决（ask 路径专属）。此刻引擎循环挂起 —— 模型的这次"想动手"停在这里，直到你允许、拒绝或点停止。',
  },
  'approval.decided': {
    icon: IconShieldCheck,
    layer: 'tool',
    label: '审批 · 裁决',
    explain: '审批判定落地：可能是档位/计划开关/工作区规则的自动裁决（放行也留痕），也可能是你对面板的点击，或停止/收尾的中止。read 类不经审批域，不产生审批条目。',
  },
  'mcpApps.opened': { icon: IconTool, layer: 'tool', label: '面板 · 打开', explain: '创建了新的标准 MCP App 实例，仅记录来源与代次。' },
  'mcpApps.closed': { icon: IconTool, layer: 'tool', label: '面板 · 关闭', explain: '面板关闭或失效，工具和文件授权随之撤销。' },
  'mcpApps.toolCall': { icon: IconTool, layer: 'tool', label: '面板 · 服务工具', explain: '面板通过审批链调用所属服务工具，不记录文档或选区正文。' },
  'mcpApps.pageToolCall': { icon: IconTool, layer: 'tool', label: '面板 · 页面工具', explain: '模型调用活页面工具，执行前复核实例、代次与原生识图能力。' },
  'document.imported': { icon: IconTool, layer: 'tool', label: '文档 · 副本导入', explain: '用户显式导入的工作区副本，保留原件并纳入改动追踪。' },
  'skill.loaded': {
    icon: IconBook,
    layer: 'tool',
    label: '技能 · 加载',
    explain: '模型通过专用 skill 工具按需加载技能，或用户通过 $/ /skill: 显式展开技能正文进入本轮上下文（已完成变量替换与长度护栏）。',
  },
}

/** 条目行的行尾摘要：概览键值拼一行（完整表格在详情面板）。与标题重复的值
    （如 api.request 的 Provider/模型已在标题里）剔除 —— 行宽有限，摘要只给增量信息 */
export function summarizeOverview(entry: InspectEntrySummary): string {
  return (entry.overview ?? [])
    .filter((o) => o.label !== '长度' && !entry.title.includes(o.value))
    .slice(0, 3)
    .map((o) => o.value)
    .join(' · ')
}
