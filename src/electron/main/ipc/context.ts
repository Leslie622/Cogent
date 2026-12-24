import type { BrowserWindow } from 'electron'
import type { HostManager } from '../host/manager'
import type { McpAppsSandbox } from '../sandbox-protocol'
import type { HtmlRenderDisplay } from '../html-render/display-protocol'
import type { Im3PageRegistry } from '../browser/im3/discovery'
import type { ExternalBrowserManager } from '../browser/external/manager'

export interface IpcDeps {
  host: HostManager
  /** 主窗口引用（窗口域外的零星转发用；事件转发已广播化，见 ipc/engine.ts） */
  getWindow: () => Pick<BrowserWindow, 'webContents' | 'getContentSize' | 'isDestroyed'> | null
  /** 原生模态操作在动作发生时解析当前容器；View 的身份窗口与容器分开。 */
  getNativeWindow?: () => BrowserWindow | null
  /** MCP Apps 沙箱（协议源 + 实例登记；缺省 = 未装配，相关 IPC 不注册） */
  mcpApps?: McpAppsSandbox
  /** 对话内 HTML 可视化的展示授权与协议源（缺省 = 未装配，相关 IPC 不注册） */
  htmlRender?: HtmlRenderDisplay
  /** IM3 插件态业务页发现注册表（缺省 = 独立版，不挂载 IM3 页面能力） */
  im3Browser?: Im3PageRegistry
  /** P6 外部浏览器管理器（registerIpc 统一带 userData/channel/protectedPorts 构造并下发）。 */
  externalBrowser?: ExternalBrowserManager
}
export function nativeWindow(deps: Pick<IpcDeps, 'getWindow' | 'getNativeWindow'>): BrowserWindow | null {
  // Standalone supplies a real BrowserWindow; plugins supply the distinct port.
  return deps.getNativeWindow ? deps.getNativeWindow() : deps.getWindow() as BrowserWindow | null
}
