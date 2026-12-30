/** 两种传输共用参数入口；领域 owner 保留更细的语义/授权校验。 */
import { z } from 'zod'
import { ProtocolError, RpcErrorCode } from '../../protocol'
import { formatZodError } from '../../shared/zod-message'
import { SECRET_FIELD_COUNT_MAX, SECRET_FIELD_NAME_PATTERN, SECRET_VALUE_MAX_CHARS } from '../../shared/secrets'

const id = z.string().min(1)
const session = { sessionId: id }
const project = { projectId: id }
const schemas: Record<string, z.ZodType> = {
  'credentials.set': z.object({ providerId: id, apiKey: z.string() }),
  'credentials.remove': z.object({ providerId: id }),
  'models.test': z.object({ providerId: id, modelId: id }),
  'models.discover': z.object({ baseUrl: id, providerId: z.string().optional(), apiKey: z.string().optional(), apiFormat: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).optional() }),
  'session.delete': z.object(session),
  'session.rename': z.object({ ...session, title: id }),
  'session.setPinned': z.object({ ...session, pinned: z.boolean() }),
  'session.archive': z.object({ ...session, archived: z.boolean() }),
  'session.setPlanMode': z.object({ ...session, enabled: z.boolean() }),
  'im3.browser.state': z.object({ enabled: z.boolean() }),
  'session.setPermission': z.object({ ...session, mode: z.enum(['ask', 'auto', 'autonomous']) }),
  'session.continue': z.object(session),
  'session.rewind': z.object({ ...session, entryId: id, draftId: id.optional() }),
  'session.compact': z.object({ ...session, instructions: z.string().optional() }),
  'agent.abort': z.object(session),
  'shell.list': z.object(session),
  'shell.output': z.object({
    ...session,
    jobId: id,
    offset: z.number().int().min(0).optional(),
    maxBytes: z.number().int().min(4).max(65_536).optional()
  }),
  'shell.stop': z.object({ ...session, jobId: id }),
  'agent.submit': z.object({ ...session, text: z.string() }).passthrough(),
  'project.delete': z.object(project),
  'project.rename': z.object({ ...project, name: id }),
  'project.setPinned': z.object({ ...project, pinned: z.boolean() }),
  'approval.respond': z.object({ requestId: id, approved: z.boolean() }).passthrough(),
  'question.respond': z.object({ requestId: id, answers: z.array(z.unknown()) }).passthrough(),
  'plan.respond': z.object({ requestId: id, approved: z.boolean(), message: z.string().optional() }),
  'secret.respond': z.object({
    requestId: id,
    action: z.enum(['save', 'decline']),
    secret: z.string().min(1).max(SECRET_VALUE_MAX_CHARS).optional(),
    values: z.record(z.string().regex(SECRET_FIELD_NAME_PATTERN), z.string().max(SECRET_VALUE_MAX_CHARS))
      .refine((v) => Object.keys(v).length > 0 && Object.keys(v).length <= SECRET_FIELD_COUNT_MAX)
      .optional()
  }).strict()
}
const objectParams = z.record(z.string(), z.unknown())
export function parseRpcParams(method: string, value: unknown): Record<string, unknown> {
  const object = objectParams.safeParse(value)
  if (!object.success) throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 参数需要对象`)
  const schema = Object.hasOwn(schemas, method) ? schemas[method] : undefined
  if (schema !== undefined) {
    const result = schema.safeParse(object.data, { reportInput: true })
    if (!result.success) throw new ProtocolError(RpcErrorCode.InvalidParams, `${method}：${formatZodError(result.error)}`)
  }
  // 不重写参数：协议的可选增量字段由各域继续消费，验证不得静默剥掉新字段。
  return object.data
}
