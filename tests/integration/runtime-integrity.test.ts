/** 真实Host入口必须在装配/清理用户附加区之前拒绝同长篡改。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { currentToolchainTarget } from '../../src/node/runtime-toolchain'
import { initEngine, makeTempDir, removeDir, startEngine } from './_support/harness'

it('随包内容篡改拒启且保留旧overlay，正常摘要核验通过后才回收', async () => {
  const base = makeTempDir('cogent-integrity-'), runtime = join(base, 'resources')
  const toolchain = join(runtime, 'toolchain', currentToolchainTarget()), home = join(base, 'home')
  const old = join(home, 'runtime-overlay', 'b'.repeat(64), 'user-package.py')
  mkdirSync(toolchain, { recursive: true }); mkdirSync(join(old, '..'), { recursive: true })
  writeFileSync(old, 'valuable user overlay')
  const contents = 'trusted!', file = join(toolchain, 'constraints.txt')
  writeFileSync(file, 'changed!')
  writeFileSync(join(toolchain, 'runtime.json'), JSON.stringify({ version: 2, target: currentToolchainTarget(), lockId: 'a'.repeat(64), nodeVersion: '22.23.5', nodePackages: {}, pythonPackages: {}, files: { 'constraints.txt': { bytes: 8, sha256: createHash('sha256').update(contents).digest('hex') } } }))
  let engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtime })
  try {
    await expect(initEngine(engine, { client: 'integrity-bad', providers: [] })).rejects.toThrow('随包工具链校验失败')
    expect(existsSync(old)).toBe(true)
    await engine.stop()
    writeFileSync(file, contents)
    engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtime })
    await initEngine(engine, { client: 'integrity-good', providers: [] })
    expect(engine.stderrLines.join('\n')).toContain('随包工具链完整性通过')
    expect(existsSync(old)).toBe(false)
    expect((await engine.send('session.list')).error).toBeUndefined()
  } finally { await engine.stop(); removeDir(base) }
})
