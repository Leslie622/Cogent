/** 固定哈希装配 Node 工具箱 + python-build-standalone；运行时不依赖 reference/。 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, readFile, writeFile, rename, rm, readdir, chmod, realpath, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, resolve, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync, zipSync } from 'fflate'
import { collectRuntimeClosure } from '../packaging/runtime-closure.mjs'
import { toolchainIdentity } from './toolchain/identity.mjs'

const repo = resolve(fileURLToPath(import.meta.url), '../..')
const flag = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] }
const target = flag('--target') ?? (process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`)
const lockBytes = await readFile(join(repo, 'scripts/toolchain.lock.json'))
const lock = JSON.parse(lockBytes)
const spec = lock.targets[target]
if (!spec) throw new Error(`未支持平台 ${target}`)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const lockId = await toolchainIdentity(repo)
const allowedRoot = process.argv.includes('--isolated') ? join(repo, 'tmp/toolchain-builds') : join(repo, 'resources/runtime/toolchain')
const destination = resolve(join(allowedRoot, target))
const staging = `${destination}.staging-${process.pid}`
const cache = join(repo, 'tmp/toolchain-downloads')
// 删除仅限已解析并核验过的构建目录；绝不把用户路径送入递归清理。
async function removeBuildDirectory(directory) {
  const checked = resolve(directory)
  if (!checked.startsWith(allowedRoot + sep)) throw new Error(`构建清理越界：${checked}`)
  await rm(checked, { recursive: true, force: true })
}
await mkdir(cache, { recursive: true }); await mkdir(staging, { recursive: true })

async function download(url, sha256, fileName) {
  const file = join(cache, fileName)
  if (existsSync(file) && digest(await readFile(file)) === sha256) return file
  if (process.argv.includes('--offline')) throw new Error(`离线缓存缺少 ${fileName}`)
  const mirror = process.env.COGENT_RUNTIME_MIRROR
  const response = await fetch(mirror ? `${mirror.replace(/\/$/, '')}/${fileName}` : url, { signal: AbortSignal.timeout(300_000) })
  if (!response.ok) throw new Error(`下载 ${fileName}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (digest(bytes) !== sha256) throw new Error(`SHA-256 不符：${fileName}`)
  await writeFile(`${file}.tmp`, bytes); await rename(`${file}.tmp`, file); return file
}
async function walk(dir, fn) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      const resolved = await realpath(full)
      if (!resolved.startsWith(resolve(dir === staging ? staging : destination) + sep) && !resolved.startsWith(resolve(staging) + sep)) throw new Error(`运行时链接越界 ${full}`)
      const bytes = await readFile(resolved)
      await unlink(full); await writeFile(full, bytes); await chmod(full, 0o755)
      await fn(full); continue
    }
    if (entry.isDirectory()) await walk(full, fn); else await fn(full)
  }
}

try {
  const packages = ['docx', 'pptxgenjs', 'exceljs', 'pdf-lib']
  const tools = join(staging, 'node-tools'); await mkdir(tools, { recursive: true })
  const versions = {}
  for (const item of collectRuntimeClosure({ rootPackages: packages, projectRoot: repo })) {
    await cp(item.sourceDir, join(tools, item.relativeDir), { recursive: true, dereference: true })
    if (packages.includes(item.name)) versions[item.name] = item.version
  }
  await writeFile(join(tools, 'package.json'), JSON.stringify({ private: true, dependencies: versions }, null, 2))
  for (const name of ['esm-loader.mjs', 'esm-register.mjs']) await cp(join(repo, 'scripts/toolchain', name), join(tools, name))
  const name = `cpython-${lock.pythonVersion}+${lock.pythonRelease}-${spec.pythonTarget}-install_only_stripped.tar.gz`
  const archive = await download(`https://github.com/astral-sh/python-build-standalone/releases/download/${lock.pythonRelease}/${encodeURIComponent(name)}`, spec.pythonSha256, name)
  const unpack = spawnSync('tar', ['-xzf', archive, '-C', staging], { windowsHide: true, encoding: 'utf8' })
  if (unpack.status !== 0) throw new Error(unpack.stderr || 'Python 解包失败')
  const python = join(staging, 'python')
  const site = target.startsWith('win') ? join(python, 'Lib/site-packages') : join(python, 'lib/python3.12/site-packages')
  await mkdir(site, { recursive: true })
  for (const wheel of [...lock.wheels, ...spec.wheels]) {
    const wheelName = decodeURIComponent(new URL(wheel.url).pathname.split('/').at(-1))
    const entries = unzipSync(await readFile(await download(wheel.url, wheel.sha256, wheelName)))
    for (const [name, bytes] of Object.entries(entries)) {
      if (name.startsWith('/') || name.split('/').some(part => part === '..') || name.includes('\\')) throw new Error('wheel 路径非法')
      if (name.endsWith('/') || name.split('/')[0].endsWith('.data')) continue
      const file = join(site, name); await mkdir(dirname(file), { recursive: true }); await writeFile(file, bytes)
    }
  }
  await writeFile(join(staging, 'constraints.txt'), Object.entries(lock.pythonPackages).map(([name, version]) => `${name}==${version}`).join('\n') + '\n')
  await writeFile(join(staging, 'lock-id'), lockId)
  await cp(join(repo, 'scripts/toolchain/python-entry.py'), join(staging, 'python-entry.py'))
  await writeFile(join(python, target.startsWith('win') ? 'Lib/EXTERNALLY-MANAGED' : 'lib/python3.12/EXTERNALLY-MANAGED'), '[externally-managed]\nError=Use cogent-python; additional packages belong in the private overlay.\n')
  const bin = join(staging, 'bin'); await mkdir(bin, { recursive: true })
  if (target === 'win-x64') {
    const csc = process.env.COGENT_CSC ?? 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    const shim = join(bin, 'cogent-node.exe')
    const result = spawnSync(csc, ['/nologo', '/target:exe', '/platform:x64', `/out:${shim}`, join(repo, 'scripts/toolchain/entry.cs')], { windowsHide: true, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`Windows .exe 入口构建失败：${result.stdout} ${result.stderr}`)
    await cp(shim, join(bin, 'cogent-python.exe'))
  } else {
    await writeFile(join(bin, 'cogent-node'), '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexport NODE_PATH="$base/node-tools/node_modules"\nexec "${COGENT_NODE:-$base/../../' + target + '/bin/node}" --import "$base/node-tools/esm-register.mjs" "$@"\n')
    await writeFile(join(bin, 'cogent-python'), '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nunset PYTHONHOME\nexport PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1\nexec "$base/python/bin/python3" "$base/python-entry.py" "$@"\n')
    await chmod(join(bin, 'cogent-node'), 0o755); await chmod(join(bin, 'cogent-python'), 0o755)
  }
  const files = {}
  await walk(staging, async file => { const bytes = await readFile(file); files[relative(staging, file).replaceAll('\\', '/')] = { sha256: digest(bytes), bytes: bytes.length } })
  const manifest = { version: 1, target, lockId, pythonVersion: lock.pythonVersion, nodeVersion: '22.23.5', nodePackages: versions, pythonPackages: lock.pythonPackages, files }
  await writeFile(join(staging, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  if (existsSync(destination)) {
    const old = JSON.parse(await readFile(join(destination, 'runtime.json')))
    if (old.lockId !== lockId && !process.argv.includes('--replace')) throw new Error('已有其他版本；构建时用 --replace，运行中的切换由 Main 排空后完成')
    await removeBuildDirectory(destination)
  }
  await mkdir(dirname(destination), { recursive: true }); await rename(staging, destination)
  // M0 全量压缩实测 >150 MiB：安装包只放 Node 轻底座，完整 Python 单独分发。
  const bootstrapRoot = join(repo, 'resources/runtime/bootstrap')
  const bootstrap = resolve(join(bootstrapRoot, target))
  if (!bootstrap.startsWith(resolve(bootstrapRoot) + sep)) throw new Error('轻底座目标越界')
  await rm(bootstrap, { recursive: true, force: true })
  await mkdir(join(bootstrap, 'bin'), { recursive: true })
  await cp(join(destination, 'node-tools'), join(bootstrap, 'node-tools'), { recursive: true })
  const nodeEntry = target.startsWith('win') ? 'bin/cogent-node.exe' : 'bin/cogent-node'
  for (const name of [nodeEntry, 'constraints.txt', 'lock-id']) await cp(join(destination, name), join(bootstrap, name))
  const bootstrapFiles = {}
  await walk(bootstrap, async file => { const bytes = await readFile(file); bootstrapFiles[relative(bootstrap, file).replaceAll('\\', '/')] = { sha256: digest(bytes), bytes: bytes.length } })
  await writeFile(join(bootstrap, 'runtime.json'), JSON.stringify({ version: 1, target, lockId, nodeVersion: '22.23.5', nodePackages: versions, pythonPackages: {}, files: bootstrapFiles }, null, 2) + '\n')
  const exportFile = flag('--export')
  if (exportFile) {
    // 运行探针可能同时 import Python；归档仅收清单资产，不收入迟到的运行缓存。
    const entries = { 'runtime.json': new Uint8Array(await readFile(join(destination, 'runtime.json'))) }
    for (const [name, expected] of Object.entries(files)) {
      const bytes = await readFile(join(destination, name))
      if (bytes.length !== expected.bytes || digest(bytes) !== expected.sha256) throw new Error(`归档前资产已变化：${name}`)
      entries[name] = new Uint8Array(bytes)
    }
    await writeFile(resolve(exportFile), zipSync(entries, { level: 6 }))
  }
  console.log(JSON.stringify({ destination, target, lockId, files: Object.keys(files).length }))
} catch (error) { await removeBuildDirectory(staging); throw error }
