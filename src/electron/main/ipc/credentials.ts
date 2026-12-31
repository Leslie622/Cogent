/**
 * credentials 域 IPC：API key 的写入、删除、单取与状态查询。
 * main 是 key 明文的唯一的家：safeStorage 落盘 + 推给引擎内存；批量状态只回
 * 状态和版本，明文只经 credentials:get 按 provider 单取（设置页全量回显，产品决策）。
 */
import { handleTrusted } from './trusted'
import { IPC } from '../../../shared/ipc'
import type { CredentialStore } from '../credentials/store'
import type { HostManager } from '../host/manager'

function requireObject(raw: unknown, label: string): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 需要对象载荷`)
  }
  return raw as Record<string, unknown>
}

export function registerCredentialsIpc(host: HostManager, store: CredentialStore): void {
  // 信任边界：providerId/apiKey 形状校验；业务语义（provider 是否存在）由引擎报错
  handleTrusted(IPC.credentialsSet, async (_event, raw: unknown) => {
    const payload = requireObject(raw, 'credentials:set')
    if (typeof payload.providerId !== 'string' || payload.providerId.length === 0 || typeof payload.apiKey !== 'string') {
      throw new Error('credentials:set 需要 { providerId: string, apiKey: string }')
    }
    // 空串被拒：壳按 length>0 判"未配置"而引擎按入表判"已配置(空)"，语义会分裂；
    // 清除 key 的正路是 credentials:remove
    if (payload.apiKey.length === 0) {
      throw new Error('apiKey 不能为空串；删除 key 请调用 credentials:remove')
    }
    const saved = store.write(payload.providerId, payload.apiKey)
    // 引擎未运行时（启动失败）仅落盘：下次握手注入；这里不阻塞保存动作本身
    await host.applyCredential(payload.providerId, payload.apiKey, saved.hostedSearch)
    return { ok: true as const }
  })

  handleTrusted(IPC.credentialsHostedSearch, async (_event, raw: unknown) => {
    const { providerId, revision, enabled } = requireObject(raw, 'credentials:hosted-search')
    if (typeof providerId !== 'string' || !providerId || typeof revision !== 'string' || typeof enabled !== 'boolean') {
      throw new Error('托管搜索授权需要供应商、凭据版本和开关状态')
    }
    const saved = store.setHostedSearch(providerId, revision, enabled)
    await host.applyCredential(providerId, saved.apiKey, saved.hostedSearch)
    return { ok: true as const }
  })

  handleTrusted(IPC.credentialsRemove, async (_event, raw: unknown) => {
    const payload = requireObject(raw, 'credentials:remove')
    if (typeof payload.providerId !== 'string' || payload.providerId.length === 0) {
      throw new Error('credentials:remove 需要 { providerId: string }')
    }
    store.remove(payload.providerId)
    await host.applyCredential(payload.providerId)
    return { ok: true as const }
  })

  handleTrusted(IPC.credentialsGet, (_event, raw: unknown) => {
    const payload = requireObject(raw, 'credentials:get')
    if (typeof payload.providerId !== 'string' || payload.providerId.length === 0) {
      throw new Error('credentials:get 需要 { providerId: string }')
    }
    return store.read(payload.providerId)
  })

  handleTrusted(IPC.credentialsList, () => {
    return store.listConfigured()
  })

  // 凭据链路健康状态：启动期降级（文件损坏/DPAPI 不匹配/safeStorage 不可用）
  // 的 UI 呈现源 —— 见 credentials/store.ts 文件头"损坏降级"
  handleTrusted(IPC.credentialsStatus, () => {
    return store.status()
  })
}
