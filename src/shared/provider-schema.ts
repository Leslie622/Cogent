/** Host持久化与main IPC共用供应商边界校验，避免壳层类型断言旁路。 */
import { z } from 'zod'
import type { ProvidersCustomSyncParams } from '../protocol'

const positive = z.number().finite().positive()
const thinkingWire = z.union([z.string().trim().min(1), z.null()])
const thinkingLevelMap = z.object({
  off: thinkingWire,
  minimal: thinkingWire,
  low: thinkingWire,
  medium: thinkingWire,
  high: thinkingWire,
  xhigh: thinkingWire,
  max: thinkingWire
}).partial().strict().optional()
const compat = z.object({
  thinkingFormat: z.enum([
    'openai', 'openrouter', 'deepseek', 'together', 'baseten', 'zai',
    'qwen', 'qwen-chat-template', 'chat-template', 'string-thinking', 'ant-ling'
  ]).optional(),
  supportsReasoningEffort: z.boolean().optional(),
  supportsDeveloperRole: z.boolean().optional(),
  thinkingTokenBudgetField: z.enum(['thinking_budget', 'thinking_budget_tokens', 'thinking_token_budget']).optional(),
  supportsThinkingTokenBudget: z.boolean().optional(),
  maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  forceAdaptiveThinking: z.boolean().optional(),
  supportsTemperature: z.boolean().optional()
})
const model = z.object({ id: z.string().min(1), name: z.string().optional(), contextWindow: positive.optional(), maxTokens: positive.optional(),
  supportsWebSearch: z.boolean().optional(),
  reasoning: z.boolean().optional(), input: z.array(z.enum(['text', 'image'])).min(1).optional(),
  thinkingLevels: z.array(z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])).optional(),
  thinkingLevelMap,
  compaction: z.object({ thresholdRatio: positive.max(1).optional(), roomFloorTokens: positive.optional() }).optional(),
  thinkingBudgets: z.object({ minimal: positive.optional(), low: positive.optional(), medium: positive.optional(), high: positive.optional() }).optional(),
  compat: compat.optional() })
export const providersSchema: z.ZodType<ProvidersCustomSyncParams> = z.object({
  providers: z.array(z.object({ id: z.string().regex(/^custom\/.+/), name: z.string(), baseUrl: z.string(), models: z.array(z.string().min(1)),
    modelDefs: z.array(model).optional(), apiFormat: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).optional(),
    disabledModels: z.array(z.string().min(1)).optional(), disabled: z.boolean().optional(), compat: compat.optional() })),
  overrides: z.array(z.object({ providerId: z.string().min(1), baseUrl: z.string(), models: z.array(model).optional(), disabledModels: z.array(z.string().min(1)).optional() }))
}).superRefine((value, ctx) => {
  for (const ids of [value.providers.map(p => p.id), value.overrides.map(p => p.providerId)])
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: '供应商配置身份重复' })
})
export const defaultsSchema = z.object({
  defaultPermissionMode: z.enum(['ask', 'auto']),
  nativeWebEnabled: z.boolean().optional()
})
export const defaultsPatchSchema = z.object({
  defaultPermissionMode: z.enum(['ask', 'auto']).optional(),
  nativeWebEnabled: z.boolean().optional()
}).strict()
