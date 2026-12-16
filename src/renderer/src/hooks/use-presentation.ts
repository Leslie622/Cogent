/** 呈现状态只读宿主快照；移窗不重挂工作区或改写持久偏好。 */
import { useMemo, useSyncExternalStore } from 'react'
import { STANDALONE_PRESENTATION } from '@shared/presentation'

export function usePresentation() {
  // 浏览器验收页等无 preload 环境不会注入 window.cogent。
  const bridge = (window as { cogent?: Window['cogent'] }).cogent?.host
  // contextBridge 会复制函数返回的对象；即使 preload 缓存原对象，renderer
  // 每次调用仍可能拿到新引用。按值缓存，满足 useSyncExternalStore 的稳定快照合同。
  const source = useMemo(() => {
    let snapshot = STANDALONE_PRESENTATION
    return {
      subscribe: (listener: () => void) => bridge === undefined ? () => {} : bridge.onPresentationChanged(listener),
      read: () => {
        const next = bridge === undefined ? STANDALONE_PRESENTATION : bridge.getPresentation()
        if (snapshot.mode !== next.mode || snapshot.migrating !== next.migrating) snapshot = next
        return snapshot
      }
    }
  }, [bridge])
  return useSyncExternalStore(
    source.subscribe,
    source.read,
    () => STANDALONE_PRESENTATION
  )
}
