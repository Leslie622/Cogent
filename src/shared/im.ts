/** 主页面可见的 IM 账户展示与窗口操作。 */
export type ImAccountStatus = 'ready' | 'unavailable' | 'denied' | 'unsupported'
export interface ImAccountDisplay {
  readonly status: ImAccountStatus
  readonly name: string | null
}
export interface ImContact { readonly id: string; readonly name: string | null }
export type ImChatTarget = string | Readonly<{ conversationType: 'PRIVATE' | 'GROUP'; id: string; messageId?: string }>
export interface CogentImApi {
  getAccount(): ImAccountDisplay
  onAccountChanged(listener: (account: ImAccountDisplay) => void): () => void
  native: {
    pickFile(): Promise<string | null>
    captureScreen(): Promise<string | null>
    selectContacts(options?: { limit?: number }): Promise<readonly ImContact[] | null>
    openChat(target: ImChatTarget): Promise<void>
  }
}
export const NO_IM_ACCOUNT: ImAccountDisplay = Object.freeze({ status: 'unsupported', name: null })
export const IM_IPC = {
  account: 'im:account', changed: 'im:account-changed', pickFile: 'im:pick-file',
  captureScreen: 'im:capture-screen', selectContacts: 'im:select-contacts', openChat: 'im:open-chat'
} as const
