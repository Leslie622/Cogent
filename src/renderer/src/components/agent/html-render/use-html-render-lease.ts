/**
 * 一份展示授权的申请、释放与丢失重装（对话内 HTML 可视化）。
 *
 * 授权按会话与引用向 Main 申请。主题只在申请那一刻用一次——写进地址管首次绘制，之后的变化经消息投递——
 * 所以换主题、重复渲染都不重新申请，页面不重载。不活跃（离开可见范围、卸载）即释放：申请的作废与释放都在
 * 页面节点离开文档的那一次提交里完成（布局阶段），不等绘制之后才清的被动效果——在途的申请结果落定在
 * 「提交之后、被动效果之前」时，被动效果里的清理还没作废它，结果被收下又被随后的清空盖掉，授权就没人释放了
 * （真壳阅读检查的授权账目实况）。另一半在「结果已到、还没提交」：那一次提交前组件被卸载的话，持有 effect 不会跑，
 * 由申请 effect 的清理退还（`arrived`）。
 * 页面把自己导到错误页时 Main 通知 frame 丢失：授权还有效，换一个文档重装；连续丢失有上限，超过后交给人来重载。
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { HtmlRenderTheme } from '@shared/html-render/theme'
import type { HtmlRenderView } from '@shared/ipc'
import { htmlRenderBridge } from '@/lib/html-render/client'
import { humanizeError } from '@/lib/ipc'

/** 一段时间内自动重装的次数上限：页面每次装载都把自己导走时，不能无休止地重来 */
const AUTO_RELOADS = 3
const LOST_WINDOW_MS = 30_000

export interface HtmlRenderLeaseState {
  view: HtmlRenderView | undefined
  /** 申请这份授权时写进地址的主题（首次绘制用的那一份） */
  initialTheme: HtmlRenderTheme | undefined
  /** 申请失败的原因（快照缺失或损坏、没有查看权限等）；此时没有页面可显示 */
  error: string | undefined
  /** 每次页面文档重装加一；持有者拿它当页面实例的 key */
  generation: number
  /** 自动重装已用完，等人来重载 */
  stalled: boolean
  /** 重新申请（申请失败后） */
  retry: () => void
  /** 重装页面文档（丢失后） */
  reload: () => void
}

export function useHtmlRenderLease(
  active: boolean,
  request: { sessionId: string; renderId: string },
  theme: HtmlRenderTheme | undefined
): HtmlRenderLeaseState {
  const bridge = htmlRenderBridge()
  const [attempt, setAttempt] = useState(0)
  const [held, setHeld] = useState<{ view: HtmlRenderView; theme: HtmlRenderTheme }>()
  const [error, setError] = useState<string>()
  const [generation, setGeneration] = useState(0)
  const [stalled, setStalled] = useState(false)
  const losses = useRef<number[]>([])
  const { sessionId, renderId } = request
  const ready = theme !== undefined
  // 申请那一刻的主题：从 ref 取，主题本身不进依赖（否则换一次主题就重新申请、页面重载）
  const latestTheme = useRef(theme)
  useLayoutEffect(() => {
    latestTheme.current = theme
  })
  /** 此刻是否还要这份授权：在途申请落定时按它核对，不要了就退还 */
  const wanted = useRef(false)
  /**
   * 已经收到、还没提交到 held 的那份授权。提交之后由下面的持有 effect 接管；提交之前组件被卸载的话，那次提交
   * 不会发生，持有 effect 的清理也就不会跑——只能由申请 effect 的清理退还（真壳阅读检查的授权账目：滚到底的
   * 瞬间撤掉全部块，最后一块的申请恰好在这一刻落定）。
   */
  const arrived = useRef<string | undefined>(undefined)

  useLayoutEffect(() => {
    if (!active || !ready) {
      // 不再需要这份授权：清掉持有的那一份，由下面的 effect 释放
      wanted.current = false
      setHeld(undefined)
      setError(undefined)
      return
    }
    const initial = latestTheme.current
    if (initial === undefined) return
    wanted.current = true
    let cancelled = false
    bridge?.acquire({ sessionId, renderId, theme: initial }).then(
      (view) => {
        if (cancelled || !wanted.current) {
          // 严格模式下的第一次申请、或申请途中撤回：结果作废，立刻退还
          void bridge.release({ leaseId: view.leaseId }).catch(() => {})
          return
        }
        arrived.current = view.leaseId
        losses.current = []
        setStalled(false)
        setError(undefined)
        setHeld({ view, theme: initial })
      },
      (cause: unknown) => {
        if (!cancelled && wanted.current) setError(humanizeError(cause))
      }
    )
    return () => {
      cancelled = true
      wanted.current = false
      const pending = arrived.current
      if (pending === undefined) return
      // 组件还在：同一次提交里持有 effect 会接管并清掉记录，这里就什么都不做；卸载了：没人接管，退还
      queueMicrotask(() => {
        if (arrived.current !== pending) return
        arrived.current = undefined
        void bridge?.release({ leaseId: pending }).catch(() => {})
      })
    }
    // ready 从无到有触发申请：主题在容器入文档后才有（布局阶段算出来），提交后紧跟着的一次渲染里 effect 才跑
  }, [active, ready, sessionId, renderId, attempt, bridge])

  useLayoutEffect(() => {
    const current = held
    if (current === undefined) return
    arrived.current = undefined
    const off = bridge?.onLost((lost) => {
      if (lost.leaseId !== current.view.leaseId) return
      const now = Date.now()
      losses.current = [...losses.current.filter((at) => now - at < LOST_WINDOW_MS), now]
      if (losses.current.length > AUTO_RELOADS) setStalled(true)
      else setGeneration((value) => value + 1)
    })
    return () => {
      off?.()
      void bridge?.release({ leaseId: current.view.leaseId }).catch(() => {})
    }
  }, [held, bridge])

  const retry = useCallback(() => {
    setAttempt((value) => value + 1)
  }, [])
  const reload = useCallback(() => {
    losses.current = []
    setStalled(false)
    setGeneration((value) => value + 1)
  }, [])

  return { view: held?.view, initialTheme: held?.theme, error, generation, stalled, retry, reload }
}
