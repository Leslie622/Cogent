/**
 * guest 域 IPC：webview guest preload 的凭证入口（决定 23 票据生命周期的 main 侧）。
 *
 * 语义：guest preload 启动即来要票据（一次性 30s），main 是血缘全权的
 * 签发起点 —— 校验 sender 必须是 webview 型 guest（webview-policy 已在
 * will-attach-webview 硬化过它的配置），再经 HostManager 签发。
 * scope 保持 write wire 值，另绑当前文档的 Guest 主体；Host 只许可本主体创建的 ask 会话。
 * 导航、崩溃或销毁撤销旧主体，Host 代次变化不向新进程发送旧清理。
 */
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { documentGeneration, handleTrusted } from './trusted'
import { IPC, type GuestCredentialsResult } from '../../../shared/ipc'
import type { IpcDeps } from './context'
import { isTrustedAppGuest } from '../webview-policy'

export function registerGuestIpc(deps: IpcDeps): void {
  const bindings = new WeakMap<WebContents, { subjectId: string; document: number; host: number }>()
  const observed = new WeakSet<WebContents>()
  const revoke = (contents: WebContents): void => {
    const binding = bindings.get(contents)
    if (binding === undefined) return
    bindings.delete(contents)
    void deps.host.revokeCapability(binding.subjectId, binding.host).catch((error: unknown) => {
      console.error('[main] Guest 旧文档能力撤销失败:', error instanceof Error ? error.message : String(error))
    })
  }
  handleTrusted(IPC.guestCredentials, async (event): Promise<GuestCredentialsResult> => {
    // 信任边界：sender 是跨信任边界的外部页面环境（经硬化 webview），在此做
    // 唯一一次校验 —— 非 webview guest（主 UI preload 伪造调用等）直接拒
    if (!isTrustedAppGuest(event.sender) || event.senderFrame !== event.sender.mainFrame || event.sender.hostWebContents === null) {
      throw new Error('凭证入口仅对已登记的可信应用页面开放')
    }
    const port = deps.host.getHttpPort()
    if (port === undefined) {
      throw new Error('HTTP 门未开（引擎未就绪或未启用）')
    }
    const contents = event.sender
    if (!observed.has(contents)) {
      observed.add(contents)
      contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) revoke(contents) })
      contents.on('render-process-gone', () => revoke(contents))
      contents.once('destroyed', () => revoke(contents))
    }
    let binding = bindings.get(contents)
    const document = documentGeneration(contents), host = deps.host.getGeneration()
    if (binding === undefined || binding.document !== document || binding.host !== host) {
      revoke(contents)
      binding = { subjectId: randomUUID(), document, host }
      bindings.set(contents, binding)
    }
    const issued = await deps.host.issueCapability('write', { kind: 'guest', subjectId: binding.subjectId })
    if (bindings.get(contents) !== binding || documentGeneration(contents) !== binding.document || deps.host.getGeneration() !== binding.host) {
      await deps.host.revokeCapability(binding.subjectId, binding.host)
      throw new Error('Guest 签票期间文档已失效')
    }
    return { ticket: issued.ticket, expiresAt: issued.expiresAt, httpPort: port, scope: 'write' }
  })
}
