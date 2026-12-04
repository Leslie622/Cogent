/** auth领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */


/**
 * HTTP 门 scope 档位（决定 23，阶段 2b）：readonly ⊂ write ⊂ admin 逐级包含；
 * 页面级会话归属由可选 CapabilityConstraints 收窄，不改变既有三档的含义。
 */
export type TokenScope = 'readonly' | 'write' | 'admin'

/** 仅受信宿主签发的页面主体；会话归属由 Host 记录，不接受页面自报会话清单。 */
export type CapabilityConstraints = {
  kind: 'guest'
  subjectId: string
} | { kind: 'external-mcp'; subjectId: string; allowWrites: boolean }

/** capability.issue（决定 23 票据签发入口；stdio 血缘 = main 专用语义，HTTP 门需 admin） */
export interface CapabilityIssueParams {
  scope: TokenScope
  constraints?: CapabilityConstraints
}

/** 仅 stdio 宿主可撤销指定页面主体的票据与长期 token。 */
export interface CapabilityRevokeParams { subjectId: string }

export interface CapabilityIssueResult {
  /** 一次性票据：32B base64url，30s TTL，/auth/exchange 消费即焚 */
  ticket: string
  /** epoch ms；过期即作废（zcode hostCapability 同款语义） */
  expiresAt: number
}
