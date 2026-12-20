/** 交接的首次手势留在主壳，不送入网页；回合外也可核对并解除同站未决拦截。 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { respondControl, returnToPrevious, useBrowserControl } from '@/lib/workspace-context/browser-control'
import { useWorkspaceStore } from '@/stores/workspace'
import type { ControlPending } from '@shared/browser-control'

export function BrowserControlBar({ sessionId, lease, tabId, url }: { sessionId: string; lease?: string; tabId: string; url?: string }) {
  const { notice, previous } = useBrowserControl()
  const back = useWorkspaceStore(s => previous && Object.hasOwn(s.scopes, s.activeScopeId) && s.scopes[s.activeScopeId].tabs.find(t => t.id === previous.tabId))
  const active = notice && (notice.lease === lease || notice.state === 'open' && notice.tabId === tabId)
  const paused = notice?.state === 'paused'
  const [pending, setPending] = useState<ControlPending>(null)
  const [confirming, setConfirming] = useState(false)
  const [settling, setSettling] = useState(false)
  const [settleError, setSettleError] = useState<string | null>(null)
  const activePending = active ? notice.pendingSince : pending?.timestamp
  const showSettle = Boolean(activePending && !paused)

  useEffect(() => {
    setConfirming(false)
    setSettleError(null)
  }, [activePending, lease, sessionId, active])

  useEffect(() => {
    if (active || !lease || !url || !/^(?:https?|cogent-preview):/iu.test(url)) {
      setPending(null)
      return
    }
    const api = window.cogent.browserControl
    if (!api?.pending) return
    let current = true
    void api.pending(sessionId, lease).then(item => {
      if (current) setPending(item)
    }).catch(() => {
      if (current) setPending(null)
    })
    return () => { current = false }
  }, [active, sessionId, lease, url])

  const settle = () => {
    if (active && notice.pendingSince) {
      setConfirming(false)
      respondControl(notice, 'settle')
      return
    }
    if (!pending || !lease || !window.cogent.browserControl?.settle) return
    setSettling(true)
    setSettleError(null)
    void window.cogent.browserControl.settle(sessionId, lease, pending.action).then(result => {
      if (result.settled) {
        setPending(null)
        setConfirming(false)
      } else {
        setSettleError('未能解除，请刷新后重试')
      }
    }).catch(() => setSettleError('核对失败，请重试')).finally(() => setSettling(false))
  }

  if (!active && !pending && (!back || lease === previous?.lease)) return null
  const label = confirming && activePending
    ? '请确认已在站点核对 ' + new Date(activePending).toLocaleString() + ' 的操作'
    : active
      ? paused ? '你已接管' : notice.title
      : pending
        ? '待人工核对 · ' + new Date(pending.timestamp).toLocaleString()
        : ''
  return <div data-browser-control className="flex h-8 shrink-0 items-center gap-1 border-b bg-muted/50 px-2 text-xs">
    <span role="status" title={settleError ?? label} className={settleError ? 'min-w-0 flex-1 truncate text-destructive' : 'min-w-0 flex-1 truncate'}>{settleError ?? label}</span>
    {!confirming && back && lease !== previous?.lease && <Button size="xs" variant="ghost" onClick={returnToPrevious}>回到上一页</Button>}
    {showSettle && (confirming ? <>
      <Button size="xs" variant="outline" disabled={settling} onClick={settle}>我已核对</Button>
      <Button size="xs" variant="ghost" disabled={settling} onClick={() => { setConfirming(false); setSettleError(null) }}>取消</Button>
    </> : <Button size="xs" variant="outline" onClick={() => { setConfirming(true); setSettleError(null) }}>核对结果</Button>)}
    {active && !confirming && <>
      <Button size="xs" variant="outline" onClick={() => respondControl(notice, paused ? 'resume' : 'take')}>{paused ? '交还' : '接管'}</Button>
      <Button size="xs" variant="ghost" onClick={() => respondControl(notice, 'stop')}>停止</Button>
    </>}
  </div>
}

export function BrowserControlShield({ lease, tabId }: { lease?: string; tabId: string }) {
  const notice = useBrowserControl(s => s.notice)
  const [pointer, setPointer] = useState<number | null>(null)
  if (pointer === null && (!notice || (notice.lease !== lease && !(notice.state === 'open' && notice.tabId === tabId)) || notice.state === 'paused')) return null
  return <button type="button" data-browser-shield aria-label="接管网页"
    className="absolute inset-0 z-20 cursor-pointer touch-none bg-transparent focus-visible:ring-2 focus-visible:ring-inset"
    onClick={() => { if (notice) respondControl(notice, 'take') }}
    onPointerDown={event => {
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      setPointer(event.pointerId)
      if (notice) respondControl(notice, 'take')
    }}
    onLostPointerCapture={() => setPointer(null)}
    onPointerUp={event => {
      event.preventDefault()
      setPointer(null)
    }}
    onPointerCancel={() => setPointer(null)}
    onWheel={() => { if (notice) respondControl(notice, 'take') }}
    onContextMenu={event => event.preventDefault()} />
}
