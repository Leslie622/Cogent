/**
 * 随包托管工具链完整性校验与旧 overlay 回收。
 * 工具链全部随安装包只读交付，移除用户导入/导出/下载与 current.json 指针管理。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { z } from 'zod'

const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const sha = z.string().regex(/^[a-f0-9]{64}$/)

const manifestSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  target: z.enum(['win-x64', 'linux-x64', 'linux-arm64']),
  lockId: sha,
  nodeVersion: z.string(),
  pythonVersion: z.string().optional(),
  nodePackages: z.record(z.string(), z.string()),
  pythonPackages: z.record(z.string(), z.string()),
  fonts: z.array(z.string()).optional(),
  files: z.record(z.string(), z.object({ sha256: sha, bytes: z.number().int().nonnegative() }))
})

export type ToolchainManifest = z.infer<typeof manifestSchema>

export const currentToolchainTarget = (): string => (process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`)

function safeName(name: string): boolean {
  return name.length > 0 && !/[\\:\x00-\x1f<>"|?*]/.test(name) && !name.startsWith('/') &&
    name.split('/').every(part => part !== '..' && part !== '.' && part.length > 0 && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

export function readRuntimeManifest(root: string): ToolchainManifest {
  const result = manifestSchema.parse(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  for (const name of Object.keys(result.files)) {
    if (!safeName(name)) throw new Error(`运行时清单路径非法：${name}`)
  }
  return result
}

export function verifyRuntimeIntegrity(root: string): { ok: boolean; manifest: ToolchainManifest; errors: string[] } {
  const manifest = readRuntimeManifest(root)
  const errors: string[] = []
  if (manifest.target !== currentToolchainTarget()) {
    errors.push(`工具链平台不符：期望 ${currentToolchainTarget()}，实际 ${manifest.target}`)
  }
  for (const [name, expected] of Object.entries(manifest.files)) {
    const file = join(root, name)
    if (!existsSync(file)) {
      errors.push(`缺少随包文件：${name}`)
      continue
    }
    const bytes = readFileSync(file)
    if (bytes.byteLength !== expected.bytes || hash(bytes) !== expected.sha256) {
      errors.push(`随包文件校验失败：${name}`)
    }
  }
  return { ok: errors.length === 0, manifest, errors }
}

export class RuntimeToolchainManager {
  readonly storageRoot: string
  readonly activeRoot?: string
  readonly activeLockId?: string
  readonly diagnostic?: string

  constructor(storageRoot: string, runtimeDir: string | null) {
    this.storageRoot = storageRoot
    if (runtimeDir === null) return
    const bundled = join(runtimeDir, 'toolchain', currentToolchainTarget())
    if (!existsSync(join(bundled, 'runtime.json'))) return
    try {
      const manifest = readRuntimeManifest(bundled)
      if (manifest.target !== currentToolchainTarget()) throw new Error('随包工具链平台与当前系统不符')
      this.activeRoot = bundled
      this.activeLockId = manifest.lockId
    } catch (error) {
      this.diagnostic = error instanceof Error ? error.message : String(error)
    }
  }

  /** 只在当前随包身份已确认时回收旧区；身份缺失不能被解释成“所有用户附加区均已过期”。 */
  pruneInactive(): void {
    if (this.activeLockId === undefined) return
    const overlayRoot = resolve(this.storageRoot, 'runtime-overlay')
    if (existsSync(overlayRoot)) {
      for (const name of readdirSync(overlayRoot)) {
        const cleanLock = name.endsWith('.lock') ? name.slice(0, -5) : name
        if (!/^[a-f0-9]{64}$/.test(cleanLock) || cleanLock === this.activeLockId) continue
        const target = resolve(overlayRoot, name)
        if (!target.startsWith(overlayRoot + sep)) throw new Error('附加区清理越界')
        this.removeInactive(target)
      }
    }
    // 清理旧版独立导入遗留的 <storageRoot>/toolchains 缓存目录
    const legacyRoot = resolve(this.storageRoot, 'toolchains')
    if (existsSync(legacyRoot) && legacyRoot.startsWith(resolve(this.storageRoot) + sep)) {
      this.removeInactive(legacyRoot)
    }
  }

  private removeInactive(path: string): void {
    try {
      rmSync(path, { recursive: true, force: true })
    } catch (error) {
      // 回收是尽力操作；Windows 文件占用或权限错误留下旧区待下次重试，不阻断应用启动。
      process.stderr.write(`[runtime-toolchain] 回收旧运行时目录失败（${path}）：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
}
