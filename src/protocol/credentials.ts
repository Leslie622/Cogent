/** credentials领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */
import type { ProviderSummary } from './models'

export interface CredentialsSetParams {
  providerId: string
  apiKey: string
}

export interface CredentialsSetResult {
  ok: true
}

/**
 * 删除单条凭据（credentials.remove，2026-11-10 additive）：此前引擎内存表只有
 * set 没有 remove —— 宿主删 key 只能写空串冒充（壳判"未配置"、引擎判"已配置(空)"
 * 的语义分裂）。删除 = 引擎内存表移除 + 宿主各自处理自己的持久化。
 */
export interface CredentialsRemoveParams {
  providerId: string
}

export interface CredentialsRemoveResult {
  ok: true
}

/** provider id → 是否已配 key（不含 key 明文，见 ProviderSummary 注释） */
export interface CredentialsListResult {
  providers: ProviderSummary[]
}
