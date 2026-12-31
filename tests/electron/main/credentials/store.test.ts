/** 加密和持久写入均可能失败；失败不能让进程缓存领先磁盘。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
const { files, cipher, write, backup } = vi.hoisted(() => ({
  files: new Map<string, string>(),
  cipher: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(value)),
    decryptString: vi.fn((value: Buffer) => value.toString())
  }, write: vi.fn(), backup: vi.fn()
}))
vi.mock('electron', () => ({ app: { getPath: () => '/profile' }, safeStorage: cipher }))
vi.mock('node:fs', () => ({
  existsSync: (path: string) => files.has(path), readFileSync: (path: string) => files.get(path),
  copyFileSync: backup, chmodSync: vi.fn(), constants: { COPYFILE_EXCL: 1 }
}))
vi.mock('../../../../src/electron/main/storage-root', () => ({ storageRoot: () => '/isolated', ensureRoot: () => {}, migrateFromUserData: () => {}, writeFileAtomic: write }))
import { CredentialStore } from '../../../../src/electron/main/credentials/store'
const filePath = join('/isolated', 'credentials.json')
beforeEach(() => {
  files.clear(); vi.clearAllMocks()
  cipher.isEncryptionAvailable.mockReturnValue(true)
  cipher.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
  cipher.encryptString.mockReset().mockImplementation(value => Buffer.from(value))
  cipher.decryptString.mockReset().mockImplementation(value => value.toString())
  write.mockReset().mockImplementation((path: string, content: string) => files.set(path, content))
  backup.mockReset().mockImplementation((source: string, target: string) => {
    const content = files.get(source)
    if (content === undefined) throw new Error('备份源不存在')
    files.set(target, content)
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
it('替换与删除落盘失败保留旧 key，重试只在提交成功后发布', () => {
  const store = new CredentialStore()
  store.write('mock', 'old-synthetic')
  write.mockImplementationOnce(() => { throw new Error('写入失败') })
  expect(() => store.write('mock', 'new-synthetic')).toThrow('写入失败')
  expect(store.read('mock')).toBe('old-synthetic')
  write.mockImplementationOnce(() => { throw new Error('删除失败') })
  expect(() => store.remove('mock')).toThrow('删除失败')
  expect(store.read('mock')).toBe('old-synthetic')
  cipher.encryptString.mockImplementationOnce(() => { throw new Error('加密失败') })
  expect(() => store.write('mock', 'new-synthetic')).toThrow('加密失败')
  expect(store.read('mock')).toBe('old-synthetic')
  store.write('mock', 'new-synthetic')
  expect(store.read('mock')).toBe('new-synthetic')
  store.remove('mock')
  expect(store.listConfigured()).toEqual([])
})

it('搜索授权跟随凭据重启恢复，换 Key 或删除后重填不继承，旧界面不能授权新 Key', () => {
  const store = new CredentialStore()
  store.write('p', 'first')
  const before = store.listConfigured()[0]
  expect(before.hostedSearch).toBeUndefined()
  store.setHostedSearch('p', before.revision!, true)
  expect(store.listConfigured()[0]).not.toHaveProperty('apiKey')
  const loaded = new CredentialStore()
  expect(loaded.readAll()).toEqual({ p: { apiKey: 'first', hostedSearch: 'deepseek-official' } })
  const revision = loaded.listConfigured()[0].revision!
  write.mockImplementationOnce(() => { throw new Error('写入失败') })
  expect(() => loaded.setHostedSearch('p', revision, false)).toThrow('写入失败')
  expect(loaded.listConfigured()[0].hostedSearch).toBe('deepseek-official')
  loaded.write('p', 'second')
  expect(() => loaded.setHostedSearch('p', revision, true)).toThrow('凭据已变更')
  expect(loaded.readAll()).toEqual({ p: { apiKey: 'second' } })
  loaded.setHostedSearch('p', loaded.listConfigured()[0].revision!, true)
  loaded.remove('p')
  loaded.write('p', 'second')
  expect(new CredentialStore().readAll()).toEqual({ p: { apiKey: 'second' } })
})

it('Linux basic_text 即使报告加密可用也拒绝写入与删除，保留旧文件和缓存', () => {
  vi.stubGlobal('process', { ...process, platform: 'linux' })
  const store = new CredentialStore()
  store.write('mock', 'old-synthetic')
  const original = files.get(filePath)
  vi.clearAllMocks()
  cipher.getSelectedStorageBackend.mockReturnValue('basic_text')
  expect(() => store.assertAvailable()).toThrow('安全存储不可用')
  expect(() => store.write('mock', 'new-synthetic')).toThrow('安全存储不可用')
  expect(() => store.remove('mock')).toThrow('安全存储不可用')
  expect(store.read('mock')).toBe('old-synthetic')
  expect(files.get(filePath)).toBe(original)
  expect(cipher.encryptString).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(backup).not.toHaveBeenCalled()
})

it('加密后端不可用时清除也失败，不能把已有凭据清空', () => {
  const store = new CredentialStore()
  store.write('mock', 'old-synthetic')
  const original = files.get(filePath)
  vi.clearAllMocks()
  cipher.isEncryptionAvailable.mockReturnValue(false)
  expect(() => store.remove('mock')).toThrow('安全存储不可用')
  expect(store.read('mock')).toBe('old-synthetic')
  expect(files.get(filePath)).toBe(original)
  expect(write).not.toHaveBeenCalled()
})

it.each(['win32', 'darwin'])('%s 不提供Linux backend API时仍可保存和删除API key', platform => {
  vi.stubGlobal('process', { ...process, platform })
  const backend = cipher.getSelectedStorageBackend
  Object.defineProperty(cipher, 'getSelectedStorageBackend', { value: undefined, configurable: true, writable: true })
  try {
    const store = new CredentialStore()
    store.write('mock', 'platform-synthetic')
    expect(new CredentialStore().read('mock')).toBe('platform-synthetic')
    store.remove('mock')
    expect(new CredentialStore().readAll()).toEqual({})
  } finally {
    Object.defineProperty(cipher, 'getSelectedStorageBackend', { value: backend, configurable: true, writable: true })
  }
})

it.each(['JSON非法', '解密失败', 'basic_text'])('%s 降级后删除拒绝，恢复写入前备份原文件', failure => {
  const original = failure === 'JSON非法' ? '{broken-json' : JSON.stringify({ version: 1, providers: { mock: { apiKey: Buffer.from('old-synthetic').toString('base64') } } })
  files.set(filePath, original)
  if (failure === '解密失败') cipher.decryptString.mockImplementationOnce(() => { throw new Error('DPAPI 解密失败') })
  if (failure === 'basic_text') {
    vi.stubGlobal('process', { ...process, platform: 'linux' })
    cipher.getSelectedStorageBackend.mockReturnValue('basic_text')
  }
  const store = new CredentialStore()
  expect(store.readAll()).toEqual({})
  expect(store.status().error).not.toBeNull()
  cipher.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
  expect(() => store.remove('mock')).toThrow('降级')
  expect(files.get(filePath)).toBe(original)
  expect(write).not.toHaveBeenCalled()
  expect(backup).not.toHaveBeenCalled()
  store.write('mock', 'restored-synthetic')
  const backups = [...files].filter(([path]) => path.startsWith(filePath + '.corrupt.'))
  expect(backups).toHaveLength(1)
  expect(backups[0][1]).toBe(original)
  expect(store.status()).toEqual({ error: null })
  expect(new CredentialStore().read('mock')).toBe('restored-synthetic')
})

it('降级恢复的备份或落盘失败均保留原文件，不能发布新缓存', () => {
  const original = '{broken-json'
  files.set(filePath, original)
  const store = new CredentialStore()
  store.readAll()
  backup.mockImplementationOnce(() => { throw new Error('备份失败') })
  expect(() => store.write('mock', 'new-synthetic')).toThrow('备份失败')
  expect(write).not.toHaveBeenCalled()
  expect(files.get(filePath)).toBe(original)
  write.mockImplementationOnce(() => { throw new Error('写入失败') })
  expect(() => store.write('mock', 'new-synthetic')).toThrow('写入失败')
  expect(files.get(filePath)).toBe(original)
  expect(store.readAll()).toEqual({})
  expect(store.status().error).not.toBeNull()
  expect([...files.values()].filter(value => value === original)).toHaveLength(2)
})
