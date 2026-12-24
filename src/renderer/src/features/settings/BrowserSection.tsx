/**
 * 设置 · 浏览器分区：管理 AI 浏览器控制总开关与 IM3 插件态业务页开关。
 * 开关状态落盘于 ~/.cogent/browser-settings.json，变更立即广播并收回相应控制权。
 */
import { useEffect, useState } from 'react'
import { showErrorToast } from '@/components/ui/sonner'
import { Switch } from '@/components/ui/switch'
import type { BrowserSettingsPatch } from '@shared/ipc'
import { ensureIm3PreviewSync, useIm3PreviewStore } from '@/stores/im3-preview'
import { SettingsGroup, SettingsPage, SettingsRow } from './SettingsParts'
import { SETTING_COPY } from './search/catalog'

export function BrowserSection() {
  const api = window.cogent.browserSettings
  const settings = useIm3PreviewStore((s) => s.settings)
  const updateStore = useIm3PreviewStore((s) => s.update)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!api) return
    ensureIm3PreviewSync()
  }, [api])

  const update = (patch: BrowserSettingsPatch) => {
    if (!api || saving) return
    setSaving(true)
    void updateStore(patch).catch((err: unknown) => {
      showErrorToast(err instanceof Error ? err.message : '保存浏览器设置失败')
    }).finally(() => {
      setSaving(false)
    })
  }

  return (
    <SettingsPage title="浏览器">
      <SettingsGroup label="浏览器控制">
        <SettingsRow
          searchId="browser.ai-control"
          title={SETTING_COPY['browser.ai-control'].title}
          desc={SETTING_COPY['browser.ai-control'].desc}
        >
          <Switch
            checked={settings?.aiControlEnabled ?? false}
            disabled={!api || settings === null || saving}
            onCheckedChange={(checked) => update({ aiControlEnabled: checked })}
            aria-label={SETTING_COPY['browser.ai-control'].title}
          />
        </SettingsRow>
        {settings?.isIm3Plugin && (
          <>
            <SettingsRow
              searchId="browser.im3-browser"
              title={SETTING_COPY['browser.im3-browser'].title}
              desc={SETTING_COPY['browser.im3-browser'].desc}
            >
              <Switch
                checked={settings.im3BrowserEnabled}
                disabled={!api || saving}
                onCheckedChange={(checked) => update({ im3BrowserEnabled: checked })}
                aria-label={SETTING_COPY['browser.im3-browser'].title}
              />
            </SettingsRow>
            <SettingsRow
              searchId="browser.im3-preview"
              title={SETTING_COPY['browser.im3-preview'].title}
              desc={SETTING_COPY['browser.im3-preview'].desc}
            >
              <Switch
                checked={settings.aiControlEnabled && settings.im3BrowserEnabled && settings.im3PreviewButtonEnabled}
                disabled={!api || saving || !settings.aiControlEnabled || !settings.im3BrowserEnabled}
                onCheckedChange={(checked) => update({ im3PreviewButtonEnabled: checked })}
                aria-label={SETTING_COPY['browser.im3-preview'].title}
              />
            </SettingsRow>
          </>
        )}
      </SettingsGroup>
    </SettingsPage>
  )
}
