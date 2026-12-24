/** skills 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import {
  ProtocolError,
  RpcErrorCode,
  type SkillExportParams,
  type SkillImportParams,
  type SkillImportResult,
  type SkillListResult,
  type SkillReadResult,
  type SkillRevealResult,
  type SkillSaveParams,
  type SkillScope,
  type SkillSetEnabledParams,
  type SkillWriteResult
} from '../../protocol'
import type { RuntimeRpcContext } from './context'
import { filterIm3GuideSkills } from '../runtime/skills/prompt'
export function createSkillsRpc(
  context: Pick<RuntimeRpcContext, 'skillStore'> & { readonly isIm3GuideEnabled?: () => boolean }
) {
  const { skillStore } = context


  /** skills.* 可写作用域校验（save/delete/setEnabled/import：scope=user|project）。 */
  function writableSkillScope(params: unknown): { scope: 'user' | 'project'; cwd: string | undefined } {
    const p = params as Partial<{ scope: unknown; cwd: unknown }>
    if (p.scope !== 'user' && p.scope !== 'project') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 需要 scope: user|project')
    }
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 的 cwd 必须是非空 string')
    }
    return { scope: p.scope, cwd: p.cwd }
  }


  /** skills.* 目标校验（read/export/reveal 允许 bundled；写操作由 allowBundled=false 收紧）。 */
  function skillTarget(params: unknown, allowBundled: boolean): { scope: SkillScope; cwd: string | undefined; name: string } {
    const p = params as Partial<{ scope: unknown; cwd: unknown; name: unknown }>
    const validScope =
      p.scope === 'user' || p.scope === 'project' || (allowBundled && p.scope === 'bundled')
    if (!validScope) {
      throw new ProtocolError(
        RpcErrorCode.InvalidParams,
        allowBundled ? 'skills.* 需要 scope: user|project|bundled' : 'skills.* 需要 scope: user|project'
      )
    }
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 的 cwd 必须是非空 string')
    }
    if (typeof p.name !== 'string' || p.name.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.* 需要 name: string')
    }
    return { scope: p.scope as SkillScope, cwd: p.cwd, name: p.name }
  }


  function handleSkillsSave(params: unknown): SkillWriteResult {
    const p = params as Partial<SkillSaveParams>
    const target = skillTarget(params, false)
    if (typeof p.description !== 'string' || p.description.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 需要 description: string')
    }
    if (typeof p.body !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 需要 body: string（可为空串）')
    }
    if (p.whenToUse !== undefined && typeof p.whenToUse !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 whenToUse 必须是 string')
    }
    if (p.manualOnly !== undefined && typeof p.manualOnly !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 manualOnly 必须是 boolean')
    }
    if (p.userInvocable !== undefined && typeof p.userInvocable !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 userInvocable 必须是 boolean')
    }
    if (p.argumentHint !== undefined && typeof p.argumentHint !== 'string') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.save 的 argumentHint 必须是 string')
    }
    skillStore.save(target.scope as 'user' | 'project', target.cwd, target.name, p.description, p.body, {
      whenToUse: p.whenToUse,
      manualOnly: p.manualOnly,
      userInvocable: p.userInvocable,
      argumentHint: p.argumentHint
    })
    return { ok: true as const }
  }


  function handleSkillsList(params: unknown): SkillListResult {
    const p = params as Partial<{ cwd: unknown }>
    if (p.cwd !== undefined && (typeof p.cwd !== 'string' || p.cwd.length === 0)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.list 的 cwd 必须是非空 string')
    }
    const result = skillStore.list(p.cwd)
    return {
      ...result,
      skills: filterIm3GuideSkills(result.skills, context.isIm3GuideEnabled?.() ?? false)
    }
  }


  function handleSkillsDelete(params: unknown): SkillWriteResult {
    const target = skillTarget(params, false)
    skillStore.delete(target.scope, target.cwd, target.name)
    return { ok: true as const }
  }


  function handleSkillsRead(params: unknown): SkillReadResult {
    const target = skillTarget(params, true)
    return skillStore.read(target.scope, target.cwd, target.name)
  }


  function handleSkillsSetEnabled(params: unknown): SkillWriteResult {
    const p = params as Partial<SkillSetEnabledParams>
    const target = skillTarget(params, false)
    if (p.value !== 'enabled' && p.value !== 'disabled' && p.value !== 'inherit') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.setEnabled 需要 value: enabled|disabled|inherit')
    }
    skillStore.setEnabled(target.scope as 'user' | 'project', target.cwd, target.name, p.value)
    return { ok: true as const }
  }


  function handleSkillsImport(params: unknown): Promise<SkillImportResult> {
    const p = params as Partial<SkillImportParams>
    const { scope, cwd } = writableSkillScope(params)
    if (typeof p.sourcePath !== 'string' || p.sourcePath.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.import 需要 sourcePath: string')
    }
    if (p.overwrite !== undefined && typeof p.overwrite !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.import 的 overwrite 必须是 boolean')
    }
    return skillStore.importFromPath(scope, cwd, p.sourcePath, p.overwrite === true)
  }


  function handleSkillsExport(params: unknown): SkillWriteResult {
    const p = params as Partial<SkillExportParams>
    const target = skillTarget(params, true)
    if (typeof p.destinationPath !== 'string' || p.destinationPath.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'skills.export 需要 destinationPath: string')
    }
    skillStore.exportToZip(target.scope, target.cwd, target.name, p.destinationPath)
    return { ok: true as const }
  }


  function handleSkillsRevealTarget(params: unknown): SkillRevealResult {
    const target = skillTarget(params, true)
    return { dir: skillStore.revealDir(target.scope, target.cwd, target.name) }
  }
  return {
    handlers: new Map<string, (params: unknown) => unknown>([['skills.list', handleSkillsList],
    ['skills.read', handleSkillsRead],
    ['skills.save', handleSkillsSave],
    ['skills.delete', handleSkillsDelete],
    ['skills.setEnabled', handleSkillsSetEnabled],
    ['skills.import', handleSkillsImport],
    ['skills.export', handleSkillsExport],
    ['skills.revealTarget', handleSkillsRevealTarget]])
  }
}
