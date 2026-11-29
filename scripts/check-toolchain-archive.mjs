/** M0：实际离线归档经过产品 Manager 安装，再从托管版本执行三壳/解析/pip 探针。 */
import { build } from 'esbuild'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
const root = resolve('tmp/toolchain archive 中文 smoke')
await mkdir(root, { recursive: true })
const module = join(root, 'manager.mjs')
await build({ entryPoints: ['src/node/runtime-toolchain.ts'], outfile: module, bundle: true, platform: 'node', format: 'esm' })
const { RuntimeToolchainManager } = await import(pathToFileURL(module).href)
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const archivePath = resolve(process.argv[2] ?? `resources/runtime/archives/cogent-toolchain-${target}.zip`)
const bytes = await readFile(archivePath), sha256 = createHash('sha256').update(bytes).digest('hex')
const storage = join(root, `install-${Date.now()}`)
try {
  const manager = new RuntimeToolchainManager(storage, null)
  const installed = await manager.installArchive(bytes, sha256)
  if (!installed.pendingRestart || manager.activeRoot !== undefined) throw new Error('安装改变了活动 Host 的版本')
  const restarted = new RuntimeToolchainManager(storage, null)
  const smoke = spawnSync(process.execPath, ['scripts/check-toolchain.mjs'], { env: { ...process.env, COGENT_TEST_TOOLCHAIN: restarted.activeRoot }, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  if (smoke.status !== 0) throw new Error(`${smoke.error ?? smoke.stderr}\n${smoke.stdout}`)
  const exported = restarted.exportArchive()
  const replay = new RuntimeToolchainManager(join(storage, 'replay'), null)
  if ((await replay.installArchive(exported)).lockId !== installed.lockId) throw new Error('导出重导入改变了版本')
  const report = { archivePath, sha256, archiveBytes: bytes.length, exportedBytes: exported.length, lockId: installed.lockId, passed: true }
  await writeFile('tmp/toolchain-smoke/archive-report.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
} finally {
  const checked = resolve(storage)
  if (!checked.startsWith(root + sep)) throw new Error('归档探针清理越界')
  await rm(checked, { recursive: true, force: true })
}
