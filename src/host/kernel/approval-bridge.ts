/** 审批回调端口；工厂与钩子只消费合同，避免互引实现。 */
export interface ApprovedEditTarget {
  readonly input: string
  readonly cwd: string
  readonly candidate: string
  readonly status: 'present' | 'missing' | 'error'
  readonly identity: string | undefined
}

export interface ApprovalDecision {
  block: boolean
  reason?: string
  /** edit 放行时绑定的实际目标，供并行执行与文件引用沿用，避免执行期重新挑选候选。 */
  editTarget?: ApprovedEditTarget
}

export interface ApprovalBridge {
  decide(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined
  ): Promise<ApprovalDecision>
}
