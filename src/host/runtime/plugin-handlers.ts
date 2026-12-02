/**
 * 插件座请求边界（docs/模块/插件座.md）：形状、项目身份在此核验，PluginStore 只消费已收窄的参数。
 * install / revealTarget 不在此注册（仅 main/ipc/plugins.ts 经 handleTrusted 原生弹窗后直调 store）。
 */
import { realpathSync } from 'node:fs'
import { z } from 'zod'
import { ProtocolError, RpcErrorCode } from '../../protocol'
import type { PluginStore } from './plugin-store'
import type { McpRuntimeManager } from './mcp-runtime'
import type { ProjectRegistry } from './project'

const text = z.string().trim().min(1)
const pluginId = z.string().trim().min(1).max(200)
const scope = z.object({ cwd: text.optional(), projectId: text.optional() })
const setEnabled = scope.extend({
  pluginId,
  scope: z.enum(['user', 'project']),
  value: z.enum(['enabled', 'disabled', 'inherit'])
})
const uninstall = z.object({ pluginId, deleteData: z.boolean().optional() })
const trust = z.object({
  projectId: text, cwd: text.optional(), pluginId, snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/), decision: z.enum(['trust', 'reject'])
})

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ProtocolError(RpcErrorCode.InvalidParams, parsed.error.message)
  return parsed.data
}

function pathIdentity(path: string): string {
  const result = realpathSync.native(path)
  return process.platform === 'win32' ? result.toLowerCase() : result
}

/** projectId 存在时 cwd 必须与项目主根一致（防把 A 项目的启停/信任写进 B 项目目录） */
function validateScope<T extends { cwd?: string; projectId?: string }>(value: T, projects: ProjectRegistry): T {
  if (value.projectId === undefined) return value
  const project = projects.get(value.projectId)
  if (!project) throw new ProtocolError(RpcErrorCode.InvalidParams, '插件：项目不存在')
  const cwd = value.cwd ?? project.cwds[0]
  if (pathIdentity(cwd) !== pathIdentity(project.cwds[0])) throw new ProtocolError(RpcErrorCode.InvalidParams, '插件：工作目录与项目主根不一致')
  return { ...value, cwd }
}

export function pluginHandlers(deps: { store: PluginStore; runtime: McpRuntimeManager; projects: ProjectRegistry }): Array<[string, (params: unknown) => unknown]> {
  let writes: Promise<unknown> = Promise.resolve()
  const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    const current = writes.then(operation)
    writes = current.then(() => undefined, () => undefined)
    return current
  }
  return [
    ['plugins.list', (value) => { const parsed = validateScope(parse(scope, value), deps.projects); return deps.store.list(parsed.cwd, parsed.projectId) }],
    ['plugins.read', (value) => { const parsed = validateScope(parse(scope.extend({ pluginId }), value), deps.projects); return deps.store.read(parsed.pluginId, parsed.cwd, parsed.projectId) }],
    // 提交落盘后刷新 MCP 连接池（插件投影随 McpConfigStore.resolve 活算），下一回合边界技能清单热刷新
    ['plugins.setEnabled', (value) => mutate(async () => {
      const parsed = parse(setEnabled, value)
      validateScope(parsed, deps.projects)
      deps.store.setEnabled({ pluginId: parsed.pluginId, scope: parsed.scope, cwd: parsed.cwd, value: parsed.value })
      await deps.runtime.refresh()
      return { ok: true as const }
    })],
    ['plugins.uninstall', (value) => mutate(async () => {
      const parsed = parse(uninstall, value)
      deps.store.uninstall(parsed)
      await deps.runtime.refresh()
      return { ok: true as const }
    })],
    ['plugins.refreshDevDir', (value) => mutate(async () => { parse(scope, value); deps.store.refreshDevDir(); await deps.runtime.refresh(); return { ok: true as const } })],
    ['plugins.trust.decide', (value) => mutate(async () => {
      const parsed = validateScope(parse(trust, value), deps.projects)
      if (parsed.cwd === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '插件信任需要项目工作目录')
      deps.store.decideTrust({ projectId: parsed.projectId, cwd: parsed.cwd, pluginId: parsed.pluginId, snapshotSha256: parsed.snapshotSha256, decision: parsed.decision }, deps.projects)
      await deps.runtime.refresh()
      return { ok: true as const }
    })]
  ]
}
