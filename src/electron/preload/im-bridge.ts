/** 预载只接收获准的展示资料，动作每次经主文档专用渠道调用。 */
import { IM_IPC, NO_IM_ACCOUNT, type CogentImApi, type ImAccountDisplay } from '../../shared/im'
import type { HostBridgeTransport } from './host-bridge'

function accountFrom(value: unknown): ImAccountDisplay {
  if (typeof value !== 'object' || value === null || !('status' in value) || !('name' in value)) {
    throw new Error('无效的 IM 账号状态')
  }
  const { status, name } = value
  if ((status !== 'ready' && status !== 'denied' && status !== 'unavailable' && status !== 'unsupported') ||
      (name !== null && (status !== 'ready' || typeof name !== 'string' || name.length > 512))) {
    throw new Error('无效的 IM 账号状态')
  }
  return Object.freeze({ status, name })
}

export function createImBridge(transport: HostBridgeTransport, hosted: boolean) {
  let account: ImAccountDisplay = hosted ? { status: 'unavailable', name: null } : NO_IM_ACCOUNT
  let changed = false
  let disposed = false
  const listeners = new Set<(value: ImAccountDisplay) => void>()
  const accept = (value: unknown): void => {
    if (disposed) return
    const next = accountFrom(value)
    if (account.name === next.name && account.status === next.status) return
    account = next
    for (const listener of listeners) listener(account)
  }
  const receive = (_event: unknown, value: unknown): void => {
    changed = true
    accept(value)
  }
  if (hosted) transport.on(IM_IPC.changed, receive)
  function ensureOpen(): void {
    if (disposed) throw new Error('页面已关闭')
  }
  async function invoke<T>(channel: string, ...params: unknown[]): Promise<T> {
    if (!hosted) throw new Error('IM 能力不可用')
    ensureOpen()
    const result = await transport.invoke(channel, ...params)
    ensureOpen()
    return result as T
  }
  const api: CogentImApi = {
    getAccount: () => account,
    onAccountChanged(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    native: {
      pickFile: () => invoke(IM_IPC.pickFile),
      captureScreen: () => invoke(IM_IPC.captureScreen),
      selectContacts: options => invoke(IM_IPC.selectContacts, options),
      openChat: target => invoke(IM_IPC.openChat, target)
    }
  }
  return {
    api,
    async synchronize() {
      if (!hosted || disposed) return
      const value = await transport.invoke(IM_IPC.account)
      if (!changed) accept(value)
    },
    dispose() {
      if (disposed) return
      disposed = true
      account = NO_IM_ACCOUNT
      listeners.clear()
      if (hosted) transport.removeListener(IM_IPC.changed, receive)
    }
  }
}
