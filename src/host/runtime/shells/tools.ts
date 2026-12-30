/**
 * 后台 Shell 模型工具定义（M1，docs/计划/后台Shell作业方案.md §3）。
 * - shell_list（read）：列出本会话活跃、清理待确认和最近 20 条终态作业，提交后确认列表内的终态通知；
 * - shell_output（read）：非消费式尾部读取 + 可选 wait_ms 等待终态（M1 不声明 offset）；
 * - shell_stop（exec）：按完整 jobId 停止本会话作业，必须经过 exec 审批链。
 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { isShellJobTerminal, type ShellJobSummary } from '../../../protocol'
import type { BackgroundShellService } from './service'

export const SHELL_LIST_TOOL = 'shell_list'
export const SHELL_OUTPUT_TOOL = 'shell_output'
export const SHELL_STOP_TOOL = 'shell_stop'
export const SHELL_TOOLS = [SHELL_LIST_TOOL, SHELL_OUTPUT_TOOL, SHELL_STOP_TOOL] as const

const shellListParams = Type.Object({})

const shellOutputParams = Type.Object({
  job_id: Type.String({ description: 'Full background job ID returned by bash({ run_in_background: true }) or shell_list' }),
  offset: Type.Optional(Type.Number({ description: 'Byte offset into the persisted log file (non-negative integer). Omit for the latest tail snapshot.' })),
  max_bytes: Type.Optional(Type.Number({ description: 'Maximum bytes to return (4..65536, default 16384)' })),
  wait_ms: Type.Optional(Type.Number({ description: 'Wait for process exit only (0..60000 ms, default 0). Omit for running services.' }))
})

const shellStopParams = Type.Object({
  job_id: Type.String({ description: 'Full background job ID belonging to the current session' })
})

const listDefinition = {
  name: SHELL_LIST_TOOL,
  description: 'List active jobs, cleanup failures and up to 20 recent finished jobs in this session. Listed completions will not notify you again. Use shell_output for logs.',
  parameters: shellListParams
}
const outputDefinition = {
  name: SHELL_OUTPUT_TOOL,
  description: 'Read the latest output of a managed job, or pass offset to page through saved log bytes. Set wait_ms (0-60000) to wait for exit. A wait timeout leaves the job running.',
  parameters: shellOutputParams
}
const stopBehavior = process.platform === 'win32'
  ? 'Stops the Windows Job Object and checks for remaining processes.'
  : 'Sends SIGTERM to the process group, waits for exit and escalates to SIGKILL if needed.'
const stopDefinition = {
  name: SHELL_STOP_TOOL,
  description: `Stop a managed job by full jobId. ${stopBehavior} Use this for each managed service instead of a PID-based kill. Check port availability before restarting.`,
  parameters: shellStopParams
}

export function shellToolDeclarations(): Array<{ name: string; description: string; parameters: unknown }> {
  return [listDefinition, outputDefinition, stopDefinition]
}

export interface ShellToolsPort {
  service: BackgroundShellService
  sessionId: string
  isAllowed: () => boolean
  onDelivered: (callId: string, jobIds: string[]) => void
}

function formatSummaryLine(job: ShellJobSummary): string {
  const durationMs = Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt)
  const parts = [`${job.jobId} [${job.status}] ${durationMs}ms`]
  if (job.exitCode !== undefined && job.exitCode !== null) parts.push(`exit=${job.exitCode}`)
  if (job.signal !== undefined && job.signal !== null) parts.push(`signal=${job.signal}`)
  if (job.stopReason !== undefined) parts.push(`reason=${job.stopReason}`)
  if (job.controlLost) parts.push('controlLost=true')
  if (job.cleanupError !== undefined) parts.push(`cleanupError=${job.cleanupError}`)
  parts.push(`bytes=${job.totalBytes}${job.truncated ? '(truncated)' : ''}`)
  parts.push(`cwd=${job.cwd}`)
  parts.push(`cmd=${job.commandSummary}`)
  return parts.join(' | ')
}

export function formatBackgroundStartResult(summary: ShellJobSummary, outputTail?: string): string {
  const lines = [
    `Background job ${summary.status}: jobId=${summary.jobId}`,
    `cwd=${summary.cwd}`,
    `command=${summary.commandSummary}`
  ]
  if (isShellJobTerminal(summary.status)) {
    if (summary.exitCode !== undefined && summary.exitCode !== null) lines.push(`exitCode=${summary.exitCode}`)
    if (summary.signal !== undefined && summary.signal !== null) lines.push(`signal=${summary.signal}`)
    if (summary.stopReason !== undefined) lines.push(`stopReason=${summary.stopReason}`)
    if (outputTail) lines.push('', outputTail)
  } else {
    lines.push(`To stop this job, use shell_stop({"job_id":"${summary.jobId}"}). ${stopBehavior}`)
    lines.push('For service readiness, probe the endpoint directly. Read logs with shell_output without wait_ms. Set wait_ms only to wait for exit.')
  }
  return lines.join('\n')
}

export function createShellTools(port: ShellToolsPort): ToolDefinition[] {
  const assertAllowed = (): void => {
    if (!port.isAllowed()) {
      throw new Error('后台 Shell 工具仅允许受信桌面主会话使用')
    }
  }

  return [
    defineTool({
      ...listDefinition,
      label: SHELL_LIST_TOOL,
      execute(toolCallId) {
        if (!port.isAllowed()) {
          return Promise.reject(new Error('后台 Shell 工具仅允许受信桌面主会话使用'))
        }
        const { jobs, deliveredJobIds } = port.service.listForModel(port.sessionId)
        if (deliveredJobIds.length > 0) port.onDelivered(toolCallId, deliveredJobIds)
        const text = jobs.length === 0 ? '当前会话没有后台 Shell 作业。' : jobs.map(formatSummaryLine).join('\n')
        return Promise.resolve({ content: [{ type: 'text' as const, text }], details: { jobs } })
      }
    }),
    defineTool({
      ...outputDefinition,
      label: SHELL_OUTPUT_TOOL,
      async execute(toolCallId, params, signal) {
        assertAllowed()
        const input = params
        if (typeof input.job_id !== 'string' || input.job_id.trim() === '') {
          throw new Error('shell_output 需要有效的 job_id')
        }
        const { result, deliveredJobIds } = await port.service.readOutput({
          sessionId: port.sessionId,
          jobId: input.job_id.trim(),
          ...(input.offset !== undefined && { offset: input.offset }),
          ...(input.max_bytes !== undefined && { maxBytes: input.max_bytes }),
          ...(input.wait_ms !== undefined && { waitMs: input.wait_ms }),
          ...(signal !== undefined && { signal }),
          forModel: true
        })
        if (deliveredJobIds.length > 0) port.onDelivered(toolCallId, deliveredJobIds)
        const header = [
          `jobId=${result.jobId}`,
          `status=${result.status}`,
          ...(result.exitCode !== undefined && result.exitCode !== null ? [`exitCode=${result.exitCode}`] : []),
          ...(result.signal !== undefined && result.signal !== null ? [`signal=${result.signal}`] : []),
          ...(result.stopReason !== undefined ? [`reason=${result.stopReason}`] : []),
          ...(result.controlLost ? ['controlLost=true'] : []),
          ...(result.cleanupError !== undefined ? [`cleanupError=${result.cleanupError}`] : []),
          ...(result.source !== undefined ? [`source=${result.source}`] : []),
          ...(result.offset !== undefined ? [`offset=${result.offset}`] : []),
          ...(result.nextOffset !== undefined ? [`nextOffset=${result.nextOffset}`] : []),
          `totalBytes=${result.totalBytes}`,
          ...(result.logBytes !== undefined ? [`logBytes=${result.logBytes}`] : []),
          ...(result.logTruncated ? ['logTruncated=true'] : []),
          ...(result.logAvailable === false ? ['logAvailable=false'] : []),
          ...(result.logError !== undefined ? [`logError=${result.logError}`] : []),
          ...(result.truncated ? ['truncated=true'] : []),
          ...(result.timedOut ? ['waitTimedOut=true'] : [])
        ].join(' ')
        const text = result.text.length > 0 ? `${header}\n\n${result.text}` : `${header}\n(no output)`
        return { content: [{ type: 'text', text }], details: result }
      }
    }),
    defineTool({
      ...stopDefinition,
      label: SHELL_STOP_TOOL,
      async execute(toolCallId, params, signal) {
        assertAllowed()
        const input = params
        if (typeof input.job_id !== 'string' || input.job_id.trim() === '') {
          throw new Error('shell_stop 需要有效的 job_id')
        }
        const { summary, outputTail, deliveredJobIds } = await port.service.stop(
          port.sessionId,
          input.job_id.trim(),
          'model',
          signal
        )
        if (deliveredJobIds.length > 0) port.onDelivered(toolCallId, deliveredJobIds)
        const lines = [
          `jobId=${summary.jobId} status=${summary.status}`,
          ...(summary.exitCode !== undefined && summary.exitCode !== null ? [`exitCode=${summary.exitCode}`] : []),
          ...(summary.signal !== undefined && summary.signal !== null ? [`signal=${summary.signal}`] : []),
          ...(summary.stopReason !== undefined ? [`reason=${summary.stopReason}`] : []),
          ...(summary.controlLost ? ['controlLost=true'] : []),
          ...(summary.cleanupError !== undefined ? [`cleanupError=${summary.cleanupError}`] : [])
        ]
        if (summary.status === 'stopping') {
          lines.push('停止尚未确认，请稍后使用 shell_output 或 shell_stop 查询或重试。')
        } else if (summary.status === 'cleanup_failed' && summary.controlLost) {
          lines.push('监督进程已失联，受管进程可能仍在运行，无法继续通过 shell_stop 停止；会话删除、换根与回退将受限。')
        }
        if (outputTail.length > 0) lines.push('', outputTail)
        return { content: [{ type: 'text', text: lines.join('\n') }], details: summary }
      }
    })
  ]
}
