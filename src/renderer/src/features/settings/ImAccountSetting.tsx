/** 常规设置只显示 Main 投影的 IM 显示名及可用状态。 */
import { useEffect, useState } from 'react'
import type { ImAccountDisplay } from '@shared/im'
import { SettingsGroup, SettingsRow } from './SettingsParts'

const statusText = { ready: '已连接', unavailable: '账号暂不可用', denied: '未授权查看账号', unsupported: '当前宿主不支持' } as const

export function ImAccountSetting() {
  const im = window.cogent.im
  const [account, setAccount] = useState<ImAccountDisplay | undefined>(() => im?.getAccount())
  useEffect(() => {
    const release = im?.onAccountChanged(setAccount)
    setAccount(im?.getAccount())
    return release
  }, [im])
  if (!account) return null
  return <SettingsGroup label="IM">
    <SettingsRow title="IM 账号">
      <span className="text-sm text-muted-foreground">{account.name || statusText[account.status]}</span>
    </SettingsRow>
  </SettingsGroup>
}
