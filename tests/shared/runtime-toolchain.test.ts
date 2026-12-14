/** 随包托管工具链校验与旧 overlay 回收测试。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, type PathLike, type RmOptions } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RuntimeToolchainManager, currentToolchainTarget, verifyRuntimeCore, verifyRuntimeIntegrity, verifyRuntimeIntegrityAsync } from '../../src/node/runtime-toolchain'

const removalFailures = vi.hoisted(() => new Map<string, string>())
const integrityIo = vi.hoisted(() => ({ observe: false, syncReads: 0, syncStats: 0, parentChecks: 0, contentReads: 0 }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>): ReturnType<typeof actual.readFileSync> => {
      if (integrityIo.observe) integrityIo.syncReads++
      return actual.readFileSync(...args)
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>): ReturnType<typeof actual.lstatSync> => {
      if (integrityIo.observe) integrityIo.syncStats++
      return actual.lstatSync(...args)
    },
    createReadStream: (...args: Parameters<typeof actual.createReadStream>): ReturnType<typeof actual.createReadStream> => {
      if (integrityIo.observe) integrityIo.contentReads++
      return actual.createReadStream(...args)
    },
    rmSync: (path: PathLike, options?: RmOptions): void => {
      const code = typeof path === 'string' ? removalFailures.get(path) : undefined
      if (code !== undefined) throw Object.assign(new Error(`模拟文件占用：${code}`), { code })
      actual.rmSync(path, options)
    }
  }
})
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>): Promise<Awaited<ReturnType<typeof actual.lstat>>> => {
      const info = await actual.lstat(...args)
      if (integrityIo.observe && info.isDirectory()) integrityIo.parentChecks++
      return info
    }
  }
})

const roots: string[] = []
afterEach(() => {
  integrityIo.observe = false
  removalFailures.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createBundledRuntime(lockId = 'a'.repeat(64), tamper?: (dir: string) => void): { storageRoot: string; runtimeDir: string; toolchainDir: string } {
  const base = mkdtempSync(join(tmpdir(), 'cogent-rt-'))
  roots.push(base)
  const storageRoot = join(base, 'storage')
  const runtimeDir = join(base, 'resources-runtime')
  const target = currentToolchainTarget()
  const toolchainDir = join(runtimeDir, 'toolchain', target)
  mkdirSync(join(toolchainDir, 'bin'), { recursive: true })
  const ext = process.platform === 'win32' ? '.exe' : ''
  const entries: Record<string, string> = {
    [`bin/cogent-node${ext}`]: 'node-shim',
    [`bin/cogent-python${ext}`]: 'python-shim',
    [`bin/cogent-office${ext}`]: 'office-shim',
    'constraints.txt': 'pypdf==7.2.0\n',
    'lock-id': `${lockId}\n`
  }
  const files: Record<string, { sha256: string; bytes: number }> = {}
  for (const [rel, body] of Object.entries(entries)) {
    const abs = join(toolchainDir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    const buf = Buffer.from(body)
    writeFileSync(abs, buf)
    files[rel] = { sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.byteLength }
  }
  writeFileSync(
    join(toolchainDir, 'runtime.json'),
    JSON.stringify({
      version: 2,
      target,
      lockId,
      nodeVersion: '22.23.5',
      pythonVersion: '3.12.14',
      nodePackages: { docx: '9.5.1' },
      pythonPackages: { pypdf: '7.2.0' },
      fonts: ['NotoSansSC-Regular.ttf'],
      files
    })
  )
  tamper?.(toolchainDir)
  return { storageRoot, runtimeDir, toolchainDir }
}

describe('启动关键路径的核心校验', () => {
  it('只 stat 核心入口：非核心内容已被篡改也能通过，全量校验仍然拒绝', async () => {
    const { toolchainDir } = createBundledRuntime('a'.repeat(64), dir => { writeFileSync(join(dir, 'constraints.txt'), 'pypdf==9.9.9\n') })
    const core = verifyRuntimeCore(toolchainDir)
    expect(core.ok).toBe(true)
    expect(core.manifest?.target).toBe(currentToolchainTarget())
    expect((await verifyRuntimeIntegrityAsync(toolchainDir)).ok).toBe(false)
  })
  it('核心入口缺失、大小不符或被替换成软链都拒绝启动', () => {
    const missing = createBundledRuntime('a'.repeat(64), dir => { rmSync(join(dir, 'bin', `cogent-node${process.platform === 'win32' ? '.exe' : ''}`)) })
    expect(verifyRuntimeCore(missing.toolchainDir).errors).toContainEqual(expect.stringContaining('缺少或无法读取随包核心入口'))
    const resized = createBundledRuntime('a'.repeat(64), dir => { writeFileSync(join(dir, 'bin', `cogent-python${process.platform === 'win32' ? '.exe' : ''}`), 'longer-than-declared') })
    expect(verifyRuntimeCore(resized.toolchainDir).errors).toContainEqual(expect.stringContaining('大小不符'))
    // Windows 普通用户默认无 symlink 权限（需开发者模式），用目录联接触发同一 lstat 分支。
    if (process.platform === 'win32') {
      const linked = createBundledRuntime('a'.repeat(64), dir => {
        const file = join(dir, 'bin', 'cogent-office.exe')
        rmSync(file); mkdirSync(join(dir, 'outside')); symlinkSync(join(dir, 'outside'), file, 'junction')
      })
      expect(verifyRuntimeCore(linked.toolchainDir).errors).toContainEqual(expect.stringContaining('不是常规文件'))
    } else {
      const linked = createBundledRuntime('a'.repeat(64), dir => {
        const file = join(dir, 'bin', 'cogent-office'), outside = join(dir, 'outside')
        writeFileSync(outside, readFileSync(file)); rmSync(file); symlinkSync(outside, file)
      })
      expect(verifyRuntimeCore(linked.toolchainDir).errors).toContainEqual(expect.stringContaining('不是常规文件'))
    }
  })
  it('核心入口的中间目录是软链时拒绝，避免把校验导向任意本机路径', async () => {
    const linked = createBundledRuntime('a'.repeat(64), dir => {
      const bin = join(dir, 'bin'), outside = join(dir, 'outside-bin')
      renameSync(bin, outside)
      symlinkSync(outside, bin, process.platform === 'win32' ? 'junction' : 'dir')
    })
    expect(verifyRuntimeCore(linked.toolchainDir).errors).toContainEqual(expect.stringContaining('路径包含符号链接'))
    expect(verifyRuntimeIntegrity(linked.toolchainDir).errors).toContainEqual(expect.stringContaining('路径包含符号链接'))
    expect((await verifyRuntimeIntegrityAsync(linked.toolchainDir)).errors).toContainEqual(expect.stringContaining('路径包含符号链接'))
  })
  it('清单不可读或没有核心入口时给出明确诊断', () => {
    const { toolchainDir } = createBundledRuntime('a'.repeat(64))
    writeFileSync(join(toolchainDir, 'runtime.json'), '{')
    expect(verifyRuntimeCore(toolchainDir).errors[0]).toContain('清单不可用')
    const { toolchainDir: empty } = createBundledRuntime('a'.repeat(64), dir => {
      const manifest = JSON.parse(readFileSync(join(dir, 'runtime.json'), 'utf8')) as { files: Record<string, unknown> }
      manifest.files = { 'constraints.txt': { sha256: 'a'.repeat(64), bytes: 1 } }
      writeFileSync(join(dir, 'runtime.json'), JSON.stringify(manifest))
    })
    expect(verifyRuntimeCore(empty).errors).toContain('随包工具链清单没有 Node/Python/Bash 核心入口')
  })
})

describe('RuntimeToolchainManager (bundled-only)', () => {
  it('后台完整性校验使用真实异步I/O，目录扫描期间事件循环仍能处理普通回调', async () => {
    const { toolchainDir } = createBundledRuntime()
    const manifestFile = join(toolchainDir, 'runtime.json')
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { files: Record<string, { bytes: number; sha256: string }> }
    const body = Buffer.from('real-payload'), sha256 = createHash('sha256').update(body).digest('hex')
    // 多个真实目录使扫描跨越 I/O 回合，不用固定毫秒或 mock 完成顺序证明响应性。
    for (let i = 0; i < 128; i++) {
      const name = `packages/entry-${i}/index.txt`
      mkdirSync(join(toolchainDir, 'packages', `entry-${i}`), { recursive: true })
      writeFileSync(join(toolchainDir, name), body)
      manifest.files[name] = { bytes: body.length, sha256 }
    }
    writeFileSync(manifestFile, JSON.stringify(manifest))
    integrityIo.observe = true
    integrityIo.syncReads = integrityIo.syncStats = integrityIo.parentChecks = integrityIo.contentReads = 0
    let scanningPulse = false
    const checked = verifyRuntimeIntegrityAsync(toolchainDir)
    const pulse = async (): Promise<void> => {
      while (integrityIo.parentChecks === 0) await new Promise<void>(resolve => setImmediate(resolve))
      // 已开始核对真实父目录时，内容读取必须尚未开始；回调不是在扫描全部结束后补跑。
      scanningPulse = integrityIo.contentReads === 0
    }
    const [result] = await Promise.all([checked, pulse()])
    expect(result.ok).toBe(true)
    expect(scanningPulse).toBe(true)
    expect(integrityIo.parentChecks).toBeGreaterThan(128)
    expect(integrityIo.syncReads).toBe(0)
    expect(integrityIo.syncStats).toBe(0)
  })
  it('异步流式完整性与同步结果一致，同长篡改也拒绝', async () => {
    const { toolchainDir } = createBundledRuntime()
    expect((await verifyRuntimeIntegrityAsync(toolchainDir)).ok).toBe(true)
    writeFileSync(join(toolchainDir, 'constraints.txt'), 'pypdf==7.2.1\n')
    const result = await verifyRuntimeIntegrityAsync(toolchainDir)
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('随包文件校验失败：constraints.txt')
  })
  it('平台/架构不冒用其他产品目标，macOS没有随包工具链时保持系统兜底', () => {
    expect(currentToolchainTarget('win32', 'x64')).toBe('win-x64')
    expect(currentToolchainTarget('win32', 'arm64')).toBe('win-arm64')
    expect(currentToolchainTarget('linux', 'arm64')).toBe('linux-arm64')
    expect(currentToolchainTarget('darwin', 'x64')).toBe('darwin-x64')
    expect(currentToolchainTarget('darwin', 'arm64')).toBe('darwin-arm64')
    const { storageRoot, runtimeDir } = createBundledRuntime()
    const foreign = join(runtimeDir, 'toolchain', 'linux-x64')
    mkdirSync(foreign, { recursive: true })
    writeFileSync(join(foreign, 'runtime.json'), JSON.stringify({ version: 2, target: 'linux-x64', lockId: 'c'.repeat(64), nodeVersion: '22.23.5', nodePackages: {}, pythonPackages: {}, files: {} }))
    const native = process
    vi.stubGlobal('process', new Proxy(native, { get: (target, field): unknown => field === 'platform' ? 'darwin' : field === 'arch' ? 'x64' : Reflect.get(target, field, target) }))
    expect(new RuntimeToolchainManager(storageRoot, runtimeDir).activeRoot).toBeUndefined()
  })
  it('定位随包工具链并通过完整性校验', () => {
    const { storageRoot, runtimeDir, toolchainDir } = createBundledRuntime('a'.repeat(64))
    const manager = new RuntimeToolchainManager(storageRoot, runtimeDir)
    expect(manager.activeRoot).toBe(toolchainDir)
    expect(manager.activeLockId).toBe('a'.repeat(64))
    expect(manager.diagnostic).toBeUndefined()
    expect(verifyRuntimeIntegrity(toolchainDir).ok).toBe(true)
  })

  it('校验发现文件篡改或缺失时明确报错', () => {
    const { toolchainDir } = createBundledRuntime('a'.repeat(64), dir => {
      writeFileSync(join(dir, 'constraints.txt'), 'tampered')
    })
    const result = verifyRuntimeIntegrity(toolchainDir)
    expect(result.ok).toBe(false)
    expect(result.errors.some(err => err.includes('constraints.txt'))).toBe(true)
  })

  it('同步校验也拒绝非核心文件被目录/软链替换', () => {
    const { toolchainDir } = createBundledRuntime('a'.repeat(64), dir => {
      rmSync(join(dir, 'constraints.txt')); mkdirSync(join(dir, 'constraints.txt'))
    })
    expect(verifyRuntimeIntegrity(toolchainDir).errors).toContainEqual(expect.stringContaining('不是常规文件'))
  })
  it('pruneInactive 保留当前 lockId 的 overlay，回收旧 lockId overlay 与历史 toolchains 缓存', () => {
    const activeLock = 'a'.repeat(64)
    const oldLock = 'b'.repeat(64)
    const { storageRoot, runtimeDir } = createBundledRuntime(activeLock)
    const activeOverlay = join(storageRoot, 'runtime-overlay', activeLock)
    const oldOverlay = join(storageRoot, 'runtime-overlay', oldLock)
    const oldLockFile = join(storageRoot, 'runtime-overlay', `${oldLock}.lock`)
    const legacyDir = join(storageRoot, 'toolchains', currentToolchainTarget(), oldLock)
    mkdirSync(activeOverlay, { recursive: true })
    mkdirSync(oldOverlay, { recursive: true })
    writeFileSync(oldLockFile, '')
    mkdirSync(legacyDir, { recursive: true })

    const manager = new RuntimeToolchainManager(storageRoot, runtimeDir)
    manager.pruneInactive()

    expect(existsSync(activeOverlay)).toBe(true)
    expect(existsSync(oldOverlay)).toBe(false)
    expect(existsSync(oldLockFile)).toBe(false)
    expect(existsSync(join(storageRoot, 'toolchains'))).toBe(false)
  })

  it('损坏清单记录诊断而不抛错阻塞启动', () => {
    const { storageRoot, runtimeDir } = createBundledRuntime('a'.repeat(64), dir => {
      writeFileSync(join(dir, 'runtime.json'), '{broken-json')
    })
    const manager = new RuntimeToolchainManager(storageRoot, runtimeDir)
    expect(manager.activeRoot).toBeUndefined()
    expect(typeof manager.diagnostic).toBe('string')
    expect(() => manager.pruneInactive()).not.toThrow()
  })

  it.each(['未提供运行时', '缺少清单', '清单损坏'] as const)('%s时保留全部 overlay、锁文件与旧工具链', (condition) => {
    const lockId = 'b'.repeat(64)
    const { storageRoot, runtimeDir, toolchainDir } = createBundledRuntime()
    const overlay = join(storageRoot, 'runtime-overlay', lockId)
    const lockFile = join(storageRoot, 'runtime-overlay', `${lockId}.lock`)
    const legacy = join(storageRoot, 'toolchains', 'user-installed')
    mkdirSync(overlay, { recursive: true })
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(overlay, 'user-package.py'), 'user overlay')
    writeFileSync(lockFile, 'locked')
    writeFileSync(join(legacy, 'user-tool'), 'legacy tool')
    if (condition === '缺少清单') rmSync(join(toolchainDir, 'runtime.json'))
    if (condition === '清单损坏') writeFileSync(join(toolchainDir, 'runtime.json'), '{broken-json')

    const manager = new RuntimeToolchainManager(storageRoot, condition === '未提供运行时' ? null : runtimeDir)
    expect(manager.activeLockId).toBeUndefined()
    manager.pruneInactive()

    expect(readFileSync(join(overlay, 'user-package.py'), 'utf8')).toBe('user overlay')
    expect(readFileSync(lockFile, 'utf8')).toBe('locked')
    expect(readFileSync(join(legacy, 'user-tool'), 'utf8')).toBe('legacy tool')
  })

  it.each(['EBUSY', 'EPERM'])('回收单项遇到 %s 时保留失败项、继续其他清理并记录诊断', (code) => {
    const activeLock = 'a'.repeat(64)
    const oldLock = 'b'.repeat(64)
    const { storageRoot, runtimeDir } = createBundledRuntime(activeLock)
    const overlayRoot = join(storageRoot, 'runtime-overlay')
    const active = join(overlayRoot, activeLock)
    const blocked = join(overlayRoot, oldLock)
    const blockedLock = join(overlayRoot, `${oldLock}.lock`)
    const removable = join(overlayRoot, 'c'.repeat(64))
    const legacy = join(storageRoot, 'toolchains')
    for (const path of [active, blocked, removable, legacy]) mkdirSync(path, { recursive: true })
    writeFileSync(blockedLock, 'locked')
    for (const path of [blocked, blockedLock, legacy]) removalFailures.set(path, code)
    const diagnostic = vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    const manager = new RuntimeToolchainManager(storageRoot, runtimeDir)
    expect(() => manager.pruneInactive()).not.toThrow()

    expect(existsSync(active)).toBe(true)
    expect(existsSync(blocked)).toBe(true)
    expect(readFileSync(blockedLock, 'utf8')).toBe('locked')
    expect(existsSync(removable)).toBe(false)
    expect(existsSync(legacy)).toBe(true)
    for (const path of [blocked, blockedLock, legacy]) {
      expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(path))
    }
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(code))
  })
})
