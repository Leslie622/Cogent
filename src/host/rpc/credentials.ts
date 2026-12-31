/** credentials 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import {
  ProtocolError,
  RpcErrorCode,
  type CredentialsListResult
} from '../../protocol'
import type { RuntimeRpcContext } from './context'
export function createCredentialsRpc(context: Pick<RuntimeRpcContext, "credentials" | "applyRuntimeKey"> & { onConfigured?: (providerId: string) => void }) {
  const { credentials, applyRuntimeKey } = context


  /** credentials.set 入口校验：providerId/apiKey 均为非空 string */
  async function handleCredentialsSet(params: unknown): Promise<{ ok: true }> {
    const p = params as { providerId?: unknown; apiKey?: unknown; hostedSearch?: unknown } | null
    if (typeof p?.providerId !== 'string' || p.providerId.length === 0 || typeof p.apiKey !== 'string') {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        'credentials.set 需要 { providerId: string, apiKey: string }'
      )
    }
    if (p.hostedSearch !== undefined && p.hostedSearch !== 'deepseek-official') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, '不支持的托管搜索授权')
    }
    credentials.set(p.providerId, p.apiKey, p.hostedSearch)
    await applyRuntimeKey(p.providerId, p.apiKey)
    context.onConfigured?.(p.providerId)
    return { ok: true }
  }


  /** credentials.remove 入口校验：providerId 非空 string */
  async function handleCredentialsRemove(params: unknown): Promise<{ ok: true }> {
    const p = params as Partial<{ providerId: unknown }>
    if (typeof p.providerId !== 'string' || p.providerId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'credentials.remove 需要 { providerId: string }')
    }
    credentials.delete(p.providerId)
    await applyRuntimeKey(p.providerId, undefined)
    return { ok: true }
  }


  /** credentials.list：provider 摘要（keyConfigured 布尔位，key 明文不出引擎） */
  function handleCredentialsList(): CredentialsListResult {
    return { providers: credentials.summaries() }
  }
  return {
    handlers: new Map<string, (params: unknown) => unknown>([['credentials.set', handleCredentialsSet],
    ['credentials.remove', handleCredentialsRemove],
    ['credentials.list', handleCredentialsList]])
  }
}
