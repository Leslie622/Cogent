/**
 * 设置 · 键盘快捷键分区：按全局 / 对话输入 / 工作区 / 内置浏览器 / 文件预览分组。
 * 行与键帽取自共享快捷键登记表（src/shared/shortcuts.ts）；可改键动作点击键帽进入
 * 录制态，支持同作用域冲突提示、单项恢复默认与恢复全部默认；覆盖写 settings.json。
 */
import { useEffect, useRef, useState } from 'react'
import { IconArrowBackUp, IconPencil } from '@tabler/icons-react'
import {
  effectiveShortcutCombos,
  findShortcutConflict,
  isShortcutModifierKey,
  SHORTCUTS,
  SHORTCUT_SCOPES,
  sendShortcutOption,
  shortcutComboFromEvent,
  shortcutModifierTokensFromEvent,
  type ShortcutCombo,
  type ShortcutDefinition,
  type ShortcutKeyEvent,
  type ShortcutOverrides,
} from '@shared/shortcuts'
import { Hint } from '@/components/Hint'
import { KeyCombo } from '@/components/ShortcutKeys'
import { Button } from '@/components/ui/button'
import { comboLabels } from '@/lib/shortcut-display'
import { useEngineStore } from '@/stores/engine'
import { cn } from 'cn'
import { SettingsAction, SettingsActions } from './SettingsAction'
import { SettingsGroup, SettingsPage, SettingsRow } from './SettingsParts'

const RECORDING_HINT = '按下新的组合键；Esc 取消，Backspace 恢复默认'
const NEED_MODIFIER_HINT = '需要至少一个修饰键，或使用 F1–F24'

/** 单行：可改键动作点击键帽进入录制，非可改键动作仅展示键帽 */
function ShortcutRow({
  shortcut,
  overrides,
}: {
  shortcut: ShortcutDefinition
  overrides: ShortcutOverrides
}) {
  const setOverride = useEngineStore((state) => state.setShortcutOverride)
  const override = overrides[shortcut.id]
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [heldTokens, setHeldTokens] = useState<ShortcutCombo>([])
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!recording) return
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.isComposing) return
      const keyEvent: ShortcutKeyEvent = event
      if (event.key === 'Escape') {
        setRecording(false)
        setError(null)
        setHeldTokens([])
        triggerRef.current?.focus()
        return
      }
      if (
        event.key === 'Backspace' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.altKey
      ) {
        setOverride(shortcut.id, null)
        setRecording(false)
        setError(null)
        setHeldTokens([])
        triggerRef.current?.focus()
        return
      }
      if (isShortcutModifierKey(event.key)) {
        setHeldTokens(shortcutModifierTokensFromEvent(keyEvent))
        setError(null)
        return
      }
      const combo = shortcutComboFromEvent(keyEvent)
      if (combo === null) {
        setHeldTokens([])
        setError(NEED_MODIFIER_HINT)
        return
      }
      const conflict = findShortcutConflict(shortcut.id, combo, overrides)
      if (conflict !== undefined) {
        setHeldTokens([])
        setError(`与「${conflict.label}」冲突`)
        return
      }
      setOverride(shortcut.id, combo)
      setRecording(false)
      setError(null)
      setHeldTokens([])
      triggerRef.current?.focus()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (isShortcutModifierKey(event.key)) {
        setHeldTokens(shortcutModifierTokensFromEvent(event))
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
    }
  }, [recording, overrides, shortcut.id, setOverride])

  const activeLabels = comboLabels(effectiveShortcutCombos(shortcut.id, overrides)[0])
  const desc = recording ? (
    error !== null ? (
      <span role="alert" className="text-destructive">{error}</span>
    ) : (
      RECORDING_HINT
    )
  ) : (
    shortcut.desc
  )

  return (
    <SettingsRow title={shortcut.label} desc={desc}>
      {shortcut.configurable ? (
        <div className="flex items-center gap-1.5">
          {override !== undefined && !recording && (
            <Hint tip="恢复默认">
              <SettingsAction
                icon
                aria-label={`恢复 ${shortcut.label} 默认快捷键`}
                onClick={() => setOverride(shortcut.id, null)}
              >
                <IconArrowBackUp className="size-4" />
              </SettingsAction>
            </Hint>
          )}
          <Button
            ref={triggerRef}
            type="button"
            variant="settings-ghost"
            size="sm"
            className={cn(
              'group/keys h-8 gap-1.5 px-2',
              override !== undefined && !recording && 'border border-border/80 bg-accent-foreground/[0.04]',
              recording && 'border border-ring/70 bg-primary/[0.06] px-2.5 ring-2 ring-ring/15'
            )}
            aria-label={recording ? `正在录制 ${shortcut.label} 快捷键` : `修改 ${shortcut.label} 快捷键`}
            aria-pressed={recording}
            onClick={() => {
              if (recording) {
                setRecording(false)
                setError(null)
                setHeldTokens([])
                return
              }
              setRecording(true)
              setError(null)
              setHeldTokens([])
            }}
            onBlur={() => {
              if (recording) {
                setRecording(false)
                setError(null)
                setHeldTokens([])
              }
            }}
          >
            {recording ? (
              heldTokens.length > 0 ? (
                <>
                  <KeyCombo keys={comboLabels(heldTokens)} />
                  <span className="text-xs text-muted-foreground">…</span>
                </>
              ) : (
                <span className="text-xs text-muted-foreground">按下新组合键…</span>
              )
            ) : (
              <>
                <IconPencil className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover/keys:opacity-100 group-focus-visible/keys:opacity-100" />
                <KeyCombo keys={activeLabels} />
              </>
            )}
          </Button>
        </div>
      ) : (
        // 与按钮内部同为 px-2 右内距，固定项键帽右沿和可改项一致
        <div className="flex h-8 items-center px-2">
          <KeyCombo keys={activeLabels} />
        </div>
      )}
    </SettingsRow>
  )
}

