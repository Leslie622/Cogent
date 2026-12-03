/** 两类凭据共用加密准入与恢复备份；Linux basic_text 不提供安全保护，不能视为可用后端。 */
import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync } from 'node:fs'

export function assertSafeStorageAvailable(): void {
  // backend 探测 API 只在 Linux 存在，Windows/macOS 不调用它。
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法安全保存凭据')
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    throw new Error('系统安全存储不可用（basic_text），请启用系统密钥环后重试')
}

/** 用户显式恢复前保留不可读原文；备份失败阻止覆盖，不把失败状态当成空凭据表。 */
export function backupDegradedCredentialFile(path: string): void {
  if (existsSync(path)) copyFileSync(path, `${path}.corrupt.${Date.now()}.${randomUUID()}.bak`, constants.COPYFILE_EXCL)
}
