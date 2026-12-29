/** 打开方式服务：renderer 只持不透明 id，打开时重查并匹配同一应用。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ app: { getFileIcon: vi.fn(() => Promise.resolve({ isEmpty: () => true, toDataURL: () => '' })) } }))
import { createFileOpenWithService } from '../../../../src/electron/main/file-open-with'
import { applicationId, type FileApplicationAdapter } from '../../../../src/node/file-open-with/contract'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function createAdapter(): {
  adapter: FileApplicationAdapter
  query: ReturnType<typeof vi.fn>
  open: ReturnType<typeof vi.fn>
} {
  const query = vi.fn(() => Promise.resolve([
    { key: 'C:\\Apps\\Code.exe', name: 'Visual Studio Code', isDefault: true, iconPath: 'C:\\Apps\\Code.exe' },
    { key: 'C:\\Apps\\Other.exe', name: 'Other', isDefault: false, iconDataUrl: PNG }
  ]))
  const open = vi.fn(() => Promise.resolve())
  return { adapter: { query, open }, query, open }
}

const getIcon = vi.fn(() => Promise.resolve(PNG))

beforeEach(() => { vi.clearAllMocks() })

describe('打开方式服务', () => {
  it('查询返回不透明 id 与应用图标，默认项保持', async () => {
    const { adapter } = createAdapter()
    const service = createFileOpenWithService({ adapter, getIcon })
    const applications = await service.query('C:\\Docs\\a.md')
    expect(applications.map(application => application.name)).toEqual(['Visual Studio Code', 'Other'])
    expect(applications[0]).toMatchObject({ id: applicationId('C:\\Apps\\Code.exe'), isDefault: true, iconDataUrl: PNG })
    expect(getIcon).toHaveBeenCalledWith('C:\\Apps\\Code.exe')
    expect(applications[0]).not.toHaveProperty('key')
  })

  it('打开时重查（不取图标）并匹配同一 id；伪造 id 与相对路径不启动', async () => {
    const { adapter, query, open } = createAdapter()
    const service = createFileOpenWithService({ adapter, getIcon })
    await service.open(applicationId('C:\\Apps\\Other.exe'), 'C:\\Docs\\a.md')
    expect(query.mock.lastCall).toEqual(['C:\\Docs\\a.md', { includeIcons: false }])
    expect(open.mock.lastCall).toEqual([expect.objectContaining({ key: 'C:\\Apps\\Other.exe' }), 'C:\\Docs\\a.md'])
    await expect(service.open('file-app:' + '0'.repeat(64), 'C:\\Docs\\a.md')).rejects.toThrow('已不可用')
    await expect(service.open('C:\\Apps\\Other.exe', 'C:\\Docs\\a.md')).rejects.toThrow('不合法')
    await expect(service.open(applicationId('C:\\Apps\\Other.exe'), 'relative/a.md')).rejects.toThrow('绝对路径')
    expect(open.mock.calls).toHaveLength(1)
  })

  it('系统查询失败降级为空列表，不把错误抛给菜单', async () => {
    const { adapter, query } = createAdapter()
    query.mockRejectedValueOnce(new Error('powershell blocked'))
    const service = createFileOpenWithService({ adapter, getIcon })
    await expect(service.query('C:\\Docs\\a.md')).resolves.toEqual([])
  })

  it('Windows 同扩展名查询命中短时缓存并合并并发，失败不缓存，open 始终绕过缓存重查', async () => {
    const { adapter, query, open } = createAdapter()
    let current = 1_000
    const service = createFileOpenWithService({ adapter, getIcon, platform: 'win32', cacheTtlMs: 60_000, now: () => current })

    // 首次失败不缓存，紧接着再查可恢复成功。
    query.mockRejectedValueOnce(new Error('transient'))
    await expect(service.query('C:\\Docs\\a.ts')).resolves.toEqual([])
    const [first, second] = await Promise.all([
      service.query('C:\\Docs\\a.ts'),
      service.query('C:\\Other\\B.TS')
    ])
    expect(first).toEqual(second)
    expect(query).toHaveBeenCalledTimes(2)

    // TTL 内不同路径同扩展名直接命中缓存，不再拉起 PowerShell。
    current += 30_000
    await expect(service.query('D:\\Workspace\\c.ts')).resolves.toEqual(first)
    expect(query).toHaveBeenCalledTimes(2)

    // open 始终绕过缓存重查身份。
    await service.open(applicationId('C:\\Apps\\Other.exe'), 'C:\\Docs\\a.ts')
    expect(query).toHaveBeenCalledTimes(3)
    expect(query.mock.lastCall).toEqual(['C:\\Docs\\a.ts', { includeIcons: false }])
    expect(open).toHaveBeenCalledTimes(1)

    // 超过 TTL 后重新查询。
    current += 31_000
    await service.query('D:\\Workspace\\d.ts')
    expect(query).toHaveBeenCalledTimes(4)
  })
})
