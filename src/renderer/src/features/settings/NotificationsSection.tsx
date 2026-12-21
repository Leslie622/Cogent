/**
 * 设置 · 通知分区：触发条件（何时提醒）× 呈现方式（toast/提示音）正交 ——
 * 见 docs/模块/通知与提醒.md。三组：
 *   通知（三行触发条件） / 提醒方式（两个呈现开关 + 系统设置跳转） /
 *   提示音（音量/音调 + 三类声音源：内置提示音或自定义文件）。
 * 全部真接线（engine store notify 域，落 settings.json）；试听复用
 * lib/notify 的播放器（同一代码路径，试听即真实效果）。
 */
import { useEffect, useRef, useState } from 'react'
import { IconArrowBackUp, IconVolume } from '@tabler/icons-react'
import { NOTIFY_SOUND_FILE_FIELDS } from '@shared/ipc'
import { toast } from 'sonner'
import { Hint } from '@/components/Hint'
import { SettingsAction } from '@/features/settings/SettingsAction'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { playNotifySound } from '@/lib/notify'
import { NOTIFY_SOUND_DEFAULTS, useEngineStore, type NotifyKind, type NotifyPatch } from '@/stores/engine'
import { SettingsGroup, SettingsPage, SettingsRow } from './SettingsParts'
import { SETTING_COPY, type SettingItemId } from './search/catalog'

const TURN_DONE_MODES: Array<{ value: 'always' | 'never' | 'unfocused'; label: string }> = [
  { value: 'always', label: '始终' },
  { value: 'never', label: '从不' },
  { value: 'unfocused', label: '仅在未聚焦时' }
]

