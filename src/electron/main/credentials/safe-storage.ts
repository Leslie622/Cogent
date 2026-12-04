/** 两类凭据共用加密准入与恢复备份；Linux basic_text 不提供安全保护，不能视为可用后端。 */
import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync } from 'node:fs'

export function assertSafeStorageAvailable(): void {
  // backend 探测 API 只在 Linux 存在，Windows/macOS 不调用它。
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法安全保存凭据')
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    throw new Error('系统安全存储不可用（basic_text），请启用系统密钥环后重试')
}

/** 用户显式恢复前保留不可读原文；备份失败阻止覆盖，不把失败状态当成空凭据表。 */
export function backupDegradedCredentialFile(path: string): void {
  if (!existsSync(path)) return
  const target = `${path}.corrupt.${Date.now()}.${randomUUID()}.bak`
  copyFileSync(path, target, constants.COPYFILE_EXCL)
  // 备份仍是密文/降级内容，不能在 POSIX 上落成 0644 给同机其他用户读。
  if (process.platform !== 'win32') chmodSync(target, 0o600)
}
