/** 办公候选的可调用入口：prepare 仅固定授权输入，review 结论经公开工具最终确认后才写入证据。 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { OfficeInput } from '../input'
import type { CandidateRun, OfficeCandidates } from './service'

export interface CandidateToolContext {
  sessionId: string
  candidates: OfficeCandidates
  run: () => CandidateRun
  canPrepare: () => boolean
  resolveInput: (path: string | { delegationHandle: string }) => OfficeInput
  guard: () => void
}
export function createCandidateTools(ctx: CandidateToolContext): ToolDefinition[] {
  return [defineTool({
    name: 'office_prepare', label: '固定办公交付版本',
    description: '在最终改写完成后，为1–4个授权本地办公文件固定同回合候选并运行有限结构检查。返回snapshot路径；必须用office_render渲染这些冻结路径，再用office_review审阅。不是完整XSD/内容/计算正确性认证。',
    parameters: Type.Object({ inputs: Type.Array(Type.Union([Type.String(), Type.Object({ delegationHandle: Type.String() })]), { minItems: 1, maxItems: 4 }) }),
    async execute(_callId, params, signal) {
      ctx.guard()
      if (!ctx.canPrepare()) throw new Error('计划模式仅可读取，不能建立待交付候选')
      const prepared = await ctx.candidates.prepare(ctx.sessionId, ctx.run(), params.inputs.map(input => ctx.resolveInput(input)), signal)
      return { content: [{ type: 'text', text: JSON.stringify(prepared) + '\n请使用 office_render 逐个渲染 snapshots，覆盖全部页后 office_review；正式申报仍用原文件路径。' }], details: prepared }
    }
  }), defineTool({
    name: 'office_review', label: '记录办公候选审阅',
    description: '记录当前冻结候选的内容/数值与视觉审阅声明。视觉pass仅接受office_render实际送达的当前候选全部页图凭据；不能把声明变成脚本检查，不能覆盖未求值公式或其他确定性失败。成功后report_outputs用原文件路径交付该候选。',
    parameters: Type.Object({ candidateId: Type.String(), receiptIds: Type.Array(Type.String(), { maxItems: 200 }),
      content: Type.Union([Type.Literal('pass'), Type.Literal('fail'), Type.Literal('unverified')]),
      visual: Type.Union([Type.Literal('pass'), Type.Literal('fail'), Type.Literal('unverified')]), note: Type.String({ minLength: 1, maxLength: 2000 }) }),
    execute(callId, params) {
      ctx.guard()
      const checks = ctx.candidates.review(ctx.sessionId, ctx.run(), callId, params.candidateId, params.receiptIds, params.content, params.visual, params.note)
      return Promise.resolve({ content: [{ type: 'text' as const, text: JSON.stringify({ candidateId: params.candidateId, checks }) }], details: { candidateId: params.candidateId, checks } })
    }
  })]
}
