/** 通用凭据请求（docs/计划/通用凭据请求.md）：转换只含元数据与一次性句柄，明文不经事件或工具结果。 */
import type { SubagentOrigin } from './agents'

export type SecretDelivery = 'ref' | 'file'

/** 单个凭据字段（缺省 fields = 单值请求）。secret 缺省 true（掩码输入）。 */
export interface SecretFieldParam {
  name: string
  label: string
  placeholder?: string
  optional?: boolean
  secret?: boolean
}

/** 卡片创建事件：只带展示元数据与字段定义，绝不含用户输入值。 */
export interface SecretRequestedEvent {
  sessionId: string
  requestId: string
  label: string
  reason: string
  url?: string
  placeholder?: string
  delivery: SecretDelivery
  fields?: SecretFieldParam[]
  /** 子会话发起的凭据请求上浮到父会话面板 */
  source?: SubagentOrigin
}

export type SecretResolveStatus = 'saved' | 'declined' | 'cancelled' | 'timed_out'

/** 卡片收尾事件：只带状态，不带值、句柄或文件路径。 */
export interface SecretResolvedEvent {
  sessionId: string
  requestId: string
  status: SecretResolveStatus
}

/** 桌面 IPC 收到的回答载荷（requestId 在 IPC 信封外层）。 */
export type SecretRespondAnswer =
  | { action: 'save'; secret: string }
  | { action: 'save'; values: Record<string, string> }
  | { action: 'decline' }

/** secret.respond 参数：单值保存传 secret，多字段保存传 values（字段名 → 值），拒绝传 decline。 */
export type SecretRespondParams =
  | { requestId: string; action: 'save'; secret: string }
  | { requestId: string; action: 'save'; values: Record<string, string> }
  | { requestId: string; action: 'decline' }
