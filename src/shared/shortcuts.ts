/**
 * 应用快捷键单一登记表（renderer / main 共用）：动作、作用域、匹配组合与键帽文案
 * 都从这里取；keydown、Electron before-input-event、提示气泡与设置页「键盘快捷键」
 * 共用同一份定义，不能在消费点另写键名或 Ctrl/Cmd 文案。
 *
 * 组合记号：修饰键用 primary（跨平台主修饰键，显示时按平台给 Ctrl / ⌘）、ctrl
 * （固定 Ctrl）、shift、alt；其余 token 为小写按键名（如 k、tab、arrowleft，区间用
 * 1-8）。首组组合用于展示，其余组合只参与匹配（兼容浏览器改键与键盘布局差异）。
 */

export const SHORTCUT_SCOPES = [
  { id: 'global', label: '全局' },
  { id: 'composer', label: '对话输入' },
  { id: 'workspace', label: '工作区' },
  { id: 'browser', label: '内置浏览器' },
  { id: 'files', label: '文件预览' },
] as const

export type ShortcutScope = (typeof SHORTCUT_SCOPES)[number]['id']

export type ShortcutCombo = readonly string[]

interface ShortcutSpec {
  scope: ShortcutScope
  label: string
  desc: string
  keys: readonly ShortcutCombo[]
  /** false = 按标签序号等语义固定，不在设置页提供改键 */
  configurable?: boolean
}

const SHORTCUT_SPECS = {
  'search.open': {
    scope: 'global',
    label: '搜索会话',
    desc: '打开会话搜索浮层；CodeMirror 编辑器内的同键不接管',
    keys: [['primary', 'k']],
  },
  'devtools.toggle': {
    scope: 'global',
    label: '切换开发者工具',
    desc: '打开或关闭主窗口的独立开发者工具窗口',
    keys: [['f12']],
  },
  'workspace.newTab': {
    scope: 'workspace',
    label: '新建标签页',
    desc: '在工作区新建文件、浏览器或子会话标签页；内置浏览器内同样生效',
    keys: [['primary', 't']],
  },
  'workspace.reopenTab': {
    scope: 'workspace',
    label: '恢复关闭的标签页',
    desc: '重新打开最近关闭的标签页；内置浏览器内同样生效',
    keys: [['primary', 'shift', 't']],
  },
  'workspace.closeTab': {
    scope: 'workspace',
    label: '关闭当前标签页',
    desc: '关闭当前活动标签页；内置浏览器内同样生效',
    keys: [
      ['primary', 'w'],
      ['primary', 'shift', 'w'],
    ],
  },
  'workspace.nextTab': {
    scope: 'workspace',
    label: '下一个标签页',
    desc: '切换到右侧标签页；内置浏览器内同样生效',
    keys: [['primary', 'tab']],
  },
  'workspace.previousTab': {
    scope: 'workspace',
    label: '上一个标签页',
    desc: '切换到左侧标签页；内置浏览器内同样生效',
    keys: [['primary', 'shift', 'tab']],
  },
  'workspace.switchTabRange': {
    scope: 'workspace',
    label: '切换到第 1–8 个标签页',
    desc: '按主区数字直接切换到前八个标签页（按序号固定）',
    keys: [['primary', '1-8']],
    configurable: false,
  },
  'workspace.switchLastTab': {
    scope: 'workspace',
    label: '切换到最后一个标签页',
    desc: '有标签页时直接激活最右侧标签页（按序号固定）',
    keys: [['primary', '9']],
    configurable: false,
  },
  'workspace.collapse': {
    scope: 'workspace',
    label: '收起工作区',
    desc: '焦点在工作区内且没有浮层时收起侧边面板',
    keys: [['escape']],
  },
  'browser.address': {
    scope: 'browser',
    label: '聚焦地址栏',
    desc: '聚焦并全选当前网页地址',
    keys: [
      ['primary', 'l'],
      ['primary', 'shift', 'l'],
    ],
  },
  'browser.find': {
    scope: 'browser',
    label: '页内查找',
    desc: '在当前网页中查找文字',
    keys: [
      ['primary', 'f'],
      ['primary', 'shift', 'f'],
    ],
  },
  'browser.reload': {
    scope: 'browser',
    label: '刷新页面',
    desc: '重新加载当前网页',
    keys: [
      ['primary', 'r'],
      ['primary', 'shift', 'r'],
    ],
  },
  'browser.back': {
    scope: 'browser',
    label: '后退',
    desc: '返回上一页',
    keys: [['alt', 'arrowleft']],
  },
  'browser.forward': {
    scope: 'browser',
    label: '前进',
    desc: '前往下一页',
    keys: [['alt', 'arrowright']],
  },
  'browser.zoomIn': {
    scope: 'browser',
    label: '放大页面',
    desc: '提高当前网页缩放比例',
    keys: [
      ['primary', '='],
      ['primary', '+'],
      ['primary', 'shift', '+'],
    ],
  },
  'browser.zoomOut': {
    scope: 'browser',
    label: '缩小页面',
    desc: '降低当前网页缩放比例',
    keys: [['primary', '-']],
  },
  'browser.zoomReset': {
    scope: 'browser',
    label: '重置缩放',
    desc: '将当前网页缩放恢复为 100%',
    keys: [['primary', '0']],
  },
  'file.find': {
    scope: 'files',
    label: '查找',
    desc: '在文本或代码预览中查找内容',
    keys: [['primary', 'f']],
  },
  'inlineComment.submit': {
    scope: 'files',
    label: '发送行内评论',
    desc: '在文件引用的行内评论输入框中提交评论',
    keys: [['primary', 'enter']],
  },
} as const satisfies Record<string, ShortcutSpec>

