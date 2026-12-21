/** PromptManager 拥有本域资源与顺序，通过窄端口消费标签和窗口能力。 */
import { type IpcMainEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { type BrowserEvent } from '../../../shared/browser'
import type { Prompt, Tab } from './state'
interface Context {
  readonly send: (tab: Tab, event: BrowserEvent) => void
  readonly ownerForGuest: (guest: WebContents) => Tab | undefined
  readonly documents: Map<number, number>
  readonly tab: (owner: WebContents, lease: string) => Tab
}
export class PromptManager {
  constructor(private readonly context: Context) { }

  readonly prompts = new Map<string, Prompt>()

  cancelPrompts(tab: Tab): void {
    for (const [id, prompt] of this.prompts) if (prompt.tab === tab) {
      clearTimeout(prompt.timer); this.prompts.delete(id); for (const reply of prompt.replies) reply(null)
      this.context.send(tab, { type: 'prompt-cancel', lease: tab.state.lease, scopeId: tab.state.scopeId, tabId: tab.state.tabId, requestId: id })
    }
  }

  prompt(event: IpcMainEvent, message: string, defaultValue: string, kind: 'prompt' | 'alert' | 'confirm' = 'prompt'): void {
    const tab = this.context.ownerForGuest(event.sender)
    if (!tab || !tab.state.active || event.senderFrame !== event.sender.mainFrame) { event.returnValue = null; return }
    this.ask(tab, event.sender, kind, message, defaultValue, value => { event.returnValue = value })
  }

  ask(tab: Tab, sender: WebContents, kind: 'prompt' | 'alert' | 'confirm' | 'authentication', message: string, defaultValue: string, reply: (value: string | null) => void, key?: string): void {
    const document = this.context.documents.get(sender.id) ?? 0
    if (key) {
      const existing = [...this.prompts.values()].find(prompt => prompt.sender === sender && prompt.document === document && prompt.key === key)
      if (existing) { existing.replies.push(reply); return }
    }
    const id = randomUUID()
    const timer = setTimeout(() => {
      const prompt = this.prompts.get(id)
      if (prompt) { this.prompts.delete(id); for (const response of prompt.replies) response(null); this.context.send(tab, { type: 'prompt-cancel', lease: tab.state.lease, scopeId: tab.state.scopeId, tabId: tab.state.tabId, requestId: id }) }
    }, 120000)
    this.prompts.set(id, {
      tab, sender, kind, message: message.slice(0, 10000), defaultValue: defaultValue.slice(0, 10000),
      replies: [reply], timer, document, key
    })
    this.context.send(tab, { type: 'prompt', lease: tab.state.lease, scopeId: tab.state.scopeId, tabId: tab.state.tabId, requestId: id, kind, message: message.slice(0, 10000), defaultValue: defaultValue.slice(0, 10000) })
  }

  pendingForTab(tab: Tab): { kind: 'prompt' | 'alert' | 'confirm'; message: string; defaultValue: string } | undefined {
    for (const prompt of this.prompts.values()) {
      if (prompt.tab !== tab || prompt.kind === 'authentication') continue
      if (prompt.document !== this.context.documents.get(prompt.sender.id)) continue
      return { kind: prompt.kind, message: prompt.message.slice(0, 500), defaultValue: prompt.defaultValue.slice(0, 500) }
    }
    return undefined
  }

  hasAuthentication(tab: Tab): boolean {
    for (const prompt of this.prompts.values()) {
      if (prompt.tab === tab && prompt.kind === 'authentication' && prompt.document === this.context.documents.get(prompt.sender.id))
        return true
    }
    return false
  }

  answerForTab(tab: Tab, decision: 'accept' | 'dismiss', promptText?: string): { answered: boolean; kind?: 'prompt' | 'alert' | 'confirm' } {
    for (const [id, prompt] of this.prompts) {
      if (prompt.tab !== tab || prompt.kind === 'authentication') continue
      if (prompt.document !== this.context.documents.get(prompt.sender.id)) continue
      clearTimeout(prompt.timer)
      this.prompts.delete(id)
      const value = decision === 'dismiss' ? null : (prompt.kind === 'prompt' ? (promptText ?? prompt.defaultValue) : 'accepted')
      for (const reply of prompt.replies) reply(value)
      this.context.send(tab, { type: 'prompt-cancel', lease: tab.state.lease, scopeId: tab.state.scopeId, tabId: tab.state.tabId, requestId: id })
      return { answered: true, kind: prompt.kind }
    }
    return { answered: false }
  }

  promptReply(owner: WebContents, lease: string, requestId: string, value: string | null): void {
    const tab = this.context.tab(owner, lease), prompt = this.prompts.get(requestId)
    if (!prompt || prompt.tab !== tab || prompt.document !== this.context.documents.get(prompt.sender.id)) throw new Error('网页输入请求已失效')
    clearTimeout(prompt.timer); this.prompts.delete(requestId); for (const reply of prompt.replies) reply(value)
  }
}
