/** IM3 受信插件入口：只创建 Cogent 业务实例，不运行独立壳的 app/托盘/退出逻辑。 */
import type { NativeWorkspaceContext } from '@im3/plugin-sdk'
import { BrowserWindow, type Session, type WebContents } from 'electron'
import { join } from 'node:path'
import { acquireStorageLease, closeStorageLease } from '../../../node/storage-lease'
import { createShutdownTask } from '../../../node/shutdown'
import { inDesktopInstance, type DesktopInstance } from '../application/context'
import { createApplicationRuntime } from '../application/runtime'
import { handleTrusted, registerTrustedContents } from '../ipc/trusted'
import type { IpcDeps } from '../ipc/context'
import { installApplicationPermissionHandlers } from '../app-permissions'
import { IM3_HOST_IPC, type PresentationState } from '../../../shared/presentation'
import { IPC } from '../../../shared/ipc'

export async function activate(ctx: NativeWorkspaceContext<WebContents, BrowserWindow, Session>): Promise<() => Promise<void>> {
  const lifetime = new AbortController()
  const primary = ctx.views.primaryContents
  ctx.views.setWindowChrome('client')
  const uiSession = ctx.sessions.ui()
  // activate 失败时宿主收不到返回的释放器；先登记恢复入口，再获得写锁。
  let rollback: (() => Promise<void>) | undefined
  ctx.lifecycle.onDispose(() => rollback?.())
  const lease = await acquireStorageLease(ctx.paths.data, 'shell')
  rollback = () => closeStorageLease(lease)
  if (ctx.lifecycle.signal.aborted) { await rollback(); throw new Error('插件实例已停止') }
  const instance: DesktopInstance = {
    dataRoot: ctx.paths.data, resourcesRoot: ctx.development?.resourceRoot ?? join(ctx.paths.install, 'resources'),
    mainRoot: join(ctx.paths.install, 'out/main'), rendererRoot: join(ctx.paths.install, 'out/renderer'),
    rendererUrl: ctx.development?.rendererUrl, desktopUserData: ctx.desktopUserData,
    partitionPrefix: `im3-${ctx.identity.id}-${ctx.identity.accountScope}`,
    signal: AbortSignal.any([ctx.lifecycle.signal, lifetime.signal]), contents: new Set(), handlers: new Map(), disposers: [], uiSession,
    getContainer: contents => contents ? ctx.getContainer(contents) : ctx.views.getContainer(),
    controlWindow(contents, action) {
      if (contents === primary && ctx.views.getPresentation().mode === 'embedded') throw new Error('内嵌页面不能操作 IM3 窗口')
      const container = ctx.getContainer(contents)
      if (!container || container.isDestroyed()) throw new Error('页面容器不可用')
      if (action === 'close') container.close()
      else if (action === 'minimize') container.minimize()
      else if (container.isMaximized()) container.unmaximize()
      else container.maximize()
    },
    openWindow: id => ctx.windows.open(id === 'embedded' ? 'embedded-demo' : id),
    focus: () => ctx.views.focus(),
    trackChild: (window, parent) => ctx.trackChild(window, parent),
    withModal: (contents, operation) => ctx.withModal(contents, operation),
  }
  return inDesktopInstance(instance, async () => {
    const getWindow: IpcDeps['getWindow'] = () => {
      if (primary.isDestroyed() || instance.signal.aborted) return null
      // The IPC identity is the View document. Native dialog parents use the
      // distinct getNativeWindow port; this facade never enters an Electron API.
      return { webContents: primary, getContentSize: () => ctx.views.getSize(), isDestroyed: () => primary.isDestroyed() }
    }
    let application: ReturnType<typeof createApplicationRuntime> | undefined
    let disposed: Promise<void> | undefined
    let stop: (() => Promise<void>) | undefined
    const dispose = (): Promise<void> => {
      lifetime.abort()
      application?.revoke()
      stop ??= createShutdownTask([
        ...instance.disposers.splice(0).reverse().map((close, index) => ({ name: `实例资源 ${index}`, close })),
        { name: '业务装配', close: async () => { await application?.dispose() } },
      ])
      const drain = stop
      disposed ??= inDesktopInstance(instance, async () => {
        await drain()
        await closeStorageLease(lease)
      }).catch(error => { disposed = undefined; throw error })
      return disposed
    }
    rollback = dispose
    try {
      instance.disposers.push(ctx.views.subscribeContents((contents, role, url) => inDesktopInstance(instance, () => {
        registerTrustedContents(contents, role === 'console' ? 'console' : role === 'main' ? 'main' : 'embedded', url)
      })))
      application = createApplicationRuntime({ getWindow, getNativeWindow: () => ctx.views.getContainer() })
      const runtime = application
      if (ctx.development) instance.disposers.push(ctx.development.registerReloadHandler(async update => {
        if (!update.checkpoint || instance.signal.aborted) throw new Error('联调更新需要确认当前任务与输入状态')
        if (update.action !== 'restart-engine') return
        await runtime.replaceDevelopmentEntry(
          join(update.next.artifactRoot, 'out/main/host.js'), join(update.next.artifactRoot, 'out/main/office-worker.js'))
      }))
      installApplicationPermissionHandlers(instance.uiSession, () => primary)
      const presentation = (): PresentationState => ({ mode: ctx.views.getPresentation().mode, migrating: ctx.views.getPresentation().migrating === true })
      handleTrusted(IM3_HOST_IPC.get, presentation)
      handleTrusted(IM3_HOST_IPC.detach, async () => { await ctx.views.detach(); return presentation() })
      handleTrusted(IM3_HOST_IPC.attach, async () => { await ctx.views.attach(); return presentation() })
      handleTrusted(IM3_HOST_IPC.has, (_event, request: unknown) => {
        if (!request || typeof request !== 'object' || !('name' in request) || typeof request.name !== 'string') throw new Error('宿主能力名称非法')
        return ctx.imHost.status(request.name)
      })
      handleTrusted(IM3_HOST_IPC.invoke, (_event, request: unknown) => {
        if (!request || typeof request !== 'object' || !('name' in request) || typeof request.name !== 'string') throw new Error('宿主能力名称非法')
        return ctx.imHost.invoke(request.name, 'params' in request ? request.params : undefined, instance.signal)
      })
      instance.disposers.push(ctx.views.subscribePresentation(() => {
        if (instance.signal.aborted) return
        for (const contents of instance.contents) if (!contents.isDestroyed()) {
          contents.send(IM3_HOST_IPC.changed, presentation())
          contents.send(IPC.windowState, ctx.getContainer(contents)?.isMaximized() === true)
        }
      }))
      void application.start().catch(error => console.error('[cogent-plugin] 后端启动失败:', error))
      rollback = undefined
      return dispose
    } catch (error) {
      try { await dispose() }
      catch (failure) { throw new AggregateError([error, failure], 'Cogent 装配与回收失败') }
      throw error
    }
  })
}