export function ShortcutsSection() {
  const sendShortcut = useEngineStore((state) => state.sendShortcut)
  const shortcutOverrides = useEngineStore((state) => state.shortcutOverrides)
  const resetShortcutOverrides = useEngineStore((state) => state.resetShortcutOverrides)
  const sendKeys = comboLabels(sendShortcutOption(sendShortcut).keys)
  const customCount = Object.keys(shortcutOverrides).length

  return (
    <SettingsPage
      title="键盘快捷键"
      desc="应用内可用的键盘快捷键；点击键帽可重新录制，同作用域冲突会被拒绝。"
      toolbar={
        customCount > 0 ? (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">已自定义 {customCount} 项</span>
            <SettingsActions className="ml-auto">
              <Button variant="outline" size="sm" onClick={resetShortcutOverrides}>
                <IconArrowBackUp className="size-4" />
                恢复全部默认
              </Button>
            </SettingsActions>
          </div>
        ) : undefined
      }
    >
      {SHORTCUT_SCOPES.map((scope) => {
        const entries = SHORTCUTS.filter((shortcut) => shortcut.scope === scope.id)
        if (scope.id === 'composer') {
          return (
            <SettingsGroup key={scope.id} label={scope.label}>
              <SettingsRow
                title="发送消息"
                desc="可在「常规」中切换发送组合键；未选中的 Enter 组合用于换行"
              >
                <KeyCombo keys={sendKeys} />
              </SettingsRow>
            </SettingsGroup>
          )
        }
        if (entries.length === 0) return null
        return (
          <SettingsGroup key={scope.id} label={scope.label}>
            {entries.map((shortcut) => (
              <ShortcutRow key={shortcut.id} shortcut={shortcut} overrides={shortcutOverrides} />
            ))}
          </SettingsGroup>
        )
      })}
    </SettingsPage>
  )
}
