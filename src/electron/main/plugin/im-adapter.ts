/** 将 IM3 SDK 对象转换为 Cogent 的页面展示与后台会话入口。 */
import type { ImHost } from '@im3/plugin-sdk'
import type { WebContents } from 'electron'
import type { ImSessionState } from '../../../protocol'
import { IM_IPC, type ImAccountDisplay, type ImChatTarget } from '../../../shared/im'
import { checkCurrentCaller, handleTrusted, isTrustedContents } from '../ipc/trusted'
import type { ImSessionSource } from '../host/manager'

export function createImAdapter(im: ImHost, signal: AbortSignal) {
  let revision = 0
  let baseUrl: string | null = null
  let available = false
  const sessions = new Set<(state: ImSessionState) => void>()
  const releases: Array<() => void> = []
  const state = (): ImSessionState => ({ revision, available })
  const publish = (authChanged: boolean): void => {
    const nextBase = signal.aborted ? null : im.config?.chatServer ?? null
    const ready = !!nextBase && im.status.auth === 'ready'
    if (!authChanged && nextBase === baseUrl && ready === available) return
    baseUrl = nextBase
    available = ready
    revision++
    for (const listener of sessions) listener(state())
  }
  const subscribe = (field: 'user' | 'config' | 'auth', listen: () => void): void => {
    const status = im.status[field]
    if (status !== 'denied' && status !== 'unsupported') releases.push(im.on(`${field}Changed`, listen))
  }
  const dispose = (): void => {
    available = false
    baseUrl = null
    revision++
    for (const listener of sessions) listener(state())
    sessions.clear()
    signal.removeEventListener('abort', dispose)
    for (const release of releases.splice(0)) release()
  }
  try {
    signal.throwIfAborted()
    subscribe('auth', () => publish(true))
    subscribe('config', () => publish(false))
    signal.addEventListener('abort', dispose, { once: true })
    publish(false)
  } catch (error) {
    dispose()
    throw error
  }
  const session = {
    state,
    subscribe(listener: (snapshot: ImSessionState) => void) {
      if (!signal.aborted) sessions.add(listener)
      return () => { sessions.delete(listener) }
    },
    read(expected: number) {
      if (signal.aborted || expected !== revision || !available || !baseUrl || baseUrl !== im.config?.chatServer) return null
      const accessToken = im.auth.getAccessToken()
      return accessToken ? { baseUrl, accessToken } : null
    }
  } satisfies ImSessionSource
  const account = (): ImAccountDisplay => {
    const status = signal.aborted ? 'unavailable' : im.status.user
    return { status, name: status === 'ready' ? im.user?.name ?? null : null }
  }
  return {
    session,
    bindPage(getPrimary: () => WebContents | null) {
      handleTrusted(IM_IPC.account, account)
      handleTrusted(IM_IPC.pickFile, () => im.native.pickFile(signal))
      handleTrusted(IM_IPC.captureScreen, () => im.native.captureScreen(signal))
      handleTrusted(IM_IPC.selectContacts, async (_event, options: { limit?: number } | undefined) => {
        const selected = await im.native.selectContacts(options, signal)
        checkCurrentCaller()
        return selected?.map(({ id, name }) => ({ id, name })) ?? null
      })
      handleTrusted(IM_IPC.openChat, (_event, target: ImChatTarget) => im.native.openChat(target, signal))
      subscribe('user', () => {
        const contents = getPrimary()
        if (contents && isTrustedContents(contents, ['main'])) contents.send(IM_IPC.changed, account())
      })
    }
  }
}
