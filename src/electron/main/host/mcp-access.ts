/**
 * 对外 MCP 凭据写入（阶段 5a，决定 29）：Host 每次启动后，若设置开了
 * externalMcp.enabled，main 经现有签票链（stdio capability.issue，血缘
 * 全权）→ /auth/exchange 换长期 token → 原子写 <storageRoot>/mcp-access.json
 * （{port, token, scope}）。cogent-mcp 进程每次工具调用重读此文件 ——
 * Host 重启换 token/换端口无需通知它（docs/模块/对外MCP.md）。
 *
 * 关闭态卫生：enabled=false（含从未开）时**删除**遗留文件 —— token 虽随
 * Host 生死，但 Host 还活着时关闭开关若不删，旧 write 档 token 在下次
 * 重启前仍然有效（设置改了 ≠ 凭据自动失效）。
 */
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { HostManager } from './manager'
import { readSettingsFile } from '../ipc/settings'
import { ensureRoot, storageRoot, writeFileAtomic } from '../storage-root'

export const EXCHANGE_TIMEOUT_MS = 5000
export const EXTERNAL_MCP_SUBJECT = 'external-mcp'
const refreshes = new WeakMap<HostManager, Promise<void>>()

/** 手编配置同样支持运行期降权/关闭；只比较此配置，普通偏好写入不轮换token。 */
export function watchMcpAccessSettings(host: HostManager, signal?: AbortSignal): () => Promise<void> {
  let previous = JSON.stringify(readSettingsFile().externalMcp)
  let stopped = false
  const changed = (): void => {
    if (stopped || signal?.aborted) return
    const current = JSON.stringify(readSettingsFile().externalMcp)
    if (current === previous) return
    previous = current
    void refreshMcpAccessFile(host, signal).catch(error => console.error('[main] 对外 MCP 设置刷新失败:', error))
  }
  // 手编 settings.json 是低频操作；轮询同时覆盖“文件尚不存在→首次创建”和 Linux 上
  // watchFile 对不存在路径不触发的问题，1 秒成本可忽略，且 unref 不阻止退出。
  const timer = setInterval(changed, 1000)
  timer.unref()
  const stop = (): Promise<void> => {
    stopped = true
    clearInterval(timer)
    signal?.removeEventListener('abort', onAbort)
    return refreshes.get(host) ?? Promise.resolve()
  }
  const onAbort = (): void => { void stop() }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) void stop()
  return stop
}

function accessFilePath(): string {
  return join(storageRoot(), 'mcp-access.json')
}

/** 退出卫生：由生命周期 owner 等刷新结束后调用；删除失败必须汇入清理结果。 */
export function clearMcpAccessFile(): void {
  if (!existsSync(accessFilePath())) return
  unlinkSync(accessFilePath())
}

/**
 * 刷新（或清除）对外 MCP 凭据文件。在 Host 启动成功后调用；全程 best-effort
 * —— 凭据写不进去不该影响引擎链路，失败留 console 痕迹（外部世界边界，
 * 约定.md §1.1）。
 */
export function refreshMcpAccessFile(host: HostManager, signal?: AbortSignal): Promise<void> {
  const operation = (refreshes.get(host) ?? Promise.resolve()).then(() => refreshNow(host, signal))
  refreshes.set(host, operation.catch(() => {}))
  return operation
}

async function refreshNow(host: HostManager, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  const generation = host.getGeneration()
  const settings = readSettingsFile()
  // 先撤销旧主体：删access文件不足以使已复制token、未兑换票据和已有WS失效。
  try { await host.revokeCapability(EXTERNAL_MCP_SUBJECT, generation) }
  catch (error) { clearMcpAccessFile(); console.error('[main] 对外 MCP 委托撤销失败:', (error as Error).message); return }
  if (signal?.aborted) return
  if (settings.externalMcp?.enabled !== true) {
    if (existsSync(accessFilePath())) {
      try {
        unlinkSync(accessFilePath())
      } catch (error) {
        console.error('[main] 对外 MCP 已关闭但凭据文件删除失败:', (error as Error).message)
      }
    }
    return
  }
  const port = host.getHttpPort()
  if (port === undefined) {
    console.error('[main] 对外 MCP 已启用但 HTTP 门端口未知（引擎未就绪？），本轮不写凭据')
    return
  }
  const scope = settings.externalMcp.allowWrites ? 'write' : 'readonly'
  try {
    // 签票（stdio 血缘）→ 票据换 token：与 guest 页面同一条 2b/2c 量产链，
    // 不新增任何鉴权原语；token 随 Host 进程生死（auth.ts 无 exp 是有意的）
    const issued = await host.issueCapability(scope, { kind: 'external-mcp', subjectId: EXTERNAL_MCP_SUBJECT, allowWrites: scope === 'write' })
    // 本机回环也不信任对方一定及时应答：Host 刚起或正在关停时 exchange 可能挂住，不能拖住启动链。
    const response = await fetch(`http://127.0.0.1:${port}/auth/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: issued.ticket }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)]) : AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)
    })
    if (!response.ok) throw new Error(`exchange HTTP ${response.status}`)
    const exchanged = (await response.json()) as { token: string }
    if (signal?.aborted || host.getGeneration() !== generation || host.getStatus().state !== 'running') return
    if (JSON.stringify(readSettingsFile().externalMcp) !== JSON.stringify(settings.externalMcp)) {
      await host.revokeCapability(EXTERNAL_MCP_SUBJECT, generation)
      clearMcpAccessFile()
      return
    }
    ensureRoot()
    writeFileAtomic(accessFilePath(), JSON.stringify({ port, token: exchanged.token, scope }, null, 2), { mode: 0o600 })
    console.log(`[main] 对外 MCP 凭据已写入（scope=${scope}, port=${port}）: ${accessFilePath()}`)
  } catch (error) {
    console.error('[main] 对外 MCP 凭据写入失败:', (error as Error).message)
  }
}
