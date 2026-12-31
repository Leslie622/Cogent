/**
 * 设置 · 常规分区：权限与窗口行为落 ~/.cogent/settings.json；
 * 对话显示偏好复用 appearance store，仅由 renderer 消费。
 * 页头/卡片/行全部来自 SettingsParts 通用件（SettingsPage 骨架）。
 */
import { SEND_SHORTCUT_OPTIONS, type SendShortcut } from '@shared/shortcuts'
import { KeyCombo } from '@/components/ShortcutKeys'
import { comboLabels, comboText } from '@/lib/shortcut-display'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useEngineStore, type CloseBehavior } from '@/stores/engine'
import { useAppearanceStore, type OutputVerbosity } from '@/stores/appearance'
import type { DurationPrecision } from '@/lib/format-duration'
import { SettingsGroup, SettingsPage, SettingsRow } from './SettingsParts'
import { SessionTitleSettings } from './SessionTitleSettings'
import { SETTING_COPY } from './search/catalog'
import { usePresentation } from '@/hooks/use-presentation'
import { ImAccountSetting } from './ImAccountSetting'

/** 发送组合键三档：值域与键帽组合来自共享快捷键表，label 仅作选择器兜底文案 */
const SEND_SHORTCUTS: Array<{ value: SendShortcut; label: string; keys: readonly string[] }> = SEND_SHORTCUT_OPTIONS.map((option) => ({
  value: option.value,
  label: comboText(option.keys),
  keys: comboLabels(option.keys),
}))

/** 关闭行为三档（纯文本选项；ask 档的「不再询问」在询问弹窗里固化） */
const CLOSE_BEHAVIORS: Array<{ value: CloseBehavior; label: string }> = [
  { value: 'minimize', label: '最小化' },
  { value: 'quit', label: '退出' },
  { value: 'ask', label: '每次询问' }
]

const OUTPUT_VERBOSITIES: Array<{ value: OutputVerbosity; label: string }> = [
  { value: 'low', label: '简洁' },
  { value: 'high', label: '详细' },
]

const DURATION_PRECISIONS: Array<{ value: DurationPrecision; label: string }> = [
  { value: 0, label: '整数' },
  { value: 1, label: '1 位小数' },
  { value: 2, label: '2 位小数' },
]

