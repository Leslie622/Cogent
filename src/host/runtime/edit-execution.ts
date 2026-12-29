/**
 * edit 工具的审批目标锁定包装：pi 1.12.0 的 edit 在写队列内重新调用 findFile(readCandidates)，
 * 同批并行 write + edit 时可能静默切换到新出现的更高优先拼写或备选拼写。
 * 放行后把 path 固定为审批绑定的本地绝对路径，并在 ops.access 内以非 ENOENT 拒绝任何偏移，
 * 阻止上游候选回退。
 */
import { constants, lstatSync } from 'node:fs'
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createEditToolDefinition, defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { ApprovedEditTarget } from '../kernel/approval-bridge'
import { approvalTargetIdentity, normalizeApprovalPath } from './write-boundary'

function localStatus(path: string): 'present' | 'missing' | 'error' {
  try {
    lstatSync(path)
    return 'present'
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
      ? 'missing'
      : 'error'
  }
}

function pathMatchKey(path: string): string {
  return normalizeApprovalPath(path) ?? (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))
}

export function createCogentEditTool(
  cwd: string,
  editTargets: ReadonlyMap<string, ApprovedEditTarget>
): ToolDefinition {
  const base = createEditToolDefinition(cwd)
  return defineTool({
    ...base,
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      const bound = editTargets.get(toolCallId)
      if (bound === undefined) {
        return Promise.reject(new Error('edit 审批目标缺失，已阻止执行，请重新发起工具调用'))
      }
      const boundKey = pathMatchKey(bound.candidate)
      const locked = createEditToolDefinition(cwd, {
        operations: {
          readFile: (path) => fsReadFile(path),
          writeFile: (path, content) => fsWriteFile(path, content, 'utf-8'),
          access: async (target) => {
            if (pathMatchKey(target) !== boundKey) {
              throw new Error('审批目标已锁定，拒绝切换到其他拼写候选')
            }
            const status = localStatus(bound.candidate)
            if (status !== bound.status) {
              throw new Error('审批目标状态在执行前已变化，已阻止编辑，请重新发起工具调用')
            }
            if (status === 'missing') {
              throw new Error(`审批目标文件不存在，已阻止切换到其他候选：${bound.candidate}`)
            }
            if (status === 'error') {
              throw new Error(`审批目标无法核验，已阻止编辑：${bound.candidate}`)
            }
            if (approvalTargetIdentity(bound.candidate, bound.cwd, 'write') !== bound.identity) {
              throw new Error('审批目标真实位置在执行前已变化，已阻止编辑，请重新发起工具调用')
            }
            try {
              await fsAccess(bound.candidate, constants.R_OK | constants.W_OK)
            } catch (error) {
              // 以非 ENOENT 报错终止 findFile，避免最后瞬间删除后回退到其他拼写。
              const reason = error instanceof Error ? error.message : String(error)
              throw new Error(`无法访问已绑定的审批目标 ${bound.candidate}: ${reason}`)
            }
          }
        }
      })
      return locked.execute(toolCallId, { ...params, path: bound.candidate }, signal, onUpdate, ctx)
    }
  })
}
