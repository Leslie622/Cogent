import type { BrowserWindow } from 'electron'
import type { HostManager } from '../host/manager'
import type { McpAppsSandbox } from '../sandbox-protocol'
import type { HtmlRenderDisplay } from '../html-render/display-protocol'

export interface IpcDeps {
  host: HostManager
  /** 主窗口引用（窗口域外的零星转发用；事件转发已广播化，见 ipc/engine.ts） */
  getWindow: () => BrowserWindow | null
  /** MCP Apps 沙箱（协议源 + 实例登记；缺省 = 未装配，相关 IPC 不注册） */
  mcpApps?: McpAppsSandbox
  /** 对话内 HTML 可视化的展示授权与协议源（缺省 = 未装配，相关 IPC 不注册） */
  htmlRender?: HtmlRenderDisplay
}