export function GeneralSection() {
  const presentation = usePresentation()
  const outputVerbosity = useAppearanceStore((s) => s.outputVerbosity)
  const setOutputVerbosity = useAppearanceStore((s) => s.setOutputVerbosity)
  const showProcessUsage = useAppearanceStore((s) => s.showProcessUsage)
  const setShowProcessUsage = useAppearanceStore((s) => s.setShowProcessUsage)
  const durationPrecision = useAppearanceStore((s) => s.durationPrecision)
  const setDurationPrecision = useAppearanceStore((s) => s.setDurationPrecision)
  // 「默认权限」：开关两态 = 新会话默认 ask ↔ auto（plan 不进默认 ——
  // 临时切入的工作方式而非开局常态，2026-11-11 拍板）；
  // 落 ~/.cogent/settings.json，chat store createSession 在显式选择缺席时消费
  const defaultPermissionMode = useEngineStore((s) => s.defaultPermissionMode)
  const setDefaultPermissionMode = useEngineStore((s) => s.setDefaultPermissionMode)
  const nativeWebEnabled = useEngineStore((s) => s.nativeWebEnabled)
  const setNativeWebEnabled = useEngineStore((s) => s.setNativeWebEnabled)
  // 「发送快捷键」：输入框按下所选组合发送、其余 Enter 组合换行（HomeChat 消费）
  const sendShortcut = useEngineStore((s) => s.sendShortcut)
  const setSendShortcut = useEngineStore((s) => s.setSendShortcut)
  // 「关闭窗口时」：main 侧 close 拦截消费（读盘即时生效），此处撑显示与落盘
  const closeBehavior = useEngineStore((s) => s.closeBehavior)
  const setCloseBehavior = useEngineStore((s) => s.setCloseBehavior)
  // 「Chrome 硬件加速」：main 启动期消费（disableHardwareAcceleration 只准
  // ready 前调），此处撑显示与落盘，改后重启生效
  const hardwareAcceleration = useEngineStore((s) => s.hardwareAcceleration)
  const setHardwareAcceleration = useEngineStore((s) => s.setHardwareAcceleration)
  // 键帽渲染查表：受控 value 恒在表内（store 值域与表同源）
  const current = SEND_SHORTCUTS.find((option) => option.value === sendShortcut)

  return (
    <SettingsPage title="常规">
      {presentation.mode !== 'standalone' && <ImAccountSetting />}
      {/* 权限组：默认权限开关，完整访问带风险说明的行属后续件 */}
      <SettingsGroup label="权限">
        <SettingsRow
          searchId="general.default-permission"
          title={SETTING_COPY['general.default-permission'].title}
          desc={SETTING_COPY['general.default-permission'].desc}
        >
          <Switch
            checked={defaultPermissionMode === 'auto'}
            onCheckedChange={(checked) => { void setDefaultPermissionMode(checked ? 'auto' : 'ask').catch(() => {}) }}
            aria-label="默认权限"
          />
        </SettingsRow>
        <SettingsRow
          searchId="general.native-web"
          title={SETTING_COPY['general.native-web'].title}
          desc={SETTING_COPY['general.native-web'].desc}
        >
          <Switch
            checked={nativeWebEnabled}
            onCheckedChange={(checked) => { void setNativeWebEnabled(checked).catch(() => {}) }}
            aria-label="允许原生网页读取"
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="对话">
        <SessionTitleSettings />
        <SettingsRow
          searchId="general.output-verbosity"
          title={SETTING_COPY['general.output-verbosity'].title}
          desc={SETTING_COPY['general.output-verbosity'].desc}
        >
          <Select
            value={outputVerbosity}
            items={OUTPUT_VERBOSITIES}
            onValueChange={(next) => {
              if (next !== null) setOutputVerbosity(next)
            }}
          >
            <SelectTrigger aria-label="输出详细程度" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {OUTPUT_VERBOSITIES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow
          searchId="general.process-usage"
          title={SETTING_COPY['general.process-usage'].title}
          desc={SETTING_COPY['general.process-usage'].desc}
        >
          <Switch
            checked={showProcessUsage}
            onCheckedChange={setShowProcessUsage}
            aria-label="显示过程请求详情"
          />
        </SettingsRow>
        <SettingsRow
          searchId="general.duration-precision"
          title={SETTING_COPY['general.duration-precision'].title}
          desc={SETTING_COPY['general.duration-precision'].desc}
        >
          <Select
            value={durationPrecision}
            items={DURATION_PRECISIONS}
            onValueChange={(next) => {
              if (next !== null) setDurationPrecision(next)
            }}
          >
            <SelectTrigger aria-label="耗时显示格式" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {DURATION_PRECISIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="常规">
        <SettingsRow
          searchId="general.send-shortcut"
          title={SETTING_COPY['general.send-shortcut'].title}
          desc={SETTING_COPY['general.send-shortcut'].desc}
        >
          {/* shadcn Select 原生形态（base-nova 版）；w-40 布局类定行控件宽
              （约定允许），w-fit 胶囊只包文字会塌成一小条 */}
          <Select
            value={sendShortcut}
            items={SEND_SHORTCUTS}
            onValueChange={(next) => {
              // base-ui 单选的 onValueChange 类型含 null（清选路径）；静态三档
              // 无清选入口，null 实际不可达 —— 真出现时丢弃不动当前值
              if (next !== null) setSendShortcut(next)
            }}
          >
            <SelectTrigger aria-label="发送快捷键" className="w-40">
              {/* children 覆盖默认 label 渲染，键帽显示当前组合 */}
              <SelectValue>{current && <KeyCombo keys={current.keys} />}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {SEND_SHORTCUTS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <KeyCombo keys={option.keys} />
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
        {presentation.mode === 'standalone' && <SettingsRow
          searchId="general.close-behavior"
          title={SETTING_COPY['general.close-behavior'].title}
          desc={SETTING_COPY['general.close-behavior'].desc}
        >
          <Select
            value={closeBehavior}
            items={CLOSE_BEHAVIORS}
            onValueChange={(next) => {
              // 同上：null = base-ui 清选路径的类型宽度，静态三档不可达，丢弃
              if (next !== null) setCloseBehavior(next)
            }}
          >
            <SelectTrigger aria-label="关闭窗口时" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {CLOSE_BEHAVIORS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>}
        {presentation.mode === 'standalone' && <SettingsRow
          searchId="general.hardware-acceleration"
          title={SETTING_COPY['general.hardware-acceleration'].title}
          desc={SETTING_COPY['general.hardware-acceleration'].desc}
        >
          <Switch
            checked={hardwareAcceleration}
            onCheckedChange={setHardwareAcceleration}
            aria-label="Chrome 硬件加速"
          />
        </SettingsRow>}
      </SettingsGroup>
    </SettingsPage>
  )
}
