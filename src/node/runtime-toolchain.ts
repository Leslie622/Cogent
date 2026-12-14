/**
 * 随包托管工具链完整性校验与旧 overlay 回收。
 * 工具链全部随安装包只读交付，移除用户导入/导出/下载与 current.json 指针管理。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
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

/** 未分发的平台保留自己的名字以自然缺省，不能把 macOS/其他架构指向 Linux 或 win-x64。 */
export const currentToolchainTarget = (platform: NodeJS.Platform = process.platform, arch: string = process.arch): string => `${platform === 'win32' ? 'win' : platform}-${arch}`

function safeName(name: string): boolean {
  return name.length > 0 && !/[\\:\x00-\x1f<>"|?*]/.test(name) && !name.startsWith('/') &&
    name.split('/').every(part => part !== '..' && part !== '.' && part.length > 0 && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

export function readRuntimeManifest(root: string): ToolchainManifest {
  return parseRuntimeManifest(readFileSync(join(root, 'runtime.json'), 'utf8'))
}

function parseRuntimeManifest(source: string): ToolchainManifest {
  const result = manifestSchema.parse(JSON.parse(source))
  for (const name of Object.keys(result.files)) {
    if (!safeName(name)) throw new Error(`运行时清单路径非法：${name}`)
  }
  return result
}

/** Python 运行期会改写/新增字节码；它是缓存而非信任锚，完整性只核源文件与随包资产。 */
const integrityEntries = (manifest: ToolchainManifest): Array<[string, { sha256: string; bytes: number }]> =>
  Object.entries(manifest.files).filter(([name]) => !name.split('/').includes('__pycache__'))

export function verifyRuntimeIntegrity(root: string): { ok: boolean; manifest: ToolchainManifest; errors: string[] } {
  const manifest = readRuntimeManifest(root)
  const errors: string[] = []
  if (manifest.target !== currentToolchainTarget()) {
    errors.push(`工具链平台不符：期望 ${currentToolchainTarget()}，实际 ${manifest.target}`)
  }
  const entries = integrityEntries(manifest)
  const linked = symlinkedParents(root, entries.map(([name]) => name))
  if (linked.length > 0) return { ok: false, manifest, errors: [...errors, `随包文件路径包含符号链接：${linked.slice(0, 3).join('、')}`] }
  for (const [name, expected] of entries) {
    const file = join(root, name)
    try {
      // 同步版与异步版同口径：文件本身也必须是常规文件，不能跟随软链读取外部内容。
      const info = lstatSync(file)
      if (!info.isFile()) { errors.push(`随包文件不是常规文件：${name}`); continue }
      const bytes = readFileSync(file)
      if (bytes.byteLength !== expected.bytes || hash(bytes) !== expected.sha256) {
        errors.push(`随包文件校验失败：${name}`)
      }
    } catch { errors.push(`缺少或无法读取随包文件：${name}`) }
  }
  return { ok: errors.length === 0, manifest, errors }
}

/** 启动关键路径的核心入口：Node/Python/Bash/办公 shim。它们缺失才是“根本起不来”，其余文件由后台全量校验兜底。 */
const CORE_ENTRY = /^(?:cogent-(?:node|python|office)|node|python3?|bash)(?:\.exe)?$/i
const NOT_CORE = /(?:^|\/)(?:Lib|lib|site-packages|dist-info|venv|__pycache__)(?:\/|$)/

export function coreRuntimeEntries(manifest: ToolchainManifest): string[] {
  return Object.keys(manifest.files).filter(name => CORE_ENTRY.test(name.split('/').at(-1) ?? '') && !NOT_CORE.test(name))
}

/**
 * 冷启动只做 stat 级核心校验（<50ms）：清单、平台与核心入口存在且大小一致。
 * 450 MB 全量 SHA-256 不再阻塞握手，见 `verifyRuntimeIntegrityAsync` 的延迟调用。
 */
/** 只检查清单路径的中间目录：根目录本身允许由调用方定位，根内的软链会把“随包”变成任意本机路径。 */
function symlinkedParents(root: string, names: Iterable<string>): string[] {
  const dirs = parentDirectories(names)
  const linked: string[] = []
  for (const dir of dirs) {
    try { if (lstatSync(join(root, dir)).isSymbolicLink()) linked.push(dir) } catch { /* 缺失目录由文件读取报错 */ }
  }
  return linked
}

function parentDirectories(names: Iterable<string>): string[] {
  const dirs = new Set<string>()
  for (const name of names) {
    let end = name.lastIndexOf('/')
    while (end > 0) {
      const dir = name.slice(0, end)
      // 已遇到的目录及其祖先都已收集，不为每个文件重复拆解整条路径。
      if (dirs.has(dir)) break
      dirs.add(dir)
      end = dir.lastIndexOf('/')
    }
  }
  return [...dirs]
}

/** 后台路径也须让出 Host 事件循环；setImmediate 只能推迟同步扫描，不能让扫描本身非阻塞。 */
async function symlinkedParentsAsync(root: string, names: Iterable<string>): Promise<string[]> {
  const dirs = parentDirectories(names), linked: string[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(16, dirs.length) }, async () => {
    while (next < dirs.length) {
      const dir = dirs[next++]
      try { if ((await lstat(join(root, dir))).isSymbolicLink()) linked.push(dir) } catch { /* 缺失目录由文件读取报错 */ }
    }
  }))
  return linked
}

export function verifyRuntimeCore(root: string): { ok: boolean; manifest?: ToolchainManifest; errors: string[] } {
  let manifest: ToolchainManifest
  try { manifest = readRuntimeManifest(root) } catch (error) { return { ok: false, errors: [`随包工具链清单不可用：${error instanceof Error ? error.message : String(error)}`] } }
  const errors: string[] = []
  if (manifest.target !== currentToolchainTarget()) errors.push(`工具链平台不符：期望 ${currentToolchainTarget()}，实际 ${manifest.target}`)
  const core = coreRuntimeEntries(manifest)
  if (core.length === 0) errors.push('随包工具链清单没有 Node/Python/Bash 核心入口')
  const linked = symlinkedParents(root, core)
  if (linked.length > 0) return { ok: false, manifest, errors: [...errors, `随包核心入口路径包含符号链接：${linked.slice(0, 3).join('、')}`] }
  for (const name of core) {
    const file = join(root, name)
    try {
      const info = lstatSync(file)
      // 核心入口必须是常规文件：软链会把“随包”变成任意本机路径。
      if (!info.isFile()) errors.push(`随包核心入口不是常规文件：${name}`)
      else if (info.size !== manifest.files[name].bytes) errors.push(`随包核心入口大小不符：${name}`)
    } catch { errors.push(`缺少或无法读取随包核心入口：${name}`) }
  }
  return errors.length === 0 ? { ok: true, manifest, errors } : { ok: false, manifest, errors }
}

/** Host 后台核验：清单读取、父目录检查与内容哈希均异步；全部通过前办公作业继续等待。 */
export async function verifyRuntimeIntegrityAsync(root: string): Promise<{ ok: boolean; manifest: ToolchainManifest; errors: string[] }> {
  const manifest = parseRuntimeManifest(await readFile(join(root, 'runtime.json'), 'utf8')), errors: string[] = []
  if (manifest.target !== currentToolchainTarget()) errors.push('随包工具链平台与当前系统不符')
  const entries = integrityEntries(manifest)
  if (entries.length === 0) errors.push('随包工具链清单没有文件')
  const linked = await symlinkedParentsAsync(root, entries.map(([name]) => name))
  if (linked.length > 0) return { ok: false, manifest, errors: [...errors, `随包文件路径包含符号链接：${linked.slice(0, 3).join('、')}`] }
  let next = 0
  await Promise.all(Array.from({ length: Math.min(16, entries.length) }, async () => {
    while (next < entries.length) {
      const [name, expected] = entries[next++]
      try {
        const file = join(root, name), info = await lstat(file)
        if (!info.isFile() || info.size !== expected.bytes) { errors.push(`随包文件大小/类型不符：${name}`); continue }
        const digest = createHash('sha256')
        for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer)
        if (digest.digest('hex') !== expected.sha256) errors.push(`随包文件校验失败：${name}`)
      } catch { errors.push(`缺少或无法读取随包文件：${name}`) }
    }
  }))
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
