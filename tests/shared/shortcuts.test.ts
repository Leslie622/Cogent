/** 共享快捷键登记表：匹配、展示与同作用域无冲突契约。 */
import { describe, expect, it } from 'vitest'
import {
  effectiveShortcutCombos,
  findShortcutConflict,
  formatShortcut,
  isValidShortcutCombo,
  isValidShortcutOverrides,
  matchesSendShortcut,
  matchesShortcut,
  sanitizeShortcutOverrides,
  sendShortcutOption,
  SHORTCUTS,
  shortcutComboFromEvent,
  shortcutDefinition,
  shortcutKeyLabels,
  type ShortcutKeyEvent,
  type ShortcutOverrides,
} from '@shared/shortcuts'

const key = (k: string, mods: Partial<Omit<ShortcutKeyEvent, 'key'>> = {}): ShortcutKeyEvent => ({
  key: k,
  ctrlKey: mods.ctrlKey === true,
  metaKey: mods.metaKey === true,
  shiftKey: mods.shiftKey === true,
  altKey: mods.altKey === true,
})

describe('快捷键登记表', () => {
  it('同一作用域内没有重复组合（含兼容组合）', () => {
    const seen = new Map<string, string>()
    for (const shortcut of SHORTCUTS) {
      for (const combo of shortcut.keys) {
        const signature = `${shortcut.scope}:${[...combo].sort().join('+')}`
        expect(seen.get(signature), `${shortcut.id} 与 ${seen.get(signature)} 冲突`).toBeUndefined()
        seen.set(signature, shortcut.id)
      }
    }
  })

  it('每个分区作用域都有可展示条目，定义可按 id 取回', () => {
    for (const scope of ['global', 'workspace', 'browser', 'files'] as const) {
      expect(SHORTCUTS.some((shortcut) => shortcut.scope === scope)).toBe(true)
    }
    expect(shortcutDefinition('search.open').label).toBe('搜索会话')
  })

  it('全局、工作区与文件作用域匹配', () => {
    expect(matchesShortcut('search.open', key('k', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('search.open', key('K', { metaKey: true }))).toBe(true)
    expect(matchesShortcut('search.open', key('k', { ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(matchesShortcut('search.open', key('k'))).toBe(false)

    expect(matchesShortcut('workspace.newTab', key('t', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.newTab', key('t', { ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(matchesShortcut('workspace.reopenTab', key('T', { ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.closeTab', key('w', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.closeTab', key('w', { ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.nextTab', key('Tab', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.previousTab', key('Tab', { ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.switchTabRange', key('5', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.switchTabRange', key('9', { ctrlKey: true }))).toBe(false)
    expect(matchesShortcut('workspace.switchLastTab', key('9', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('workspace.collapse', key('Escape'))).toBe(true)
    expect(matchesShortcut('workspace.collapse', key('Escape', { ctrlKey: true }))).toBe(false)

    expect(matchesShortcut('file.find', key('f', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('inlineComment.submit', key('Enter', { metaKey: true }))).toBe(true)
    expect(matchesShortcut('inlineComment.submit', key('Enter'))).toBe(false)
  })

  it('内置浏览器作用域匹配地址栏、查找、刷新、导航与缩放', () => {
    expect(matchesShortcut('browser.address', key('l', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('browser.find', key('f', { metaKey: true }))).toBe(true)
    expect(matchesShortcut('browser.reload', key('r', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('browser.back', key('ArrowLeft', { altKey: true }))).toBe(true)
    expect(matchesShortcut('browser.forward', key('ArrowRight', { metaKey: true, altKey: true }))).toBe(false)
    expect(matchesShortcut('browser.zoomIn', key('=', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('browser.zoomIn', key('+', { ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(matchesShortcut('browser.zoomOut', key('-', { ctrlKey: true }))).toBe(true)
    expect(matchesShortcut('browser.zoomReset', key('0', { ctrlKey: true }))).toBe(true)
  })

  it('键帽标签按平台渲染 primary、方向键、Esc 与区间', () => {
    expect(shortcutKeyLabels(['primary', 'k'], false)).toEqual(['Ctrl', 'K'])
    expect(shortcutKeyLabels(['primary', 'k'], true)).toEqual(['⌘', 'K'])
    expect(shortcutKeyLabels(['alt', 'arrowleft'], false)).toEqual(['Alt', '←'])
    expect(shortcutKeyLabels(['escape'], false)).toEqual(['Esc'])
    expect(shortcutKeyLabels(['primary', '1-8'], false)).toEqual(['Ctrl', '1–8'])
    expect(formatShortcut(['primary', 'k'], false)).toBe('Ctrl + K')
  })

  it('用户覆盖替换默认组合并参与匹配', () => {
    const overrides: ShortcutOverrides = { 'search.open': ['primary', 'j'] }
    expect(effectiveShortcutCombos('search.open', overrides)).toEqual([['primary', 'j']])
    expect(matchesShortcut('search.open', key('j', { ctrlKey: true }), overrides)).toBe(true)
    expect(matchesShortcut('search.open', key('k', { ctrlKey: true }), overrides)).toBe(false)
    expect(matchesShortcut('search.open', key('k', { ctrlKey: true }))).toBe(true)
  })

  it('录制事件规范化：必须带修饰键或为功能键，纯修饰键不提交', () => {
    expect(shortcutComboFromEvent(key('j', { ctrlKey: true }))).toEqual(['primary', 'j'])
    expect(shortcutComboFromEvent(key('T', { metaKey: true, shiftKey: true }))).toEqual(['primary', 'shift', 't'])
    expect(shortcutComboFromEvent(key('F5'))).toEqual(['f5'])
    expect(shortcutComboFromEvent(key('a'))).toBeNull()
    expect(shortcutComboFromEvent(key('Control', { ctrlKey: true }))).toBeNull()
  })

  it('校验覆盖组合、冲突与保守归一', () => {
    expect(isValidShortcutCombo(['primary', 'j'])).toBe(true)
    expect(isValidShortcutCombo(['primary', 'shift', 'tab'])).toBe(true)
    expect(isValidShortcutCombo(['primary', '1-8'])).toBe(false)
    expect(isValidShortcutCombo(['j'])).toBe(false)
    expect(isValidShortcutCombo(['primary', 'primary', 'j'])).toBe(false)

    expect(findShortcutConflict('workspace.newTab', ['primary', 'j'])).toBeUndefined()
    expect(findShortcutConflict('workspace.newTab', ['primary', 'w'], { 'workspace.closeTab': ['primary', 'j'] })).toBeUndefined()
    expect(findShortcutConflict('workspace.newTab', ['primary', '5'])?.id).toBe('workspace.switchTabRange')
    expect(findShortcutConflict('workspace.newTab', ['primary', 'w'])?.id).toBe('workspace.closeTab')
    expect(findShortcutConflict('workspace.newTab', ['primary', 'k'])?.id).toBe('search.open')
    expect(findShortcutConflict('search.open', ['primary', 't'])?.id).toBe('workspace.newTab')

    expect(isValidShortcutOverrides({ 'search.open': ['primary', 'j'] })).toBe(true)
    expect(isValidShortcutOverrides({ 'workspace.newTab': ['primary', 'w'] })).toBe(false)
    expect(isValidShortcutOverrides({ 'workspace.switchTabRange': ['primary', 'j'] })).toBe(false)
    expect(isValidShortcutOverrides({ unknown: ['primary', 'j'] })).toBe(false)

    expect(sanitizeShortcutOverrides({ 'search.open': ['primary', 'j'], bad: ['primary', 'x'], 'workspace.newTab': ['primary', 'w'] })).toEqual({ 'search.open': ['primary', 'j'] })
  })

  it('发送快捷键选项与匹配保持三档语义', () => {
    expect(sendShortcutOption('ctrl+enter').keys).toEqual(['ctrl', 'enter'])
    expect(matchesSendShortcut({ key: 'Enter', shiftKey: false, ctrlKey: true }, 'enter')).toBe(true)
    expect(matchesSendShortcut({ key: 'Enter', shiftKey: true, ctrlKey: false }, 'shift+enter')).toBe(true)
    expect(matchesSendShortcut({ key: 'Enter', shiftKey: true, ctrlKey: true }, 'shift+enter')).toBe(false)
    expect(matchesSendShortcut({ key: 'Enter', shiftKey: false, ctrlKey: true }, 'ctrl+enter')).toBe(true)
    expect(matchesSendShortcut({ key: 'Enter', shiftKey: true, ctrlKey: true }, 'ctrl+enter')).toBe(false)
  })
})
