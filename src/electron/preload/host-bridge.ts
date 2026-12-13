/** 宿主扩展只消费窄渠道；独立版不向不存在的 IM3 发起任何请求。 */
import { IM3_HOST_IPC, type CogentHostApi, type HostCapabilityStatus, type PresentationState } from '../../shared/presentation'

export interface HostBridgeTransport {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (event: unknown, value: unknown) => void): unknown
  removeListener(channel: string, listener: (event: unknown, value: unknown) => void): unknown
}
function stateFrom(value: unknown): PresentationState {
  if (typeof value !== 'object' || value === null || !('mode' in value) || !('migrating' in value) ||
      (value.mode !== 'embedded' && value.mode !== 'detached') || typeof value.migrating !== 'boolean') {
    throw new Error('无效的宿主呈现状态')
  }
  return Object.freeze({ mode: value.mode, migrating: value.migrating })
}
export function createHostBridge(transport: HostBridgeTransport, initial: PresentationState): { api: CogentHostApi; synchronize(): Promise<void>; dispose(): void } {
  let state = initial
  let revision = 0
  let operation = 0
  let disposed = false
  const listeners = new Set<(state: PresentationState) => void>()
  const hosted = initial.mode !== 'standalone'
  const accept = (value: unknown): PresentationState => {
    if (disposed) throw new Error('页面已关闭')
    const next = stateFrom(value)
    if (state.mode !== next.mode || state.migrating !== next.migrating) {
      state = next
      for (const listener of listeners) listener(state)
    }
    return state
  }
  const receive = (_event: unknown, value: unknown): void => {
    if (disposed) return
    revision++
    accept(value)
  }
  const required = (): void => { if (!hosted || disposed) throw new Error('宿主能力不可用') }
  const move = async (channel: string): Promise<PresentationState> => {
    required()
    const currentOperation = ++operation
    const expectedRevision = revision
    const value = await transport.invoke(channel)
    required()
    return currentOperation === operation && expectedRevision === revision ? accept(value) : state
  }
  if (hosted) transport.on(IM3_HOST_IPC.changed, receive)
  const api: CogentHostApi = {
    getPresentation: () => state,
    onPresentationChanged(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    detach: () => move(IM3_HOST_IPC.detach),
    attach: () => move(IM3_HOST_IPC.attach),
    async has(name) {
      if (!hosted) return { name, declared: false, supported: false, granted: false, available: false, reason: 'standalone' }
      required()
      return await transport.invoke(IM3_HOST_IPC.has, { name }) as HostCapabilityStatus
    },
    async invoke(name, params) { required(); return transport.invoke(IM3_HOST_IPC.invoke, { name, params }) }
  }
  return {
    api,
    async synchronize() {
      if (!hosted) return
      required()
      const expected = revision
      const value = await transport.invoke(IM3_HOST_IPC.get)
      if (!disposed && revision === expected) accept(value)
    },
    dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
      if (hosted) transport.removeListener(IM3_HOST_IPC.changed, receive)
    }
  }
}