export type ShortcutId = keyof typeof SHORTCUT_SPECS

export interface ShortcutDefinition {
  id: ShortcutId
  scope: ShortcutScope
  label: string
  desc: string
  keys: readonly ShortcutCombo[]
  configurable: boolean
}

export const SHORTCUTS: readonly ShortcutDefinition[] = (
  Object.keys(SHORTCUT_SPECS) as ShortcutId[]
).map((id) => {
  const spec = SHORTCUT_SPECS[id] as ShortcutSpec
  return { id, scope: spec.scope, label: spec.label, desc: spec.desc, keys: spec.keys, configurable: spec.configurable !== false }
})

const SHORTCUT_BY_ID = new Map<ShortcutId, ShortcutDefinition>(
  SHORTCUTS.map((definition) => [definition.id, definition]),
)

/** 标志性的受控输入事件形状（KeyboardEvent 与 Electron input 均可投影） */
export interface ShortcutKeyEvent {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}

/** 可配置的发送组合键三档（settings.json 与设置页共用值域） */
export type SendShortcut = 'enter' | 'shift+enter' | 'ctrl+enter'

export const SEND_SHORTCUT_OPTIONS = [
  { value: 'enter', keys: ['enter'] },
  { value: 'shift+enter', keys: ['shift', 'enter'] },
  { value: 'ctrl+enter', keys: ['ctrl', 'enter'] },
] as const satisfies readonly { value: SendShortcut; keys: ShortcutCombo }[]

export function sendShortcutOption(value: SendShortcut): (typeof SEND_SHORTCUT_OPTIONS)[number] {
  const found = SEND_SHORTCUT_OPTIONS.find((option) => option.value === value)
  if (found === undefined) throw new Error(`未登记的发送快捷键档位：${value}`)
  return found
}

export function shortcutDefinition(id: ShortcutId): ShortcutDefinition {
  const found = SHORTCUT_BY_ID.get(id)
  if (found === undefined) throw new Error(`未登记的快捷键：${id}`)
  return found
}

/** 用户覆盖：动作 id → 单个组合 token 列表；缺省动作走登记表默认键位 */
export type ShortcutOverrides = Partial<Record<ShortcutId, ShortcutCombo>>

