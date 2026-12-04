/** plugins 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import { isAbsolute } from 'node:path'
import {
  ProtocolError,
  RpcErrorCode,
  type PluginInstallParams,
  type PluginInstallResult,
  type PluginRevealResult
} from '../../protocol'
import type { RuntimeRpcContext } from './context'
export function createPluginsRpc(context: Pick<RuntimeRpcContext, "mcpRuntime" | "pluginStore">) {
  const { mcpRuntime, pluginStore } = context


  /** plugins.install（仅壳内）：主进程原生选择器给出的绝对路径直装；提交后刷新 MCP 池 */
  async function handlePluginsInstall(params: unknown): Promise<PluginInstallResult> {
    const p = params as Partial<PluginInstallParams> | null | undefined
    if (typeof p?.sourcePath !== 'string' || !isAbsolute(p.sourcePath)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'plugins.install 需要 { sourcePath: 绝对路径 string }')
    }
    const result = await pluginStore.install(p.sourcePath)
    await mcpRuntime.refresh()
    return result
  }


  /** plugins.revealTarget（仅壳内）：核验插件根真实路径供 shell.openPath */
  function handlePluginsRevealTarget(params: unknown): PluginRevealResult {
    const p = params as Partial<{ pluginId: unknown; cwd: unknown }> | null | undefined
    if (typeof p?.pluginId !== 'string' || p.pluginId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, 'plugins.revealTarget 需要 { pluginId: string }')
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) throw new ProtocolError(RpcErrorCode.InvalidParams, 'plugins.revealTarget 的 cwd 必须是非空 string')
    return { dir: pluginStore.revealTarget(p.pluginId, p.cwd) }
  }
  return {
    handlers: new Map<string, (params: unknown) => unknown>([['plugins.install', handlePluginsInstall],
    ['plugins.revealTarget', handlePluginsRevealTarget]])
  }
}
