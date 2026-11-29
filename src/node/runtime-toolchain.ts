/** 不可变工具链版本目录；校验全部文件后发布 current.json，当前 Host 继续使用原版本直到重启。 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { rename } from 'node:fs/promises'
import { z } from 'zod'
import type { RuntimeToolchainStatus } from '../shared/runtime-toolchain'

const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const manifestSchema = z.object({ version: z.literal(1), target: z.enum(['win-x64', 'linux-x64', 'linux-arm64']), lockId: sha, nodeVersion: z.string(), pythonVersion: z.string().optional(), nodePackages: z.record(z.string(), z.string()), pythonPackages: z.record(z.string(), z.string()), files: z.record(z.string(), z.object({ sha256: sha, bytes: z.number().int().nonnegative() })) })
export type ToolchainManifest = z.infer<typeof manifestSchema>
export const currentToolchainTarget = (): string => process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
function safeName(name: string): boolean {
  return name.length > 0 && !/[\\:\x00-\x1f<>"|?*]/.test(name) && !name.startsWith('/') &&
    name.split('/').every(part => part !== '..' && part !== '.' && part.length > 0 && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

export function readRuntimeManifest(root: string): ToolchainManifest {
  const result = manifestSchema.parse(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  for (const name of Object.keys(result.files)) if (!safeName(name)) throw new Error(`运行时清单路径非法：${name}`)
  return result
}

export class RuntimeToolchainManager {
  readonly root: string
  readonly activeRoot?: string
  private readonly initialLock?: string
  private diagnostic?: string
  constructor(storageRoot: string, private readonly runtimeDir: string | null) {
    this.root = join(storageRoot, 'toolchains')
    try {
      this.activeRoot = this.selectedRoot()
      if (this.activeRoot !== undefined) this.initialLock = readRuntimeManifest(this.activeRoot).lockId
    } catch (error) { this.diagnostic = error instanceof Error ? error.message : String(error) }
  }
  private selectedRoot(): string | undefined {
    const file = join(this.root, 'current.json')
    if (existsSync(file)) {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      const id = z.object({ lockId: sha }).parse(parsed).lockId
      const selected = join(this.root, currentToolchainTarget(), id)
      const manifest = readRuntimeManifest(selected)
      if (manifest.lockId !== id || manifest.target !== currentToolchainTarget()) throw new Error('工具链版本指针与平台不符')
      return selected
    }
    const bundled = this.runtimeDir === null ? undefined : join(this.runtimeDir, 'toolchain', currentToolchainTarget())
    return bundled !== undefined && existsSync(join(bundled, 'runtime.json')) ? bundled : undefined
  }
  status(): RuntimeToolchainStatus {
    try {
      const root = this.selectedRoot()
      if (root === undefined) return { source: 'unavailable', nodePackages: {}, pythonPackages: {}, pendingRestart: false, ...(this.diagnostic !== undefined && { diagnostic: this.diagnostic }) }
      const manifest = readRuntimeManifest(root)
      return { source: root.startsWith(this.root + sep) ? 'managed' : 'bundled', lockId: manifest.lockId, pythonVersion: manifest.pythonVersion, nodePackages: manifest.nodePackages, pythonPackages: manifest.pythonPackages, pendingRestart: manifest.lockId !== this.initialLock || root !== this.activeRoot }
    } catch (error) { return { source: 'unavailable', nodePackages: {}, pythonPackages: {}, pendingRestart: false, diagnostic: error instanceof Error ? error.message : String(error) } }
  }
  private removeOwned(path: string): void {
    const checked = resolve(path)
    if (!checked.startsWith(resolve(this.root) + sep)) throw new Error('工具链清理越界')
    rmSync(checked, { recursive: true, force: true })
  }
  /** Windows 上刚解包的二进制可能被扫描器暂占，有限重试但始终保留原子提交点。 */
  private async publish(source: string, destination: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try { await rename(source, destination); return }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 6 || !(error instanceof Error) || !('code' in error) || !['EPERM', 'EACCES', 'EBUSY'].includes(String(error.code))) throw error
        await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt))
      }
    }
  }
  async installArchive(bytes: Uint8Array, expectedSha256?: string): Promise<RuntimeToolchainStatus> {
    if (bytes.byteLength > 512 * 1024 * 1024) throw new Error('运行时归档超过 512 MiB')
    if (expectedSha256 !== undefined && (!/^[a-f0-9]{64}$/.test(expectedSha256) || hash(bytes) !== expectedSha256)) throw new Error('归档 SHA-256 校验失败')
    let total = 0, count = 0
    const seen = new Set<string>()
    const entries = unzipSync(bytes, { filter: entry => {
      const name = entry.name.endsWith('/') ? entry.name.slice(0, -1) : entry.name
      if (!safeName(name)) throw new Error(`归档路径非法：${entry.name}`)
      const identity = name.toLowerCase()
      if (seen.has(identity)) throw new Error(`归档重复路径：${name}`)
      seen.add(identity); count++; total += entry.originalSize
      if (count > 30_000 || total > 1024 * 1024 * 1024) throw new Error('运行时展开量超过预算')
      return !entry.name.endsWith('/')
    } })
    const manifestBytes = entries['runtime.json'] as Uint8Array | undefined
    if (manifestBytes === undefined) throw new Error('运行时缺少 runtime.json')
    const manifest = manifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestBytes)))
    if (manifest.target !== currentToolchainTarget()) throw new Error('运行时归档平台不符')
    const names = Object.keys(manifest.files)
    if (names.length + 1 !== Object.keys(entries).length) throw new Error('运行时归档与清单文件集合不符')
    for (const name of names) {
      const body = entries[name] as Uint8Array | undefined
      if (!safeName(name) || body === undefined || body.length !== manifest.files[name].bytes || hash(body) !== manifest.files[name].sha256) throw new Error(`运行时文件校验失败：${name}`)
    }
    const required = ['bin/cogent-node', ...(manifest.pythonVersion === undefined ? [] : ['bin/cogent-python'])].map(name => manifest.target.startsWith('win') ? `${name}.exe` : name)
    for (const name of [...required, 'constraints.txt', 'lock-id', 'node-tools/esm-register.mjs']) if (!(name in manifest.files)) throw new Error(`缺少必需运行时文件：${name}`)
    const destination = join(this.root, manifest.target, manifest.lockId)
    const staging = join(this.root, `.staging-${randomUUID()}`)
    mkdirSync(staging, { recursive: true })
    try {
      for (const [name, body] of Object.entries(entries)) { const file = join(staging, name); mkdirSync(resolve(file, '..'), { recursive: true }); writeFileSync(file, body) }
      if (process.platform !== 'win32') for (const name of [...required, 'python/bin/python3', 'python/bin/python3.12']) if (existsSync(join(staging, name))) chmodSync(join(staging, name), 0o755)
      mkdirSync(resolve(destination, '..'), { recursive: true })
      if (existsSync(destination)) {
        for (const name of names) if (hash(readFileSync(join(destination, name))) !== manifest.files[name].sha256) throw new Error('已有版本内容损坏，保留原版本并停止发布')
        this.removeOwned(staging)
      } else await this.publish(staging, destination)
      writeFileSync(join(this.root, 'current.json.tmp'), JSON.stringify({ lockId: manifest.lockId }) + '\n')
      await this.publish(join(this.root, 'current.json.tmp'), join(this.root, 'current.json'))
      return this.status()
    } catch (error) { this.removeOwned(staging); throw error }
  }
  async download(url: string, expectedSha256: string): Promise<RuntimeToolchainStatus> {
    if (new URL(url).protocol !== 'https:' || !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('镜像下载需要 HTTPS 地址与预先核实的 SHA-256')
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) })
    if (!response.ok) throw new Error(`运行时下载失败：HTTP ${response.status}`)
    const chunks: Uint8Array[] = []; let total = 0
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('运行时下载响应为空')
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      const value: unknown = next.value
      if (!(value instanceof Uint8Array)) throw new Error('下载响应不是字节流')
      total += value.byteLength
      if (total > 512 * 1024 * 1024) { await reader.cancel(); throw new Error('运行时下载超限') }
      chunks.push(value)
    }
    return this.installArchive(Buffer.concat(chunks), expectedSha256)
  }
  exportArchive(): Uint8Array {
    const root = this.selectedRoot()
    if (root === undefined) throw new Error('没有可导出的工具链')
    const manifest = readRuntimeManifest(root)
    const entries: Record<string, Uint8Array> = { 'runtime.json': readFileSync(join(root, 'runtime.json')) }
    for (const [name, expected] of Object.entries(manifest.files)) {
      const file = join(root, name)
      if (!lstatSync(file).isFile()) throw new Error('工具链导出不接受链接或目录')
      const body = readFileSync(file)
      if (hash(body) !== expected.sha256) throw new Error(`工具链已变更：${name}`)
      entries[name] = body
    }
    return zipSync(entries, { level: 6 })
  }
  /** Host 退出后由下次启动清理；永不删除 activeRoot 或当前指针引用的版本。 */
  pruneInactive(): void {
    const targetRoot = join(this.root, currentToolchainTarget())
    let selected: string | undefined
    try { selected = this.selectedRoot() }
    catch (error) { this.diagnostic = error instanceof Error ? error.message : String(error); return }
    for (const name of existsSync(this.root) ? readdirSync(this.root) : []) {
      if (/^\.staging-[a-f0-9-]{36}$/.test(name)) this.removeOwned(join(this.root, name))
    }
    for (const name of existsSync(targetRoot) ? readdirSync(targetRoot) : []) {
      const directory = join(targetRoot, name)
      if (/^[a-f0-9]{64}$/.test(name) && directory !== selected && directory !== this.activeRoot) this.removeOwned(directory)
    }
    const retained = new Set([this.initialLock, selected === undefined ? undefined : readRuntimeManifest(selected).lockId])
    const overlayRoot = resolve(this.root, '..', 'runtime-overlay')
    for (const name of existsSync(overlayRoot) ? readdirSync(overlayRoot) : []) {
      if (!/^[a-f0-9]{64}$/.test(name) || retained.has(name)) continue
      const directory = resolve(overlayRoot, name)
      if (!directory.startsWith(overlayRoot + sep)) throw new Error('附加区清理越界')
      rmSync(directory, { recursive: true, force: true })
    }
  }
}
