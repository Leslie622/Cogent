/** 随包托管工具链校验与旧 overlay 回收测试。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RuntimeToolchainManager, currentToolchainTarget, verifyRuntimeIntegrity } from '../../src/node/runtime-toolchain'

const roots: string[] = []
afterEach(() => {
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

describe('RuntimeToolchainManager (bundled-only)', () => {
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
})
