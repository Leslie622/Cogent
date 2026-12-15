/** 真实 Host：核心入口坏才拒启；非核心同长篡改在后台核验后只降级办公工具链，普通会话继续。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { currentToolchainTarget } from '../../src/node/runtime-toolchain'
import { initEngine, makeTempDir, removeDir, startEngine } from './_support/harness'

const digest = (bytes: string): string => createHash('sha256').update(bytes).digest('hex')
async function waitForLine(engine: ReturnType<typeof startEngine>, text: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (engine.stderrLines.join('\n').includes(text)) return
    await new Promise(done => setTimeout(done, 50))
  }
  throw new Error(`等待 stderr 超时：${text}\n${engine.stderrLines.slice(-10).join('\n')}`)
}

it('核心入口篡改拒启；非核心同长篡改启动后后台降级办公，恢复后全量通过并回收旧overlay', async () => {
  const base = makeTempDir('cogent-integrity-'), runtime = join(base, 'resources')
  const toolchain = join(runtime, 'toolchain', currentToolchainTarget()), home = join(base, 'home')
  const ext = process.platform === 'win32' ? '.exe' : ''
  const core = Object.fromEntries(['cogent-node', 'cogent-python', 'cogent-office'].map(name => [`bin/${name}${ext}`, `${name}-shim`]))
  mkdirSync(join(toolchain, 'bin'), { recursive: true }); mkdirSync(home, { recursive: true })
  for (const [name, body] of Object.entries(core)) writeFileSync(join(toolchain, name), body)
  const file = join(toolchain, 'constraints.txt')
  const contents = 'trusted!'
  writeFileSync(file, contents)
  const files = Object.fromEntries([...Object.entries(core), ['constraints.txt', contents]].map(([name, body]) => [name, { sha256: digest(body), bytes: body.length }]))
  writeFileSync(join(toolchain, 'runtime.json'), JSON.stringify({ version: 2, target: currentToolchainTarget(), lockId: 'a'.repeat(64), nodeVersion: '22.23.5', nodePackages: {}, pythonPackages: {}, files }))
  // 旧身份的用户附加区：核心校验通过且身份已知时回收。
  const old = join(home, 'runtime-overlay', 'b'.repeat(64), 'user-package.py')
  mkdirSync(join(old, '..'), { recursive: true }); writeFileSync(old, 'valuable user overlay')
  let engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtime })
  try {
    writeFileSync(join(toolchain, `bin/cogent-node${ext}`), 'evil-node!')
    await expect(initEngine(engine, { client: 'integrity-bad', providers: [] })).rejects.toThrow('核心入口')
    expect(existsSync(old)).toBe(true)
    await engine.stop()

    writeFileSync(join(toolchain, `bin/cogent-node${ext}`), core[`bin/cogent-node${ext}`])
    writeFileSync(file, 'changed!')
    // 默认极速模式：非核心文件跳过后台全量哈希，不触发办公降级且立即回收旧区。
    engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtime })
    await initEngine(engine, { client: 'integrity-fast', providers: [] })
    await new Promise(done => setTimeout(done, 100))
    expect((await engine.send('session.list')).error).toBeUndefined()
    expect(engine.stderrLines.join('\n')).not.toContain('托管办公工具链已降级')
    expect(existsSync(old)).toBe(false)
    await engine.stop()

    // 显式开启 COGENT_STRICT_TOOLCHAIN_VERIFY=1：非核心同长篡改在后台降级办公工具链，恢复后全量通过并回收旧区。
    mkdirSync(join(old, '..'), { recursive: true }); writeFileSync(old, 'valuable user overlay')
    engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtime, COGENT_STRICT_TOOLCHAIN_VERIFY: '1' })
    await initEngine(engine, { client: 'integrity-degraded', providers: [] })
    await waitForLine(engine, '托管办公工具链已降级')
    expect((await engine.send('session.list')).error).toBeUndefined()
    await engine.stop()

    writeFileSync(file, contents)
    rmSync(join(home, 'runtime-overlay', 'b'.repeat(64)), { recursive: true, force: true })
    mkdirSync(join(old, '..'), { recursive: true }); writeFileSync(old, 'valuable user overlay')
    engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtime, COGENT_STRICT_TOOLCHAIN_VERIFY: '1' })
    await initEngine(engine, { client: 'integrity-good', providers: [] })
    await waitForLine(engine, '全量完整性校验通过')
    expect(existsSync(old)).toBe(false)
  } finally { await engine.stop(); removeDir(base) }
}, 60_000)
