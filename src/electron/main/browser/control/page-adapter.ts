/** 纯页面控制契约：解耦 Built-in BrowserTabRuntime/Tab 与共享控制内核，供内置页、IM3 薄壳与外部浏览器共用。 */
import type { NativeImage, WebContents } from 'electron'
import type { WebReferenceSource } from '../../../../protocol'
import { watchPageEffects } from './effects'
import type { BrowserTabRuntime } from '../runtime'
import { isSecretField, markSecretField, type PageOpening, type Tab } from '../state'
import type { Target } from './targets'

export type KeyEventPayload = {
  type: 'keyDown' | 'char' | 'keyUp'
  keyCode: string
  modifiers: Array<'alt' | 'control' | 'meta' | 'shift'>
}

export interface PageEffectSnapshot {
  windows: Array<'tab' | 'popup'>
  openings: PageOpening[]
  downloads: Array<{ id: string; name: string; state: string; received: number; total: number; choosingPath: boolean }>
}

export interface PageEffectWatcher {
  arm(): void
  read(): PageEffectSnapshot
  wait(signal: AbortSignal, timeout?: number): Promise<void>
  close(): void
}

export interface ControlledPage {
  readonly page: string
  readonly site: string
  readonly scope: string
  readonly lease: string
  readonly guest?: WebContents
  readonly referenceView: string
  readonly hasNativeBridge: boolean
  readonly colorScheme?: 'light' | 'dark' | 'system'
  readonly source?: 'im3' | 'external'
  readonly sourceRef?: WebReferenceSource
  url(): string
  isAlive(): boolean
  isLoadingMainFrame(): boolean
  readonly insertText?: (text: string) => Promise<void>
  readonly sendKeyEvent?: (event: KeyEventPayload) => void
  readonly captureFrame?: (signal: AbortSignal) => Promise<NativeImage>
  document(): number
  isSecret(identity: string): boolean
  markSecret(identity: string): void
  hasSecrets(): boolean
  controlUrl?(url: string): boolean
  activePrompt?(): ReturnType<BrowserTabRuntime['activePrompt']>
  timeline?(): NonNullable<Tab['controlTimeline']>
  diagnostics?(): NonNullable<Tab['controlDiagnostics']>
  saveScreenshotPng?(png: Buffer): Promise<{ path: string }>
  watchEffects?(actionId: string, startPaused?: boolean): PageEffectWatcher
  onObserved?(): void
}

export function fromBrowserTab(target: Target, runtime: BrowserTabRuntime): ControlledPage {
  const { tab } = target
  const guest = tab.guest!
  const lease = tab.state.lease
  const scope = target.source ? `${lease}:ref:${target.page}` : `${lease}:${tab.document}`
  return {
    page: target.page,
    site: target.site,
    scope,
    lease,
    guest,
    referenceView: tab.state.referenceView!,
    hasNativeBridge: Boolean(tab.hasNativeBridge),
    colorScheme: tab.colorScheme,
    ...(target.source && { sourceRef: target.source }),
    url: () => (guest.isDestroyed() ? '' : guest.getURL()),
    isAlive: () => !guest.isDestroyed(),
    isLoadingMainFrame: () => !guest.isDestroyed() && guest.isLoadingMainFrame(),
    insertText: text => guest.insertText(text),
    sendKeyEvent: event => { guest.sendInputEvent(event) },
    document: () => tab.document,
    isSecret: identity => isSecretField(tab, identity),
    markSecret: identity => markSecretField(tab, identity),
    hasSecrets: () => {
      const s = tab.secretFields
      return s !== undefined && s.document === tab.document && s.identities.size > 0
    },
    controlUrl: url => runtime.controlUrl(url),
    activePrompt: () => runtime.activePrompt(tab),
    timeline: () => tab.controlTimeline?.filter(entry => entry.document === tab.document).slice(-8) ?? [],
    diagnostics: () => tab.controlDiagnostics?.filter(entry => entry.document === tab.document && Date.now() - entry.at < 120000) ?? [],
    saveScreenshotPng: png => runtime.saveScreenshotPng(tab.owner, lease, png),
    watchEffects: (actionId, startPaused) => watchPageEffects(tab, guest, actionId, startPaused)
  }
}