/** 取动作当前生效的组合：有覆盖只用覆盖，缺省沿用登记表全部兼容组合 */
export function effectiveShortcutCombos(id: ShortcutId, overrides: ShortcutOverrides = {}): readonly ShortcutCombo[] {
  const override = overrides[id]
  return override !== undefined ? [override] : SHORTCUT_SPECS[id].keys
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MODIFIER_TOKENS = new Set(['primary', 'ctrl', 'shift', 'alt'])
const NAMED_KEY_TOKENS = new Set([
  'enter',
  'escape',
  'tab',
  'space',
  'backspace',
  'delete',
  'insert',
  'home',
  'end',
  'pageup',
  'pagedown',
  'arrowleft',
  'arrowright',
  'arrowup',
  'arrowdown',
])
const MODIFIER_EVENT_KEYS = new Set([
  'control',
  'shift',
  'alt',
  'meta',
  'os',
  'altgraph',
  'capslock',
  'fn',
  'fnlock',
  'numlock',
  'scrolllock',
  'dead',
  'unidentified',
  'process',
  'compose',
])

/** 纯修饰键（录制中只更新按住预览，不提交组合） */
export function isShortcutModifierKey(key: string): boolean {
  return MODIFIER_EVENT_KEYS.has(key.toLowerCase())
}

function isFunctionKeyToken(token: string): boolean {
  return /^f(?:[1-9]|1[0-9]|2[0-4])$/.test(token)
}

function isKeyToken(token: string): boolean {
  if (token !== token.toLowerCase()) return false
  if (NAMED_KEY_TOKENS.has(token) || isFunctionKeyToken(token)) return true
  return /^[\x21-\x7e]$/.test(token)
}

/** 覆盖里保存的组合：单个按键 + 可选修饰键；必须有修饰键或为 F1–F24（避免吞掉普通输入）。 */
export function isValidShortcutCombo(value: unknown): value is ShortcutCombo {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return false
  const modifiers = new Set<string>()
  let keyToken: string | undefined
  for (const token of value) {
    if (typeof token !== 'string') return false
    if (MODIFIER_TOKENS.has(token)) {
      if (modifiers.has(token)) return false
      modifiers.add(token)
    } else {
      if (keyToken !== undefined || !isKeyToken(token)) return false
      keyToken = token
    }
  }
  if (keyToken === undefined) return false
  if (modifiers.has('primary') && modifiers.has('ctrl')) return false
  return modifiers.size > 0 || isFunctionKeyToken(keyToken)
}

function comboParts(combo: ShortcutCombo): { ctrlLike: boolean; shift: boolean; alt: boolean; key: string } {
  let ctrlLike = false
  let shift = false
  let alt = false
  let key = ''
  for (const token of combo) {
    if (token === 'primary' || token === 'ctrl') ctrlLike = true
    else if (token === 'shift') shift = true
    else if (token === 'alt') alt = true
    else key = token.toLowerCase()
  }
  return { ctrlLike, shift, alt, key }
}

function keyTokensOverlap(a: string, b: string): boolean {
  const parseRange = (token: string) => /^([1-9])-([1-9])$/.exec(token)
  const rangeA = parseRange(a)
  const rangeB = parseRange(b)
  if (rangeA !== null && rangeB !== null) {
    return Number(rangeA[1]) <= Number(rangeB[2]) && Number(rangeB[1]) <= Number(rangeA[2])
  }
  if (rangeA !== null) return /^[1-9]$/.test(b) && Number(b) >= Number(rangeA[1]) && Number(b) <= Number(rangeA[2])
  if (rangeB !== null) return /^[1-9]$/.test(a) && Number(a) >= Number(rangeB[1]) && Number(a) <= Number(rangeB[2])
  return a === b
}

/** 两组组合是否会命中同一次按键（修饰键需求相同且按键有交集，含 1–8 区间） */
export function shortcutCombosConflict(a: ShortcutCombo, b: ShortcutCombo): boolean {
  const left = comboParts(a)
  const right = comboParts(b)
  if (left.ctrlLike !== right.ctrlLike || left.shift !== right.shift || left.alt !== right.alt) return false
  return keyTokensOverlap(left.key, right.key)
}

/** 同作用域或与全局作用域冲突的另一个动作；无冲突返回 undefined */
export function findShortcutConflict(
  id: ShortcutId,
  combo: ShortcutCombo,
  overrides: ShortcutOverrides = {},
): ShortcutDefinition | undefined {
  const scope = SHORTCUT_SPECS[id].scope
  for (const definition of SHORTCUTS) {
    if (definition.id === id) continue
    if (definition.scope !== scope && scope !== 'global' && definition.scope !== 'global') continue
    if (effectiveShortcutCombos(definition.id, overrides).some((other) => shortcutCombosConflict(combo, other))) {
      return definition
    }
  }
  return undefined
}

/** 写入/读取覆盖的严格校验：只允许可改键动作、合法组合、同作用域无冲突 */
export function isValidShortcutOverrides(value: unknown): value is ShortcutOverrides {
  if (!isPlainRecord(value)) return false
  for (const [id, combo] of Object.entries(value)) {
    if (!Object.hasOwn(SHORTCUT_SPECS, id)) return false
    const definition = SHORTCUTS.find((entry) => entry.id === id)
    if (definition === undefined || !definition.configurable) return false
    if (!isValidShortcutCombo(combo)) return false
  }
  const overrides = value as ShortcutOverrides
  for (const definition of SHORTCUTS) {
    for (const combo of effectiveShortcutCombos(definition.id, overrides)) {
      if (findShortcutConflict(definition.id, combo, overrides) !== undefined) return false
    }
  }
  return true
}

/** 读取设置文件时的保守归一：逐项丢弃非法/固定项，再移除冲突覆盖，返回可用的覆盖表 */
export function sanitizeShortcutOverrides(value: unknown): ShortcutOverrides {
  const accepted: Partial<Record<ShortcutId, ShortcutCombo>> = {}
  if (!isPlainRecord(value)) return accepted
  for (const definition of SHORTCUTS) {
    if (!definition.configurable) continue
    const combo = value[definition.id]
    if (isValidShortcutCombo(combo)) accepted[definition.id] = combo
  }
  for (;;) {
    let conflictId: ShortcutId | undefined
    for (const definition of SHORTCUTS) {
      const combo = accepted[definition.id]
      if (combo === undefined) continue
      if (findShortcutConflict(definition.id, combo, accepted) !== undefined) {
        conflictId = definition.id
        break
      }
    }
    if (conflictId === undefined) break
    delete accepted[conflictId]
  }
  return accepted
}

/** 录制事件：返回规范组合（primary + shift/alt + key）；纯修饰键、无修饰普通键等返回 null */
export function shortcutComboFromEvent(event: ShortcutKeyEvent): ShortcutCombo | null {
  const raw = event.key
  const lower = raw.toLowerCase()
  if (raw === '' || MODIFIER_EVENT_KEYS.has(lower)) return null
  const key = raw === ' ' ? 'space' : lower
  const tokens: string[] = []
  if (event.ctrlKey || event.metaKey) tokens.push('primary')
  if (event.shiftKey) tokens.push('shift')
  if (event.altKey) tokens.push('alt')
  tokens.push(key)
  return isValidShortcutCombo(tokens) ? tokens : null
}

/** 录制态实时展示：当前按住的修饰键 token 列表 */
export function shortcutModifierTokensFromEvent(event: ShortcutKeyEvent): ShortcutCombo {
  const tokens: string[] = []
  if (event.ctrlKey || event.metaKey) tokens.push('primary')
  if (event.shiftKey) tokens.push('shift')
  if (event.altKey) tokens.push('alt')
  return tokens
}

function matchesKeyToken(token: string, eventKey: string): boolean {
  const key = eventKey.toLowerCase()
  const range = /^([1-9])-([1-9])$/.exec(token)
  if (range !== null) {
    if (!/^[1-9]$/.test(key)) return false
    const digit = Number(key)
    return digit >= Number(range[1]) && digit <= Number(range[2])
  }
  return key === token
}

function matchesCombo(combo: ShortcutCombo, event: ShortcutKeyEvent): boolean {
  let primary = false
  let ctrlOnly = false
  let shift = false
  let alt = false
  let keyToken: string | undefined
  for (const token of combo) {
    if (token === 'primary') primary = true
    else if (token === 'ctrl') ctrlOnly = true
    else if (token === 'shift') shift = true
    else if (token === 'alt') alt = true
    else {
      if (keyToken !== undefined) return false
      keyToken = token
    }
  }
  if (keyToken === undefined || MODIFIER_TOKENS.has(keyToken)) return false
  if (event.altKey !== alt || event.shiftKey !== shift) return false
  if (primary) {
    if (!(event.ctrlKey || event.metaKey)) return false
  } else if (ctrlOnly) {
    if (!event.ctrlKey || event.metaKey) return false
  } else if (event.ctrlKey || event.metaKey) {
    return false
  }
  return matchesKeyToken(keyToken, event.key)
}

export function matchesShortcut(
  id: ShortcutId,
  event: ShortcutKeyEvent,
  overrides: ShortcutOverrides = {},
): boolean {
  return effectiveShortcutCombos(id, overrides).some((combo) => matchesCombo(combo, event))
}

/** 发送键匹配：保留配置项原语义（enter 档只看 Shift，ctrl+enter 档只看 Ctrl+Shift） */
export function matchesSendShortcut(
  event: { key: string; shiftKey: boolean; ctrlKey: boolean },
  shortcut: SendShortcut,
): boolean {
  if (event.key.toLowerCase() !== 'enter') return false
  if (shortcut === 'enter') return !event.shiftKey
  if (shortcut === 'shift+enter') return event.shiftKey && !event.ctrlKey
  return event.ctrlKey && !event.shiftKey
}

function keyLabel(token: string, isMac: boolean): string {
  if (token === 'primary') return isMac ? '⌘' : 'Ctrl'
  if (token === 'ctrl') return 'Ctrl'
  if (token === 'shift') return 'Shift'
  if (token === 'alt') return 'Alt'
  if (token === 'enter') return 'Enter'
  if (token === 'escape') return 'Esc'
  if (token === 'tab') return 'Tab'
  if (token === 'arrowleft') return '←'
  if (token === 'arrowright') return '→'
  if (token === 'f12') return 'F12'
  if (token === '1-8') return '1–8'
  return token.length === 1 ? token.toUpperCase() : token
}

/** 组合的键帽标签（按平台渲染 primary 与方向键符号） */
export function shortcutKeyLabels(combo: ShortcutCombo, isMac: boolean): string[] {
  return combo.map((token) => keyLabel(token, isMac))
}

/** 组合的纯文本（如「Ctrl + K」）；未指定平台时按 Windows/Linux 显示 */
export function formatShortcut(combo: ShortcutCombo, isMac = false): string {
  return shortcutKeyLabels(combo, isMac).join(' + ')
}
