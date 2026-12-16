/** 独立入口持有的内存 IM 会话，按修订号向 Host 提供成对的地址和令牌。 */
import { isImChatSession, type ImChatSession, type ImSessionState } from '../../../protocol'
import type { ImSessionSource } from '../host/manager'

export class StandaloneImSession implements ImSessionSource {
  private current: ImChatSession | null = null
  private revision = 0
  private disposed = false
  private readonly listeners = new Set<(state: ImSessionState) => void>()

  state(): ImSessionState {
    return { revision: this.revision, available: this.current !== null }
  }

  read(revision: number): ImChatSession | null {
    return revision === this.revision ? this.current : null
  }

  subscribe(listener: (state: ImSessionState) => void): () => void {
    if (!this.disposed) this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  replace(session: ImChatSession | null): void {
    if (this.disposed) throw new Error('独立 IM 会话已释放')
    if (session !== null && !isImChatSession(session)) throw new Error('无效的 IM 会话')
    this.publish(session && Object.freeze({ baseUrl: session.baseUrl, accessToken: session.accessToken }))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try { this.publish(null) }
    finally { this.listeners.clear() }
  }

  private publish(session: ImChatSession | null): void {
    this.current = session
    this.revision++
    const snapshot = Object.freeze(this.state())
    for (const listener of this.listeners) listener(snapshot)
  }
}
