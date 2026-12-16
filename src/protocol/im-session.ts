/** Cogent Main 与 Node Host 的私有会话帧，只经同代 stdio。 */
export interface ImSessionState {
  readonly revision: number
  readonly available: boolean
}
export interface ImSessionRequest { requestId: string; revision: number }
export interface ImChatSession { baseUrl: string; accessToken: string }
export interface ImSessionResult extends ImSessionRequest { session: ImChatSession | null }
export interface ImSessionMethods {
  'im.session.state': { params: ImSessionState; result: { accepted: boolean } }
  'im.session.result': { params: ImSessionResult; result: { accepted: boolean } }
}

export function isImSessionState(value: unknown): value is ImSessionState {
  return typeof value === 'object' && value !== null && 'revision' in value &&
    typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    'available' in value && typeof value.available === 'boolean'
}
export function isImSessionRequest(value: unknown): value is ImSessionRequest {
  return typeof value === 'object' && value !== null && 'revision' in value &&
    typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    'requestId' in value && typeof value.requestId === 'string' && /^[a-f0-9-]{36}$/.test(value.requestId)
}
export function isImChatSession(value: unknown): value is ImChatSession {
  return typeof value === 'object' && value !== null && 'baseUrl' in value &&
    typeof value.baseUrl === 'string' && value.baseUrl.length > 0 && value.baseUrl.length <= 4096 &&
    'accessToken' in value && typeof value.accessToken === 'string' && /^[!-~]{1,16384}$/.test(value.accessToken)
}
