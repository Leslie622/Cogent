/** models 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import {
  ProtocolError,
  RpcErrorCode,
  type ProvidersCustomSyncResult
} from '../../protocol'
import { providersSchema } from '../runtime/business-config'
import type { RuntimeRpcContext } from './context'
export function createModelsRpc(context: Pick<RuntimeRpcContext, "sessions" | "notify">) {
  const { sessions, notify } = context


  /** 测试入口只接身份；密钥、地址与方言均由 Host 当前配置解析，不接前端请求覆盖。 */
  function handleModelsTest(params: unknown) {
    const p = params as Partial<{ providerId: unknown; modelId: unknown }> | null | undefined
    if (typeof p?.providerId !== 'string' || p.providerId.trim().length === 0 ||
      typeof p.modelId !== 'string' || p.modelId.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.test 需要 { providerId: 非空 string, modelId: 非空 string }')
    }
    return sessions.testModel(p.providerId, p.modelId)
  }


  /** 端点模型列表自动发现：校验 baseUrl/apiFormat，复用 Host 内存凭据或传入临时明文 Key */
  function handleModelsDiscover(params: unknown) {
    const p = params as Partial<{ providerId: unknown; baseUrl: unknown; apiFormat: unknown; apiKey: unknown }> | null | undefined
    if (typeof p?.baseUrl !== 'string' || p.baseUrl.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.discover 需要 { baseUrl: 非空 string }')
    }
    if (p.providerId !== undefined && typeof p.providerId !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.discover 的 providerId 必须是 string')
    }
    if (p.apiKey !== undefined && typeof p.apiKey !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'models.discover 的 apiKey 必须是 string')
    }
    const API_FORMATS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
    if (p.apiFormat !== undefined && (typeof p.apiFormat !== 'string' || !(API_FORMATS as readonly string[]).includes(p.apiFormat))) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `models.discover 的 apiFormat 必须是 ${API_FORMATS.join('|')} 之一`)
    }
    return sessions.discoverModels({
      baseUrl: p.baseUrl,
      ...(p.providerId !== undefined && { providerId: p.providerId }),
      ...(p.apiFormat !== undefined && { apiFormat: p.apiFormat as (typeof API_FORMATS)[number] }),
      ...(p.apiKey !== undefined && { apiKey: p.apiKey })
    })
  }


  /** providers.custom.sync 入口校验：两数组存在、每项字段形状收窄（id 带 custom/ 前缀的交由 registry 处理）。
      载荷实为外部任意 JSON，协议类型只是声明 —— 按 unknown 收窄，不依赖标注类型 */
  function handleProvidersCustomSync(params: unknown): ProvidersCustomSyncResult {
    const parsed = providersSchema.safeParse(params)
    if (!parsed.success) throw new ProtocolError(RpcErrorCode.InvalidParams, parsed.error.message)
    const value = parsed.data
    const synced = sessions.syncCustomProviders(value.providers, value.overrides)
    notify('providers.custom.changed', {})
    return { synced }
  }
  return {
    handlers: new Map<string, (params: unknown) => unknown>([['models.list', () => sessions.listModels()],
    ['models.test', handleModelsTest],
    ['models.discover', handleModelsDiscover],
    ['providers.custom.sync', handleProvidersCustomSync],
    ['providers.custom.get', () => structuredClone(sessions.businessConfig.providers)]])
  }
}
