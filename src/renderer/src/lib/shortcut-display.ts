/**
 * renderer 侧快捷键显示：探测运行平台，统一从共享登记表取键帽标签与文本。
 * 调用点不得自行拼 Ctrl / ⌘ 或 `+` 文案。
 */
import {
  effectiveShortcutCombos,
  formatShortcut,
  shortcutKeyLabels,
  type ShortcutCombo,
  type ShortcutId,
  type ShortcutOverrides,
} from '@shared/shortcuts'

/** macOS 上主修饰键显示为 ⌘；Windows / Linux 显示 Ctrl */
export const IS_MAC_PLATFORM =
  typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent)

export function comboLabels(combo: ShortcutCombo): readonly string[] {
  return shortcutKeyLabels(combo, IS_MAC_PLATFORM)
}

export function comboText(combo: ShortcutCombo): string {
  return formatShortcut(combo, IS_MAC_PLATFORM)
}

/** 当前生效的首组（展示用）组合的键帽标签；覆盖存在时取覆盖值 */
export function shortcutLabels(id: ShortcutId, overrides: ShortcutOverrides = {}): readonly string[] {
  return comboLabels(effectiveShortcutCombos(id, overrides)[0])
}

/** 当前生效的首组（展示用）组合的纯文本，如「Ctrl + K」 */
export function shortcutText(id: ShortcutId, overrides: ShortcutOverrides = {}): string {
  return comboText(effectiveShortcutCombos(id, overrides)[0])
}
