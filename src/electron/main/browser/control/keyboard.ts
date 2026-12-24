/** 键盘映射与通道选择：主框架/同进程框架优先走可选本地 sendKeyEvent 防漏进宿主；跨进程 iframe 与外部页走 CDP。 */
import type { WebContents } from 'electron'
import type { BrowserModifier } from '../../../../protocol'
import type { FrameLayout, FrameSpace } from '../inspection/frames'
import type { FrameWorld, GuestInspector } from '../inspection/inspector'
import type { KeyEventPayload } from './page-adapter'

export type KeyEventSender = (event: KeyEventPayload) => void

const MODIFIER_BITS: Record<BrowserModifier, number> = {
  Alt: 1,
  Control: 2,
  ControlOrMeta: process.platform === 'darwin' ? 4 : 2,
  Meta: 4,
  Shift: 8
}

interface KeyDef { key: string; code?: string; windowsVirtualKeyCode?: number; text?: string }

const KEY_MAP: Partial<Record<string, KeyDef>> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Insert: { key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45 },
  F1: { key: 'F1', code: 'F1', windowsVirtualKeyCode: 112 },
  F2: { key: 'F2', code: 'F2', windowsVirtualKeyCode: 113 },
  F3: { key: 'F3', code: 'F3', windowsVirtualKeyCode: 114 },
  F4: { key: 'F4', code: 'F4', windowsVirtualKeyCode: 115 },
  F5: { key: 'F5', code: 'F5', windowsVirtualKeyCode: 116 },
  F6: { key: 'F6', code: 'F6', windowsVirtualKeyCode: 117 },
  F7: { key: 'F7', code: 'F7', windowsVirtualKeyCode: 118 },
  F8: { key: 'F8', code: 'F8', windowsVirtualKeyCode: 119 },
  F9: { key: 'F9', code: 'F9', windowsVirtualKeyCode: 120 },
  F10: { key: 'F10', code: 'F10', windowsVirtualKeyCode: 121 },
  F11: { key: 'F11', code: 'F11', windowsVirtualKeyCode: 122 },
  F12: { key: 'F12', code: 'F12', windowsVirtualKeyCode: 123 }
}

const KEY_ALIASES: Partial<Record<string, string>> = {
  return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape',
  tab: 'Tab', space: 'Space', ' ': 'Space', backspace: 'Backspace', del: 'Delete', delete: 'Delete',
  up: 'ArrowUp', arrowup: 'ArrowUp', down: 'ArrowDown', arrowdown: 'ArrowDown',
  left: 'ArrowLeft', arrowleft: 'ArrowLeft', right: 'ArrowRight', arrowright: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert'
}

const SEND_INPUT_KEY_CODES: Partial<Record<string, string>> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Space: 'Space'
}

const SEND_INPUT_MODIFIERS: Array<[number, 'alt' | 'control' | 'meta' | 'shift']> = [
  [1, 'alt'],
  [2, 'control'],
  [4, 'meta'],
  [8, 'shift']
]

export function modifierMask(mods?: readonly BrowserModifier[]): number {
  if (!mods?.length) return 0
  let bits = 0
  for (const mod of mods) bits |= MODIFIER_BITS[mod]
  return bits
}

export function resolveKey(raw: string): KeyDef {
  const trimmed = raw === ' ' ? 'Space' : raw.trim()
  const canonical = KEY_ALIASES[trimmed.toLowerCase()] ?? trimmed
  const mapped = KEY_MAP[canonical]
  if (mapped) return mapped
  if (/^[a-z]$/i.test(canonical)) {
    const upper = canonical.toUpperCase()
    return { key: canonical, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: canonical }
  }
  if (/^[0-9]$/.test(canonical)) {
    return { key: canonical, code: `Digit${canonical}`, windowsVirtualKeyCode: canonical.charCodeAt(0), text: canonical }
  }
  return { key: canonical, ...(canonical.length === 1 && { text: canonical }) }
}

function keyChar(def: KeyDef, mask: number): string | undefined {
  if (mask & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta)) return undefined
  if (!def.text) return undefined
  if ((mask & MODIFIER_BITS.Shift) && /^[a-z]$/i.test(def.text)) return def.text.toUpperCase()
  return def.text
}

/** 从根框架沿活动 iframe 链定位实际持有焦点的框架世界（支持跨进程 iframe）。 */
export async function resolveFocusedWorld(layout: FrameLayout, root: FrameSpace): Promise<FrameWorld> {
  let space = root
  for (let depth = 0; depth < 8; depth++) {
    const focused = await layout.inspector.query(space.world, 'focusedElement').catch(() => null)
    if (!focused?.frame) return space.world
    const child = await layout.child(space, focused.id).catch(() => undefined)
    if (!child) return space.world
    space = child
  }
  return space.world
}

export async function dispatchKeyPress(
  inspector: GuestInspector,
  target: WebContents | KeyEventSender | undefined,
  world: FrameWorld,
  rawKey: string,
  modifiers: readonly BrowserModifier[] | undefined,
  check: () => void,
  dispatched?: () => void
): Promise<void> {
  const def = resolveKey(rawKey)
  const mask = modifierMask(modifiers)
  const text = keyChar(def, mask)
  const sendLocal = typeof target === 'function' ? target : target ? (event: KeyEventPayload) => target.sendInputEvent(event) : undefined

  if (world.session || !sendLocal) {
    const hasShortcut = (mask & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta)) !== 0
    const modParams = mask > 0 ? { modifiers: mask } : {}
    const base = {
      key: def.key,
      ...(def.code !== undefined && { code: def.code }),
      ...(def.windowsVirtualKeyCode !== undefined && { windowsVirtualKeyCode: def.windowsVirtualKeyCode, nativeVirtualKeyCode: def.windowsVirtualKeyCode }),
      ...modParams
    }
    check()
    dispatched?.()
    await inspector.input(world, 'Input.dispatchKeyEvent', {
      type: !hasShortcut && text ? 'keyDown' : 'rawKeyDown',
      ...base,
      ...(!hasShortcut && text ? { text, unmodifiedText: text } : {})
    })
    check()
    await inspector.input(world, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    return
  }

  // Electron <webview> 主框架的 CDP Input.dispatchKeyEvent 按整个窗口焦点路由，容易漏进聊天宿主。
  // sendInputEvent 直接投给 guest 自己的 RenderWidgetHost，宿主持有焦点也不会串键。
  const keyCode = SEND_INPUT_KEY_CODES[def.key] ?? (def.key === ' ' ? 'Space' : def.key)
  const modNames = SEND_INPUT_MODIFIERS.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name)
  check()
  dispatched?.()
  inspector.markInput()
  sendLocal({ type: 'keyDown', keyCode, modifiers: modNames })
  if (text !== undefined) {
    check()
    inspector.markInput()
    sendLocal({ type: 'char', keyCode: text, modifiers: modNames })
  }
  check()
  inspector.markInput()
  sendLocal({ type: 'keyUp', keyCode, modifiers: modNames })
}
