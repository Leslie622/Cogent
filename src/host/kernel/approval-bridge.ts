/** 审批回调端口；工厂与钩子只消费合同，避免互引实现。 */
export interface ApprovalBridge {
  decide(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined
  ): Promise<{ block: boolean; reason?: string }>
}
