/**
 * 专用技能加载工具（docs/模块/技能座.md）——
 * 通过 pi customTools 注入 `skill` 工具，取代「模型用 read 工具硬读 SKILL.md」的旧链路。
 *
 * 收口收益：
 * - 与用户显式触发（$`/` 实体、`/skill:`）共用同一套 `SkillStore.loadForExecution`；
 * - 统一完成 `disable-model-invocation` 校验、100KB 正文预算截断、通用变量替换与附属资源索引；
 * - 工具层与 UI 层可识别专属 `skill` 卡片与 `skill.loaded` 审计轨迹；
 * - 声明 `context: fork` 的技能不在当前会话展开：转给会话上下文注入的 fork 执行入口，由子会话座在
 *   一次性的前台子会话里执行，报告作工具结果返回。技能座不依赖子会话座——入口缺省时只能在当前会话加载。
 */
import { Type } from 'typebox'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { SubagentCallRecord, SubagentStatus, SubagentUsage } from '../../../protocol'
import { SKILL_TOOL_DESCRIPTION } from '../prompts/tools'
import type { LoadedSkillResult } from './store'

export interface SkillToolBridge {
  load(name: string, args: string | undefined): LoadedSkillResult | Promise<LoadedSkillResult>
  /** `context: fork` 的执行入口（会话上下文注入）；缺省 = 没有子会话座，技能只能在当前会话加载 */
  fork?: (request: SkillForkRequest, signal: AbortSignal | undefined, callId: string) => Promise<SkillForkResult>
}

/** 交给 fork 执行入口的事实：正文已展开变量（作子会话的 system prompt），参数原样（作任务） */
export interface SkillForkRequest {
  /** 技能名；子会话在 wire 上的类型是 `skill:<技能名>` */
  skill: string
  /** 技能描述（frontmatter description）：子会话记录的任务概要 */
  description: string
  instructions: string
  /** skill 工具的 args；空串 = 调用时没给任务 */
  task: string
  /** frontmatter `agent`：fork 沿用的子智能体类型 */
  agent?: string
}

/** fork 出的子会话在工具结果 details.subagent 里的事实：与前台 subagent 报告同形，对话里的行据此绑定子会话 */
export interface SkillForkSubagent extends SubagentCallRecord {
  status: SubagentStatus
  turns: number
  durationMs: number
  usage?: SubagentUsage
  truncated: boolean
  error?: string
}

export type SkillForkResult =
  /** 委派不可用（座未装配、委派关闭、深度已满）：调用方退回当前会话加载 */
  | { kind: 'unavailable'; reason: string }
  /** 没跑起来（活子会话已达上限、父会话不在、agent 点名的类型不可用）：原因作错误结果回给模型 */
  | { kind: 'rejected'; reason: string }
  /** 跑了：成败都在报告里 */
  | { kind: 'report'; text: string; isError?: boolean; subagent: SkillForkSubagent }

const SKILL_TOOL_PARAMS = Type.Object({
  name: Type.String({ description: '可用技能清单中的精确技能名（不含前导斜杠或 $）' }),
  args: Type.Optional(Type.String({ description: '可选：传给该技能的参数或任务上下文' }))
})

/** 委派不可用、技能改在当前会话加载时附在正文后的说明 */
export function skillForkUnavailableNote(skill: string, reason: string): string {
  return `[注：技能「${skill}」声明 context: fork（应在独立子会话里执行），但当前子智能体委派不可用（${reason}），已改为在当前会话加载。按技能说明继续执行。]`
}

/** 创建 `skill` 工具实例（bridge 闭包绑定当前会话工作区与观测器） */
export function createSkillTool(bridge: SkillToolBridge): ToolDefinition {
  return defineTool({
    name: 'skill',
    label: '加载技能',
    description: SKILL_TOOL_DESCRIPTION,
    parameters: SKILL_TOOL_PARAMS,
    async execute(callId, params, signal) {
      const loaded = await bridge.load(params.name, params.args)
      const fork = bridge.fork
      if (!loaded.fork || fork === undefined) {
        return {
          content: [{ type: 'text' as const, text: loaded.content }],
          details: {
            name: loaded.name,
            baseDir: loaded.baseDir,
            origin: loaded.origin,
            truncated: loaded.truncated,
            resourceCount: loaded.resourceFiles.length
          }
        }
      }
      const outcome = await fork(
        {
          skill: loaded.name,
          description: loaded.description,
          instructions: loaded.content,
          task: params.args ?? '',
          ...(loaded.forkAgent !== undefined && { agent: loaded.forkAgent })
        },
        signal,
        callId
      )
      const details = { name: loaded.name, baseDir: loaded.baseDir, origin: loaded.origin }
      if (outcome.kind === 'unavailable') {
        return { content: [{ type: 'text' as const, text: `${loaded.content}\n\n${skillForkUnavailableNote(loaded.name, outcome.reason)}` }], details }
      }
      if (outcome.kind === 'rejected') {
        return { content: [{ type: 'text' as const, text: `技能「${loaded.name}」没能在子会话里执行：${outcome.reason}` }], isError: true, details }
      }
      return {
        content: [{ type: 'text' as const, text: outcome.text }],
        ...(outcome.isError === true && { isError: true }),
        // details.subagent：对话里的行据它绑定子会话（与 subagent 调用同一机制），历史投影据 details.subagent.usage 归集用量
        details: { ...details, truncated: outcome.subagent.truncated, resourceCount: loaded.resourceFiles.length, subagent: outcome.subagent }
      }
    }
  })
}

/** 供 tool-meta.ts 重建 toolDefs 估算用（静态声明，无运行时闭包） */
export function skillToolDeclaration(): { name: string; description: string; parameters: unknown } {
  return {
    name: 'skill',
    description: SKILL_TOOL_DESCRIPTION,
    parameters: SKILL_TOOL_PARAMS
  }
}

/** tool-meta 参数摘要：提取技能名，保持工具卡头行清爽 */
export function summarizeSkillArgs(args: unknown): string {
  const name = typeof args === 'object' && args !== null ? (args as { name?: unknown }).name : undefined
  return typeof name === 'string' && name.trim().length > 0 ? `skill(${name.trim()})` : 'skill()'
}