/** 通知页连续滑杆：拖动中只更新本行局部值，松手后再提交 store 与 saveSettings IPC。 */
function NotifySliderControl({
  value,
  defaultValue,
  min,
  max,
  step,
  label,
  resetLabel,
  onCommit,
}: {
  value: number
  defaultValue: number
  min: number
  max: number
  step: number
  label: string
  resetLabel: string
  onCommit: (value: number) => void
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const lastDraftRef = useRef<number | null>(null)
  const shownValue = draft ?? value
  return (
    <div className="flex items-center gap-2">
      <Slider
        value={[shownValue]}
        min={min}
        max={max}
        step={step}
        thumbAlignment="center"
        onValueChange={(next) => {
          lastDraftRef.current = next[0]
          setDraft(next[0])
        }}
        onValueCommitted={(next) => {
          const finalValue = lastDraftRef.current ?? next[0]
          lastDraftRef.current = null
          setDraft(null)
          onCommit(finalValue)
        }}
        className="w-40 px-1.5"
        aria-label={label}
        thumbAriaLabel={label}
      />
      <Hint tip={resetLabel}>
        <SettingsAction icon
          disabled={shownValue === defaultValue}
          onClick={() => {
            lastDraftRef.current = null
            setDraft(null)
            onCommit(defaultValue)
          }}
          aria-label={resetLabel}
        >
          <IconArrowBackUp />
        </SettingsAction>
      </Hint>
    </div>
  )
}

/** 三类声音源行共用（kind 决定读哪个文件字段） */
function SoundFileRow({ kind, searchId }: { kind: NotifyKind; searchId: SettingItemId }) {
  const { title, desc } = SETTING_COPY[searchId]
  const file = useEngineStore((s) => s.notify[NOTIFY_SOUND_FILE_FIELDS[kind]])
  const setNotifySoundFile = useEngineStore((s) => s.setNotifySoundFile)
  const [saving, setSaving] = useState(false)
  // 显示原件名称；受管类别和缓存版本 ID 留在存储与播放链路。
  const name = file?.replace(/^(?:turn-done|approval|question)-(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}-)?/i, '')

  const changeSource = async (clear: boolean): Promise<void> => {
    setSaving(true)
    try {
      if (clear) {
        await window.cogent.clearSoundFile(kind)
        setNotifySoundFile(kind, null)
      } else {
        const selected = await window.cogent.pickSoundFile(kind)
        if (selected !== null) setNotifySoundFile(kind, selected)
      }
    } catch (error) {
      toast.error('无法保存提示音设置', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      setSaving(false)
    }
  }
  const preview = (): void => {
    void playNotifySound(useEngineStore.getState().notify, kind).catch((error: unknown) => {
      toast.error('无法播放提示音', { description: error instanceof Error ? error.message : String(error) })
    })
  }

  return (
    <SettingsRow searchId={searchId} title={title} desc={desc}>
      <div className="flex items-center gap-2">
        {/* 当前声音源：自定义文件名截断显示，缺省使用随应用分发的音频。 */}
        <span className="max-w-40 truncate text-xs text-muted-foreground">{name ?? '内置提示音'}</span>
        <SettingsAction disabled={saving} onClick={() => void changeSource(false)}>
          选择文件
        </SettingsAction>
        <Hint tip="试听">
          <SettingsAction icon onClick={preview} aria-label="试听">
            <IconVolume />
          </SettingsAction>
        </Hint>
        {file !== null && (
          <SettingsAction disabled={saving} onClick={() => void changeSource(true)}>
            恢复默认
          </SettingsAction>
        )}
      </div>
    </SettingsRow>
  )
}

export function NotificationsSection() {
  const notify = useEngineStore((s) => s.notify)
  const setNotifySetting = useEngineStore((s) => s.setNotifySetting)
  const patch = (p: NotifyPatch): void => setNotifySetting(p)
  const isLinux = window.cogent.platform === 'linux'

  // 系统通知开关快照（OS 无变更事件）：进页查一次，改了系统设置重进刷新。
  // null（非 Windows/未知）不提示 —— 只在明确查到「已关」时亮黄牌
  const [systemNotifyOff, setSystemNotifyOff] = useState(false)
  useEffect(() => {
    void window.cogent.getSystemNotifyStatus().then((status) => {
      setSystemNotifyOff(status.enabled === false)
    })
  }, [])

  return (
    <SettingsPage title="通知">
      <SettingsGroup label="通知">
        <SettingsRow
          searchId="notifications.turn-done"
          title={SETTING_COPY['notifications.turn-done'].title}
          desc={SETTING_COPY['notifications.turn-done'].desc}
        >
          <Select
            value={notify.turnDoneNotify}
            items={TURN_DONE_MODES}
            onValueChange={(next) => {
              // base-ui 清选路径的类型宽度（null），静态三档不可达，丢弃
              if (next !== null) patch({ turnDoneNotify: next })
            }}
          >
            <SelectTrigger aria-label="轮次完成通知" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {TURN_DONE_MODES.map((mode) => (
                  <SelectItem key={mode.value} value={mode.value}>
                    {mode.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow
          searchId="notifications.approval"
          title={SETTING_COPY['notifications.approval'].title}
          desc={SETTING_COPY['notifications.approval'].desc}
        >
          <Switch
            checked={notify.approvalNotify}
            onCheckedChange={(approvalNotify) => patch({ approvalNotify })}
            aria-label="权限请求通知"
          />
        </SettingsRow>
        <SettingsRow
          searchId="notifications.question"
          title={SETTING_COPY['notifications.question'].title}
          desc={SETTING_COPY['notifications.question'].desc}
        >
          <Switch
            checked={notify.questionNotify}
            onCheckedChange={(questionNotify) => patch({ questionNotify })}
            aria-label="等待回答通知"
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="提醒方式">
        <SettingsRow
          searchId="notifications.toast"
          title={SETTING_COPY['notifications.toast'].title}
          desc={SETTING_COPY['notifications.toast'].desc}
        >
          <Switch
            checked={notify.toastEnabled}
            onCheckedChange={(toastEnabled) => patch({ toastEnabled })}
            aria-label="系统通知"
          />
        </SettingsRow>
        <SettingsRow
          searchId="notifications.sound-enabled"
          title={SETTING_COPY['notifications.sound-enabled'].title}
          desc={SETTING_COPY['notifications.sound-enabled'].desc}
        >
          <Switch
            checked={notify.soundEnabled}
            onCheckedChange={(soundEnabled) => patch({ soundEnabled })}
            aria-label="播放提示音"
          />
        </SettingsRow>
        {/* Linux 无统一通知设置入口（zcode 麦克风设置同款决定），整行不渲染 */}
        {!isLinux && (
          <SettingsRow
            searchId="notifications.system-settings"
            title={
              systemNotifyOff ? (
                <span className="flex flex-wrap items-center gap-1.5">
                  {SETTING_COPY['notifications.system-settings'].title}
                  {/* 黄牌：OS 无变更事件（快照），明确查到系统层关了才亮 */}
                  <span className="rounded bg-amber-100 px-1 py-px text-xs font-normal text-amber-700 dark:bg-amber-400/15 dark:text-amber-400">
                    系统已关闭 Cogent 通知，请到系统设置中开启
                  </span>
                </span>
              ) : (
                SETTING_COPY['notifications.system-settings'].title
              )
            }
            desc={SETTING_COPY['notifications.system-settings'].desc}
          >
            <SettingsAction
              onClick={() => void window.cogent.openNotificationSettings()}
            >
              打开系统设置
            </SettingsAction>
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup label="提示音">
        <SettingsRow
          searchId="notifications.sound-volume"
          title={SETTING_COPY['notifications.sound-volume'].title}
          desc={`默认 ${Math.round(NOTIFY_SOUND_DEFAULTS.soundVolume * 100)}%，${SETTING_COPY['notifications.sound-volume'].desc}`}
        >
          <NotifySliderControl
            value={Math.round(notify.soundVolume * 100)}
            defaultValue={Math.round(NOTIFY_SOUND_DEFAULTS.soundVolume * 100)}
            min={0}
            max={100}
            step={1}
            label="提示音音量"
            resetLabel="恢复默认音量"
            onCommit={(v) => patch({ soundVolume: v / 100 })}
          />
        </SettingsRow>
        <SettingsRow
          searchId="notifications.sound-pitch"
          title={SETTING_COPY['notifications.sound-pitch'].title}
          desc={SETTING_COPY['notifications.sound-pitch'].desc}
        >
          <NotifySliderControl
            value={notify.soundPitch}
            defaultValue={NOTIFY_SOUND_DEFAULTS.soundPitch}
            min={400}
            max={1200}
            step={10}
            label="内置提示音音调"
            resetLabel="恢复默认音调"
            onCommit={(v) => patch({ soundPitch: v })}
          />
        </SettingsRow>
        <SoundFileRow kind="turn-done" searchId="notifications.sound-turn-done" />
        <SoundFileRow kind="approval" searchId="notifications.sound-approval" />
        <SoundFileRow kind="question" searchId="notifications.sound-question" />
      </SettingsGroup>
    </SettingsPage>
  )
}
