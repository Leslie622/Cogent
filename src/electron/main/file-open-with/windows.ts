/** Windows 适配器：固定 PowerShell + 编码脚本，文件路径与 handler 只经环境变量传递。 */
import { win32 } from 'node:path'
import { parseWindowsApplications } from '../../../node/file-open-with/windows-parse'
import type { FileApplicationAdapter, NativeFileApplication } from '../../../node/file-open-with/contract'
import { WINDOWS_FILE_APP_SCRIPT } from './windows-script'

export type RunNative = (command: string, args: string[], env?: NodeJS.ProcessEnv, detached?: boolean) => Promise<string>

const ENCODED = Buffer.from(WINDOWS_FILE_APP_SCRIPT, 'utf16le').toString('base64')

export function powershellPath(): string {
  return win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** 路径进入 Shell 前统一成反斜杠：`SHCreateItemFromParsingName` 对 `C:/...` 返回 E_INVALIDARG。 */
export function createWindowsAdapter(run: RunNative): FileApplicationAdapter {
  const call = (path: string, action: 'query' | 'open', handler = '', includeIcons = true): Promise<string> =>
    run(
      powershellPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', ENCODED],
      {
        COGENT_FILE_APP_PATH: win32.normalize(path),
        COGENT_FILE_APP_ACTION: action,
        COGENT_FILE_APP_HANDLER: handler,
        COGENT_FILE_APP_INCLUDE_ICONS: includeIcons ? '1' : '0'
      }
    )
  return {
    async query(path, options): Promise<NativeFileApplication[]> {
      return parseWindowsApplications(await call(path, 'query', '', options?.includeIcons !== false))
    },
    async open(application: NativeFileApplication, path: string): Promise<void> {
      await call(path, 'open', application.key)
    }
  }
}
