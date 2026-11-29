/** 归档是外部输入：校验集合、哈希、平台与原子提交失败；升级不删除当前 Host 版本。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { RuntimeToolchainManager, currentToolchainTarget } from '../../src/node/runtime-toolchain'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cogent-toolchain-')); roots.push(root)
  return { root, manager: new RuntimeToolchainManager(root, null) }
}
function archive(lockId = 'a'.repeat(64), modify?: (entries: Record<string, Uint8Array>) => void): Uint8Array {
  const bin = process.platform === 'win32' ? '.exe' : ''
  const names = [`bin/cogent-node${bin}`, `bin/cogent-python${bin}`, 'constraints.txt', 'lock-id', 'node-tools/esm-register.mjs']
  const entries: Record<string, Uint8Array> = Object.fromEntries(names.map(name => [name, Buffer.from(name)]))
  const files = Object.fromEntries(Object.entries(entries).map(([name, bytes]) => [name, { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }]))
  entries['runtime.json'] = Buffer.from(JSON.stringify({ version: 1, target: currentToolchainTarget(), lockId, nodeVersion: '22.23.5', pythonVersion: '3.12.14', nodePackages: { docx: '9.5.1' }, pythonPackages: { pypdf: '6.21.4' }, files }))
  modify?.(entries)
  return zipSync(entries)
}
describe('RuntimeToolchainManager', () => {
  it('首次安装需重启；当前 Host 仍使用原版本，重新启动后读取新指针', async () => {
    const { root, manager } = fixture()
    expect((await manager.installArchive(archive())).pendingRestart).toBe(true)
    expect(manager.activeRoot).toBeUndefined()
    const restarted = new RuntimeToolchainManager(root, null)
    expect(restarted.status()).toMatchObject({ source: 'managed', pendingRestart: false, lockId: 'a'.repeat(64) })
    const active = restarted.activeRoot!
    expect((await restarted.installArchive(archive('b'.repeat(64)))).pendingRestart).toBe(true)
    restarted.pruneInactive()
    expect(existsSync(active)).toBe(true)
  })
  it('逐文件哈希、文件集合、遍历路径及下载 SHA 不符均拒绝发布', async () => {
    const { root, manager } = fixture()
    await expect(manager.installArchive(archive(undefined, entries => { entries['constraints.txt'] = Buffer.from('tampered') }))).rejects.toThrow('校验')
    await expect(manager.installArchive(archive(undefined, entries => { entries['extra.py'] = Buffer.from('unlisted') }))).rejects.toThrow('集合')
    await expect(manager.installArchive(archive(undefined, entries => { entries['../escape'] = Buffer.from('bad') }))).rejects.toThrow('路径')
    for (const path of ['node-tools/NUL.txt', 'python/aux', 'bin/a\u0000b', 'bin/file?']) {
      await expect(manager.installArchive(archive(undefined, entries => { entries[path] = Buffer.from('bad') }))).rejects.toThrow('路径')
    }
    await expect(manager.installArchive(archive(), '0'.repeat(64))).rejects.toThrow('SHA-256')
    expect(existsSync(join(root, 'toolchains/current.json'))).toBe(false)
  })
  it('指针提交失败保留旧指针；已发布版本可以幂等重试并导出', async () => {
    const { root, manager } = fixture()
    await manager.installArchive(archive())
    const pointer = join(root, 'toolchains/current.json')
    const before = readFileSync(pointer, 'utf8')
    mkdirSync(join(root, 'toolchains/current.json.tmp'))
    await expect(manager.installArchive(archive('c'.repeat(64)))).rejects.toThrow()
    expect(readFileSync(pointer, 'utf8')).toBe(before)
    rmSync(join(root, 'toolchains/current.json.tmp'), { recursive: true })
    expect((await manager.installArchive(archive())).lockId).toBe('a'.repeat(64))
    expect(manager.exportArchive().byteLength).toBeGreaterThan(0)
  })
  it('旧 Host 活着时保留其 overlay，下一次启动后才回收旧附加区', async () => {
    const { root, manager } = fixture()
    await manager.installArchive(archive())
    const active = new RuntimeToolchainManager(root, null)
    const oldOverlay = join(root, 'runtime-overlay', 'a'.repeat(64))
    mkdirSync(oldOverlay, { recursive: true })
    await active.installArchive(archive('b'.repeat(64)))
    active.pruneInactive(); expect(existsSync(oldOverlay)).toBe(true)
    new RuntimeToolchainManager(root, null).pruneInactive()
    expect(existsSync(oldOverlay)).toBe(false)
  })
  it('损坏指针只报告诊断且不阻塞启动清理；有效指针下回收崩溃遗留 staging', async () => {
    const { root, manager } = fixture()
    await manager.installArchive(archive())
    const stage = join(root, 'toolchains', '.staging-00000000-0000-0000-0000-000000000000')
    mkdirSync(stage)
    manager.pruneInactive(); expect(existsSync(stage)).toBe(false)
    const active = join(root, 'toolchains', currentToolchainTarget(), 'a'.repeat(64))
    writeFileSync(join(root, 'toolchains/current.json'), '{broken')
    const damaged = new RuntimeToolchainManager(root, null)
    expect(() => damaged.pruneInactive()).not.toThrow()
    expect(damaged.status().source).toBe('unavailable')
    expect(typeof damaged.status().diagnostic).toBe('string')
    expect(existsSync(active)).toBe(true)
  })
})
