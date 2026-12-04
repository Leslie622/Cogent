/** 设置列表共用缓存与读取代次；作用域卸载后旧请求不能回写新实例。 */
import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from 'react'

export function useScopedListCache<T>(cache: Map<string, T>, key: string) {
  const [value, setState] = useState<T | null>(() => cache.get(key) ?? null)
  const latest = useRef<symbol | null>(null)
  const beginRead = useCallback(() => { const token = Symbol(); latest.current = token; return token }, [])
  const isCurrentRead = useCallback((token: symbol) => latest.current === token, [])
  const cancelRead = useCallback(() => { latest.current = null }, [])
  const setValue = useCallback((update: SetStateAction<T | null>) => {
    setState(current => typeof update === 'function' ? (update as (value: T | null) => T | null)(current) : update)
  }, [])
  // 缓存发布放在提交阶段；React 可重放 updater，不能在 updater 内改共享 Map。
  useLayoutEffect(() => { if (value !== null) cache.set(key, value) }, [cache, key, value])
  useLayoutEffect(() => cancelRead, [cancelRead])
  return { value, setValue, beginRead, isCurrentRead, cancelRead }
}
