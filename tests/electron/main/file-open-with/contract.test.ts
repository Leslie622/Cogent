/** 打开方式合同：不透明 id、去重排序与图标校验是跨平台共享的信任边界。 */
import { describe, expect, it } from 'vitest'
import {
  applicationId,
  deduplicateApplications,
  isApplicationId,
  normalizeApplicationKey,
  sanitizeApplications,
  toFileApplicationInfo,
  validIconDataUrl,
  FILE_APPLICATION_LIMIT
} from '../../../../src/node/file-open-with/contract'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('打开方式合同', () => {
  it('id 由规范化 key 派生：Windows 盘符忽略大小写，POSIX 区分大小写', () => {
    expect(applicationId('C:\\Apps\\Code.exe')).toBe(applicationId('c:/apps/code.exe'))
    expect(normalizeApplicationKey('C:\\Apps\\..\\Apps\\Code.exe')).toBe('c:\\apps\\code.exe')
    expect(applicationId('/usr/bin/code')).not.toBe(applicationId('/usr/bin/Code'))
    expect(applicationId('/usr/bin/code')).toMatch(/^file-app:[0-9a-f]{64}$/)
    expect(isApplicationId(applicationId('/x'))).toBe(true)
    expect(isApplicationId('C:\\Apps\\Code.exe')).toBe(false)
    expect(isApplicationId('file-app:' + 'A'.repeat(64))).toBe(false)
  })

  it('图标只接受有界的完整 PNG data URL', () => {
    expect(validIconDataUrl(PNG)).toBe(PNG)
    expect(validIconDataUrl('data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'))).toBeNull()
    expect(validIconDataUrl('data:image/png;base64,not base64')).toBeNull()
    expect(validIconDataUrl('data:image/png;base64,' + Buffer.from('hello').toString('base64'))).toBeNull()
    expect(validIconDataUrl('x'.repeat(90_001))).toBeNull()
    expect(validIconDataUrl(undefined)).toBeNull()
  })

  it('坏记录整条丢弃，不参与后续去重', () => {
    const applications = sanitizeApplications([
      { key: 'C:\\a.exe', name: 'A', isDefault: 'true' },
      { key: '', name: 'B', isDefault: true },
      { key: 'C:\\c.exe', name: 'C', isDefault: true, iconDataUrl: 'data:image/png;base64,!!' },
      { key: 'C:\\d.exe', name: 'D', isDefault: true, identity: 'exe:d', iconPath: '/tmp/d.png' },
      null
    ])
    // 图标坏/字段类型不对不隐藏应用（无图回退通用图标）；缺 key、空名称才整条丢弃。
    expect(applications.map(application => application.name)).toEqual(['A', 'C', 'D'])
    expect(applications[0]?.isDefault).toBe(false)
    expect(applications[2]?.iconPath).toBe('/tmp/d.png')
  })

  it('同一身份只留一个可启动实例：默认优先，其次标准安装位置', () => {
    const applications = deduplicateApplications([
      { key: '/Users/me/Applications/Chrome.app', name: 'Chrome', isDefault: false, identity: 'darwin-bundle:com.google.Chrome' },
      { key: '/Applications/Chrome.app', name: 'Chrome', isDefault: false, identity: 'darwin-bundle:com.google.Chrome' },
      { key: '/Users/me/Applications/Canary.app', name: 'Chrome', isDefault: true, identity: 'darwin-bundle:com.google.Chrome.canary' },
      { key: 'C:\\Program Files\\App\\app.exe', name: 'App', isDefault: false, identity: 'windows-executable:c:\\program files\\app\\app.exe' }
    ])
    expect(applications[0]).toMatchObject({ key: '/Users/me/Applications/Canary.app', isDefault: true })
    expect(applications.filter(application => application.key.includes('Chrome.app'))).toHaveLength(1)
    // 不同 bundle 同名时用身份尾段区分，不显示两行无法分辨的 Chrome。
    expect(applications.find(application => application.key.includes('Chrome.app'))?.name).toContain('com.google.Chrome')
    expect(applications).toHaveLength(3)
  })

  it('候选上限固定，公开投影不含 key 且只带合法图标', () => {
    const many = Array.from({ length: FILE_APPLICATION_LIMIT + 8 }, (_, index) => ({
      key: `C:\\app${index}.exe`, name: `App ${index}`, isDefault: index === FILE_APPLICATION_LIMIT + 7
    }))
    const applications = deduplicateApplications(many)
    expect(applications).toHaveLength(FILE_APPLICATION_LIMIT)
    expect(applications[0]?.isDefault).toBe(true)
    const info = toFileApplicationInfo(applications[0], PNG)
    expect(info).toMatchObject({ name: 'App 39', isDefault: true, iconDataUrl: PNG })
    expect(info.id).toMatch(/^file-app:[0-9a-f]{64}$/)
    expect(info).not.toHaveProperty('key')
  })
})
