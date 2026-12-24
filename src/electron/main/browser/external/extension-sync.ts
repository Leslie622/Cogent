/** 将随包 MV3 扩展静态文件同步至稳定目录（按清单版本号比对替换，不含任何用户数据）。 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

interface ManifestMeta {
  version: string
  manifest_version: number
}

function readManifestMeta(dir: string): ManifestMeta | null {
  const file = join(dir, 'manifest.json')
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ManifestMeta>
    if (raw.manifest_version !== 3 || typeof raw.version !== 'string' || raw.version.length === 0) return null
    return { manifest_version: raw.manifest_version, version: raw.version }
  } catch {
    return null
  }
}

export function resolveExtensionInstallDir(desktopUserData: string, channel = 'stable'): string {
  const safeChannel = /^[a-z0-9_-]{1,32}$/i.test(channel) ? channel : 'stable'
  return join(desktopUserData, 'Cogent', safeChannel, 'browser-extension')
}

export interface SyncExtensionResult {
  targetDir: string
  version: string
  updated: boolean
}

export function syncBrowserExtensionDirectory(
  bundledDir: string,
  targetDir: string,
  options: { onlyIfInstalled?: boolean } = {}
): SyncExtensionResult {
  const source = readManifestMeta(bundledDir)
  if (!source) throw new Error('随包浏览器扩展清单缺失或无效')
  const current = readManifestMeta(targetDir)
  if (options.onlyIfInstalled && !current) {
    return { targetDir, version: source.version, updated: false }
  }
  if (current?.version === source.version) {
    return { targetDir, version: source.version, updated: false }
  }
  mkdirSync(join(targetDir, '..'), { recursive: true })
  rmSync(targetDir, { recursive: true, force: true })
  cpSync(bundledDir, targetDir, { recursive: true })
  return { targetDir, version: source.version, updated: true }
}
