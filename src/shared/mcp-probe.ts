/** MCP 探测的壳/Host 共用输入形状；原生确认只绑定解析后的候选，不接收页面自报的确认状态。 */
import { z } from 'zod'
import type { McpScope, McpServerDef } from './mcp'
import { formatZodError } from './zod-message'

const text = z.string().trim().min(1)
const exposure = z.enum(['direct', 'deferred', 'codemode', 'hidden'])
const shared = {
  name: text, description: z.string().optional(), enabled: z.boolean().optional(), exposure: exposure.optional(),
  toolExposure: z.record(z.string(), exposure).optional(), timeout: z.number().finite().positive().optional(),
  extraFields: z.record(z.string(), z.unknown()).optional()
}
const oauth = z.object({ clientId: z.string().optional(), clientSecret: z.string().optional(), callbackPort: z.number().int().min(1).max(65535).optional(), callbackUrl: z.string().optional(), scope: z.string().optional(), clientName: z.string().optional(), clientRegistration: z.enum(['auto', 'dcr', 'cimd']).optional(), authServerMetadataUrl: z.string().optional() })
export const mcpServerDefinitionSchema = z.discriminatedUnion('type', [
  z.object({ ...shared, type: z.literal('stdio'), command: text, args: z.array(z.string()).optional(), cwd: z.string().optional(), env: z.record(z.string(), z.string()).optional(), sanitizeHostEnv: z.boolean().optional() }),
  z.object({ ...shared, type: z.enum(['http', 'sse']), url: text, headers: z.record(z.string(), z.string()).optional(), oauth: oauth.optional() })
])
export const mcpProbeRequestSchema = z.object({ cwd: text.optional(), projectId: text.optional(), def: mcpServerDefinitionSchema })

export function parseMcpProbeRequest(value: unknown): McpScope & { def: McpServerDef } {
  const result = mcpProbeRequestSchema.safeParse(value)
  if (!result.success) throw new Error(formatZodError(result.error))
  return result.data
}

/** 比较完整定义时只补运行时已存在的缺省，不删除 command/env 等连接字段或扩展元数据。 */
export function normalizedMcpProbeDefinition(value: McpServerDef): McpServerDef {
  const def = mcpServerDefinitionSchema.parse(value)
  const defaults = {
    enabled: def.enabled ?? true,
    exposure: def.exposure === 'codemode' ? 'deferred' as const : def.exposure ?? 'deferred' as const,
    toolExposure: def.toolExposure ?? {}, extraFields: def.extraFields ?? {}
  }
  return def.type === 'stdio'
    ? { ...def, ...defaults, args: def.args ?? [], env: def.env ?? {}, sanitizeHostEnv: def.sanitizeHostEnv ?? true }
    : { ...def, ...defaults, headers: def.headers ?? {}, oauth: def.oauth ?? {} }
}
