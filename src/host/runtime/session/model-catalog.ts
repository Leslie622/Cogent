/** ModelCatalogService拥有本域状态与顺序；跨域能力由明确端口注入，不依赖会话管理器实现。 */
import type { MutableModels } from '@earendil-works/pi-ai'
import type {
  ModelRuntime
} from '@earendil-works/pi-coding-agent'
import type {
  CustomProviderDef,
  ModelSummary,
  ProviderOverrideDef
} from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import { BusinessConfig } from '../business-config'
import type { CredentialRegistry } from '../credentials'
import { testModelConnectivity } from '../models/connectivity'
import { CustomProviderRegistry } from '../models/custom-providers'
import { discoverEndpointModels } from '../models/discovery'
import { projectModelSummaries } from '../models/session-models'
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from './state'
interface ModelCatalogServiceContext {
  readonly businessConfig: BusinessConfig
  readonly customProviders: CustomProviderRegistry
  readonly models: MutableModels
  readonly modelRuntime: ModelRuntime
  readonly credentials: CredentialRegistry
}
export class ModelCatalogService {
  constructor(private readonly context: ModelCatalogServiceContext) { }

  /** 自定义 provider / 内置 baseUrl 覆盖的全量同步（providers.custom.sync 委托） */
  syncCustomProviders(defs: CustomProviderDef[], overrides: ProviderOverrideDef[]): number {
    return this.context.businessConfig.setProviders({ providers: defs, overrides }, () => this.context.customProviders.prepare(defs, overrides))
  }


  // ———— 模型目录 ————

  /** 探测按双键取当前有效模型；被禁用的定义不旁路注册表，避免测到聊天用不到的配置。 */
  testModel(providerId: string, modelId: string): Promise<{ elapsedMs: number }> {
    const model = this.context.models.getModel(providerId, modelId)
    if (model === undefined) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `模型不存在或已禁用: ${providerId}/${modelId}`)
    }
    return testModelConnectivity(this.context.modelRuntime, model)
  }


  /** /models 发现仅向已配置的同源端点复用库存 Key；临时端点须显式提供 Key。 */
  discoverModels(params: import('../../../protocol').ModelsDiscoverParams): Promise<import('../../../protocol').ModelsDiscoverResult> {
    return discoverEndpointModels(params, (providerId) => {
      const apiKey = this.context.credentials.get(providerId)
      if (apiKey === undefined) return undefined
      const saved = this.context.businessConfig.providers
      const custom = saved.providers.find((provider) => provider.id === providerId)
      const override = saved.overrides.find((provider) => provider.providerId === providerId)
      const builtin = this.context.models.getProvider(providerId)
      const baseUrl = custom?.baseUrl ?? (override?.baseUrl || builtin?.baseUrl || builtin?.getModels().at(0)?.baseUrl)
      if (baseUrl === undefined || baseUrl.trim().length === 0) {
        throw new Error('供应商未配置可信端点，无法复用已保存密钥；请显式提供临时 API Key')
      }
      return { apiKey, baseUrl }
    })
  }


  /** pi catalog → 协议模型摘要（UI 下拉数据源；key 配置状态在 credentials.list 单独查） */
  listModels(): { models: ModelSummary[]; defaultModel: { provider: string; id: string } } {
    return {
      defaultModel: { provider: DEFAULT_PROVIDER, id: DEFAULT_MODEL },
      models: projectModelSummaries(this.context.models.getModels(), (provider, id) => this.context.customProviders.isUserDefined(provider, id))
    }
  }


  /** 某模型的 provider 是否已配 key（renderer 据此置灰下拉项） */
  isProviderConfigured(modelId: string): boolean {
    const model = this.context.models.getModels().find((m) => m.id === modelId)
    return model !== undefined && this.context.credentials.has(model.provider)
  }
}
