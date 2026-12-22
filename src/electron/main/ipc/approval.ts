/**
 * approval 域 IPC：审批裁决的宿主专属通道（docs/模块/审批与权限.md）。
 *
 * 为什么不走 engine:request 通用代理：架构.md「关键数据旅程」既定意图「宿主侧裁决不经
 * renderer 通用代理」—— 审批是安全边界，通道显式独立（一条通道一个 method，
 * 白名单天然收窄到 approval.respond 本身）；引擎侧它仍是普通协议 method，
 * 其他宿主（冒烟脚本）照常直驱。
 *
 * 事件侧（approval.request 引擎 → renderer）不走本文件：广播是既有语义
 * （ipc/engine.ts 的 setEventSink 全窗口转发，主窗口渲染审批卡）。
 */
import { handleTrusted } from './trusted'
import { IPC } from '../../../shared/ipc'
import { parseSecretRespondParams } from '../../../shared/secrets'
import type { IpcDeps } from './context'

export function registerApprovalIpc({ host }: IpcDeps): void {
  // 信任边界：renderer 不可信 —— 载荷形状在此收窄（业务校验在引擎 dispatch）。
  // optional 的 message（拒绝附言）/ always（落工作区级规则）/ switchMode
  // （允许并切换为）带了就约束形状，语义矛盾在引擎入口拦 ——
  // 这里只管传输形状
  handleTrusted(IPC.approvalRespond, async (_event, raw: unknown) => {
    const payload = raw as {
      requestId: unknown
      approved: unknown
      message?: unknown
      always?: unknown
      switchMode?: unknown
      mcpAlways?: unknown
    }
    if (typeof payload.requestId !== 'string' || payload.requestId.length === 0 || typeof payload.approved !== 'boolean') {
      throw new Error('approval:respond 非法调用：需要 { requestId: string, approved: boolean }')
    }
    if (payload.message !== undefined && typeof payload.message !== 'string') {
      throw new Error('approval:respond 非法调用：message 必须是 string')
    }
    if (payload.always !== undefined && payload.always !== 'workspace') {
      throw new Error("approval:respond 非法调用：always 只支持 'workspace'")
    }
    if (payload.mcpAlways !== undefined && payload.mcpAlways !== 'tool' && payload.mcpAlways !== 'server-readonly') {
      throw new Error("approval:respond 非法调用：mcpAlways 只支持 'tool' | 'server-readonly'")
    }
    if (
      payload.switchMode !== undefined &&
      payload.switchMode !== 'auto' &&
      payload.switchMode !== 'autonomous'
    ) {
      throw new Error("approval:respond 非法调用：switchMode 只支持 'auto' | 'autonomous'")
    }
    return host.request('approval.respond', {
      requestId: payload.requestId,
      approved: payload.approved,
      ...(payload.message !== undefined && { message: payload.message }),
      ...(payload.always !== undefined && { always: payload.always }),
      ...(payload.mcpAlways !== undefined && { mcpAlways: payload.mcpAlways }),
      ...(payload.switchMode !== undefined && { switchMode: payload.switchMode })
    })
  })

  // ask_user 作答（交互座 4c-2）：approvalRespond 同款宿主侧人机裁决通道。
  // 信任边界同上：载荷形状在此收窄，业务配对校验在引擎 dispatch
  handleTrusted(IPC.questionRespond, async (_event, raw: unknown) => {
    const payload = raw as { requestId: unknown; answers: unknown }
    if (typeof payload.requestId !== 'string' || payload.requestId.length === 0 || !Array.isArray(payload.answers)) {
      throw new Error('question:respond 非法调用：需要 { requestId: string, answers: (string|string[])[] }')
    }
    const answers: Array<string | string[]> = []
    for (const answer of payload.answers) {
      const ok = typeof answer === 'string' || (Array.isArray(answer) && answer.every((a) => typeof a === 'string'))
      if (!ok) {
        throw new Error('question:respond 非法调用：answers 元素必须是 string 或 string[]')
      }
      answers.push(answer)
    }
    return host.request('question.respond', { requestId: payload.requestId, answers })
  })

  // 通用凭据请求：保存/拒绝挂起中的私密凭据卡。信任边界在此复用共享严格校验，
  // 凭据值只经本专属通道与私有 stdio 送往 Host，不穿越通用 engine 代理。
  handleTrusted(IPC.secretRespond, async (_event, raw: unknown) => {
    let params
    try { params = parseSecretRespondParams(raw) }
    catch (error) {
      throw new Error(`secret:respond 非法调用：${error instanceof Error ? error.message : '载荷无效'}`)
    }
    return host.request('secret.respond', params)
  })

  // 方案裁决（交互座 4c-3）：同款宿主侧人机裁决通道。信任边界同上
  handleTrusted(IPC.planRespond, async (_event, raw: unknown) => {
    const payload = raw as { requestId: unknown; approved: unknown; switchMode?: unknown; message?: unknown }
    if (typeof payload.requestId !== 'string' || payload.requestId.length === 0 || typeof payload.approved !== 'boolean') {
      throw new Error('plan:respond 非法调用：需要 { requestId: string, approved: boolean }')
    }
    if (payload.message !== undefined && typeof payload.message !== 'string') {
      throw new Error('plan:respond 非法调用：message 必须是 string')
    }
    if (
      payload.switchMode !== undefined &&
      payload.switchMode !== 'ask' &&
      payload.switchMode !== 'auto' &&
      payload.switchMode !== 'autonomous'
    ) {
      throw new Error("plan:respond 非法调用：switchMode 只支持 'ask' | 'auto' | 'autonomous'")
    }
    return host.request('plan.respond', {
      requestId: payload.requestId,
      approved: payload.approved,
      ...(payload.switchMode !== undefined && { switchMode: payload.switchMode }),
      ...(payload.message !== undefined && { message: payload.message })
    })
  })
}
