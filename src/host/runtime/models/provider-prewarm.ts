/** 方言预热逐个让出事件循环，避免多个厂商 SDK 集中求值阻挡首屏 RPC。 */
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'

export function createProviderPrewarmer(loaders: ReadonlyArray<() => Promise<unknown>>, mayContinue: () => boolean): () => Promise<void> {
  let pending: Promise<void> | undefined
  return () => {
    pending ??= (async () => {
      for (const load of loaders) {
        // 不引入固定延时；每个方言前留出一次 poll/check 回合处理已到达请求。
        await yieldToEventLoop()
        if (!mayContinue()) return
        try { await load() }
        catch { /* 与原 allSettled 相同：预热失败仍可由首次真实请求按原懒加载路径处理。 */ }
      }
    })()
    return pending
  }
}
