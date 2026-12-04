/** 每个renderer文档仅一条preload事件订阅；业务按独立监听器消费，最后卸载时解除IPC。 */
import type { EngineEvent } from '@shared/renderer-contracts'
const listeners = new Set<(event: EngineEvent) => void>()
let unsubscribe: (() => void) | undefined
export function onEngineEvent(listener: (event: EngineEvent) => void): () => void {
  listeners.add(listener)
  unsubscribe ??= window.cogent.onEngineEvent(event => {
    for (const consume of [...listeners]) {
      try { consume(event) } catch (error) { console.error('引擎事件处理失败', error) }
    }
  })
  return () => { listeners.delete(listener); if (listeners.size === 0) { unsubscribe?.(); unsubscribe = undefined } }
}
