/** project 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import {
  ProtocolError,
  RpcErrorCode
} from '../../protocol'
import type { RuntimeRpcContext } from './context'
export function createProjectRpc(context: Pick<RuntimeRpcContext, "sessions" | "projects" | "notify">) {
  const { sessions, projects, notify } = context


  /** project.delete 入口校验：projectId 非空 string */
  async function handleProjectDelete(params: unknown) {
    const p = params as Partial<{ projectId: unknown }>
    if (typeof p.projectId !== 'string' || p.projectId.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.delete 需要 { projectId: string }')
    }
    const deleted = await sessions.deleteProject(p.projectId)
    if (deleted) notify('project.changed', { projectId: p.projectId })
    return { deleted }
  }


  /** project.setPinned 入口校验：projectId 非空 string + pinned 布尔。
      pinned 不校验会被 if(pinned) 当 false 静默取消置顶 —— 兜底掩盖非法状态（约定.md 1.2-6） */
  function handleProjectSetPinned(params: unknown) {
    const p = params as Partial<{ projectId: unknown; pinned: unknown }>
    if (typeof p.projectId !== 'string' || p.projectId.length === 0 || typeof p.pinned !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.setPinned 需要 { projectId: string, pinned: boolean }')
    }
    sessions.assertProjectAvailable(p.projectId)
    return { summary: projects.setPinned(p.projectId, p.pinned) }
  }


  /** project.create 校验非空 name/cwds；实际存在的根立即固定真实位置，离线声明待首次使用复核。 */
  function handleProjectCreate(params: unknown) {
    const p = params as Partial<{ name: unknown; cwds: unknown }>
    if (typeof p.name !== 'string' || p.name.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.create 需要 { name: string, cwds: string[] }')
    }
    if (
      !Array.isArray(p.cwds) ||
      p.cwds.length === 0 ||
      !p.cwds.every((c) => typeof c === 'string' && c.length > 0)
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.create 需要至少一个工作区目录（cwds: string[]）')
    }
    const cwds = p.cwds as string[]
    sessions.fileRoots.remember(cwds)
    return { summary: projects.create(p.name, cwds) }
  }


  /** project.rename 入口校验 */
  function handleProjectRename(params: unknown) {
    const p = params as Partial<{ projectId: unknown; name: unknown }>
    if (typeof p.projectId !== 'string' || p.projectId.length === 0 || typeof p.name !== 'string' || p.name.trim().length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.rename 需要 { projectId: string, name: string }')
    }
    sessions.assertProjectAvailable(p.projectId)
    return { summary: projects.rename(p.projectId, p.name) }
  }


  /** project.update 入口校验（编辑弹窗：改名 + 目录增删一次提交）：name/cwds
      口径与 create 完全一致（name 非空 + cwds ≥1 个非空 string，全量替换语义） */
  async function handleProjectUpdate(params: unknown) {
    const p = params as Partial<{ projectId: unknown; name: unknown; cwds: unknown }>
    if (
      typeof p.projectId !== 'string' ||
      p.projectId.length === 0 ||
      typeof p.name !== 'string' ||
      p.name.trim().length === 0
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.update 需要 { projectId: string, name: string, cwds: string[] }')
    }
    if (
      !Array.isArray(p.cwds) ||
      p.cwds.length === 0 ||
      !p.cwds.every((c) => typeof c === 'string' && c.length > 0)
    ) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'project.update 需要至少一个工作区目录（cwds: string[]）')
    }
    sessions.fileRoots.remember(p.cwds as string[])
    const summary = await sessions.updateProject(p.projectId, p.name, p.cwds as string[])
    notify('project.changed', { projectId: p.projectId, summary })
    return { summary }
  }
  return {
    handlers: new Map<string, (params: unknown) => unknown>([['project.list', () => projects.list()],
    ['project.directoryTarget', params => {
      const p = params as { projectId?: unknown; rootIndex?: unknown }
      if (typeof p.projectId !== 'string' || typeof p.rootIndex !== 'number' || !Number.isSafeInteger(p.rootIndex) || p.rootIndex < 0) throw new ProtocolError(RpcErrorCode.InvalidParams, '项目目录身份不合法')
      const root = projects.get(p.projectId)?.cwds[p.rootIndex]
      if (root === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '项目目录不存在或已移除')
      return sessions.fileRoots.target(root)
    }],
    ['project.create', handleProjectCreate],
    ['project.rename', handleProjectRename],
    ['project.update', handleProjectUpdate],
    ['project.delete', handleProjectDelete],
    ['project.setPinned', handleProjectSetPinned]])
  }
}
