#!/usr/bin/env node
/** G4/G7：复用正式编译、运行闭包与办公审计，生成自包含 IM3 插件候选包（支持单目标与多目标 Docker 构建）。 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectRuntimeClosure, scanMainExternalImports, stagePackagedAppDir, verifyUnpackedBundle } from '../../packaging/lib/runtime-closure.mjs'
import { ensureOfficeNativeClosure } from '../../packaging/lib/office-native.mjs'
import { stageToolchainForPack } from '../../packaging/lib/release-staging.mjs'
import { auditOfficeBundle } from '../../packaging/lib/office-audit.mjs'
import { seedMutableRawPackages } from '../../packaging/lib/toolchain-cache.mjs'
import { toolchainIdentity } from '../toolchain/identity.mjs'
import { hashFile, pluginManifest, writeArtifactIndex, writeJsonAtomic } from './artifact.mjs'
import { buildArtifactsFragment, parseTargetList, planTargetBuilds, runDockerPluginBuilds } from './docker-build.mjs'

const root = resolve(fileURLToPath(import.meta.url), '../../..')
const args = process.argv.slice(2)
const value = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }

const targets = parseTargetList(value('--target', undefined))
const output = resolve(value('--output', join(root, 'dist/plugins')))
const built = resolve(value('--build-output', join(root, 'out-plugin')))
const version = value('--version', JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version)
const directoryOnly = args.includes('--directory-only')
const skipBuild = args.includes('--skip-build')
const autoRuntime = args.includes('--auto-runtime')
const forceDocker = args.includes('--docker')

const packConfig = JSON.parse(readFileSync(join(root, 'packaging/pack.config.json'), 'utf8'))
const nodeDistMirror = value('--mirror', process.env.NODE_DIST_MIRROR || packConfig.mirrors?.nodeDist || '')

for (const target of targets) {
  pluginManifest(version, target)
  const finalDirectory = join(output, `cogent-${version}-${target}`)
  if (existsSync(finalDirectory)) throw new Error(`候选目录已存在，指定新 --output 或 --version：${finalDirectory}`)
  if (!directoryOnly) {
    const archive = join(output, `cogent-${version}-${target}.zip`)
    if (existsSync(archive)) throw new Error(`候选 ZIP 已存在：${archive}`)
  }
}

async function command(file, parameters, options = {}) {
  await new Promise((yes, no) => {
    const child = spawn(file, parameters, { cwd: root, stdio: 'inherit', windowsHide: true, ...options })
    child.once('error', no); child.once('exit', code => code === 0 ? yes() : no(new Error(`${file} 退出 ${code}`)))
  })
}

async function gitHead(cwd) {
  if (process.env.COGENT_GIT_COMMIT?.trim()) return process.env.COGENT_GIT_COMMIT.trim()
  const { execFile } = await import('node:child_process')
  return await new Promise((yes, no) => execFile('git', ['rev-parse', 'HEAD'], { cwd, windowsHide: true }, (error, stdout) => error ? no(error) : yes(stdout.trim())))
}

async function ensureTargetRuntime(target, lockId) {
  const runtime = join(root, 'resources/runtime', target)
  const toolchain = join(root, 'resources/runtime/toolchain', target)
  const nodeBin = join(runtime, 'bin', target.startsWith('win') ? 'node.exe' : 'node')
  const runtimeJson = join(runtime, 'runtime.json')
  const toolchainJson = join(toolchain, 'runtime.json')

  const runtimeReady = existsSync(runtimeJson) && existsSync(nodeBin)
  const toolchainReady = existsSync(toolchainJson) && JSON.parse(readFileSync(toolchainJson, 'utf8')).lockId === lockId
  if (runtimeReady && toolchainReady) return { runtime, toolchain }

  if (!autoRuntime) {
    const missing = !existsSync(runtimeJson) ? runtimeJson : !existsSync(nodeBin) ? nodeBin : toolchainJson
    throw new Error(`目标运行时未准备或 lockId 过期：${missing}。先执行该目标 fetch:runtime / prepare:toolchain，或传 --auto-runtime。`)
  }

  const [osPart, archPart] = target.split('-')
  const osName = osPart === 'win' ? 'win32' : osPart
  const env = { ...process.env }
  if (nodeDistMirror) env.NODE_DIST_MIRROR = nodeDistMirror

  if (!runtimeReady) {
    console.log(`[plugin] 自动准备 Node 运行时: ${target}`)
    await command(process.execPath, [join(root, 'scripts/maint/fetch-runtime.mjs'), '--platform', osName, '--arch', archPart], { env })
  }
  if (!toolchainReady) {
    if (osName === 'win32') {
      const seeded = await seedMutableRawPackages(root)
      if (seeded > 0) console.log(`[plugin] 工具链下载缓存回填 ${seeded} 个 MSYS2 包`)
    }
    console.log(`[plugin] 自动准备工具链: ${target}`)
    await command(process.execPath, [join(root, 'scripts/prepare-toolchain.mjs'), '--target', target, '--replace'], { env })
  }
  return { runtime, toolchain }
}

async function buildLocalTarget({ target, sdkVersion, lockId, rootPkgCommit }) {
  const { runtime, toolchain } = await ensureTargetRuntime(target, lockId)
  const finalDirectory = join(output, `cogent-${version}-${target}`)
  const stage = join(output, '.staging', `${target}-${Date.now()}`)
  const artifact = join(stage, 'cogent')
  const project = { ...packConfig.projects.cogent, version }
  const nativeTarget = target.startsWith('win-') ? target.replace('win-', 'win32-') : target
  const externalRoots = [...new Set([...scanMainExternalImports(join(built, 'main')), 'pdfjs-dist', '@napi-rs/canvas'])].sort()
  let closure = collectRuntimeClosure({ rootPackages: externalRoots, projectRoot: root, excludeOptional: packConfig.packaging.excludeOptionalDeps })
  closure = ensureOfficeNativeClosure({ projectRoot: root, closure, targetPlatformKey: nativeTarget, cacheRoot: join(output, '.native-cache') })

  stagePackagedAppDir({
    projectRoot: root,
    stagingAppDir: artifact,
    rootPackageJson: { type: 'module', main: 'out/main/plugin-entry.js', license: 'MIT' },
    projectConfig: project,
    closure,
    targetPlatformKey: nativeTarget,
    buildOutputRoot: built
  })
  writeFileSync(join(artifact, 'manifest.json'), JSON.stringify(pluginManifest(version, target), null, 2) + '\n')
  writeFileSync(join(artifact, 'package.json'), JSON.stringify({ name: 'cogent-im3-plugin', version, type: 'module', main: 'out/main/plugin-entry.js', license: 'MIT' }, null, 2) + '\n')
  rmSync(join(artifact, 'package-lock.json'), { force: true })
  for (const item of ['plugins', 'skills']) {
    const source = join(root, 'resources', item)
    if (existsSync(source)) cpSync(source, join(artifact, 'resources', item), { recursive: true, dereference: true })
  }
  cpSync(runtime, join(artifact, 'resources/runtime', target), { recursive: true, dereference: true })
  cpSync(toolchain, join(artifact, 'resources/runtime/toolchain', target), { recursive: true, dereference: true })
  cpSync(join(root, 'licenses'), join(artifact, 'licenses'), { recursive: true, dereference: true })
  cpSync(join(root, 'packaging/icons/cogent'), join(artifact, 'resources/icons'), { recursive: true })
  const staged = stageToolchainForPack({ repo: root, projectConfig: project, targetPlatformKey: nativeTarget, runtimeDirKey: target, stagingRoot: stage, lockId })
  if (staged.overlayDir) cpSync(staged.overlayDir, join(artifact, 'resources/runtime/toolchain', target), { recursive: true })

  verifyUnpackedBundle({ resourcesDir: join(artifact, 'resources'), pluginRoot: artifact, requiredExternalPackages: externalRoots, targetPlatformKey: nativeTarget, runtimePlatformDir: target })
  auditOfficeBundle(join(artifact, 'resources'), nativeTarget, { pluginRoot: artifact })

  const index = await writeArtifactIndex(artifact, {
    id: 'cogent',
    version,
    target,
    sdkVersion,
    electronVersion: '40.9.3',
    toolchainLockId: lockId,
    externalRoots,
    source: {
      cogentCommit: rootPkgCommit,
      packageLockSha256: await hashFile(join(root, 'package-lock.json')),
      referenceLockSha256: await hashFile(join(root, 'reference.lock.json'))
    }
  })

  mkdirSync(finalDirectory, { recursive: true })
  renameSync(artifact, join(finalDirectory, 'cogent'))
  const candidate = join(finalDirectory, 'cogent')
  const indexSha256 = await hashFile(join(candidate, 'artifact-index.json'))
  let archive = null
  if (!directoryOnly) {
    const require = createRequire(import.meta.url)
    const archiver = require('archiver')
    archive = join(output, `cogent-${version}-${target}.zip`)
    await new Promise((yes, no) => {
      const destination = createWriteStream(archive, { flags: 'wx' })
      const zip = archiver('zip', { zlib: { level: 3 } })
      destination.once('close', yes); destination.once('error', no); zip.once('error', no)
      zip.pipe(destination); zip.directory(candidate, 'cogent'); void zip.finalize()
    })
  }
  const receipt = {
    formatVersion: 1,
    id: index.id,
    version,
    target,
    root: candidate,
    indexSha256,
    archive,
    archiveSha256: archive ? await hashFile(archive) : null,
    files: Object.keys(index.files).length,
    expandedBytes: Object.values(index.files).reduce((sum, item) => sum + item.bytes, 0),
    archiveBytes: archive ? statSync(archive).size : null,
    nativeExecutionVerified: false,
    hostMatchesTarget: process.platform === (target.startsWith('win') ? 'win32' : 'linux') && process.arch === target.split('-')[1],
    publication: 'candidate-only'
  }
  await writeJsonAtomic(join(finalDirectory, 'receipt.json'), receipt)
  return receipt
}

const { localTargets, dockerTargets } = planTargetBuilds(targets, { forceDocker })
const lockId = await toolchainIdentity(root)
const sdkVersion = JSON.parse(readFileSync(join(root, 'node_modules/@im3/plugin-sdk/package.json'), 'utf8')).version
const commit = await gitHead(root)

const receiptByTarget = new Map()
if (localTargets.length > 0) {
  if (!skipBuild) {
    await command(process.execPath, [join(root, 'scripts/build/build-office-plugins.mjs')])
    await command(process.execPath, [join(root, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'], {
      env: { ...process.env, COGENT_PLUGIN_BUILD: '1', COGENT_PLUGIN_OUTPUT: built }
    })
  }
  for (const target of localTargets) {
    const receipt = await buildLocalTarget({ target, sdkVersion, lockId, rootPkgCommit: commit })
    receiptByTarget.set(target, receipt)
  }
}

if (dockerTargets.length > 0) {
  const dockerReceipts = await runDockerPluginBuilds({
    root,
    targets: dockerTargets,
    version,
    output,
    directoryOnly,
    nodeDistMirror
  })
  for (const receipt of dockerReceipts) {
    receiptByTarget.set(receipt.target, receipt)
  }
}

const orderedReceipts = targets.map(target => receiptByTarget.get(target))
const fragment = buildArtifactsFragment(version, orderedReceipts)
await writeJsonAtomic(join(output, 'plugin-artifacts-fragment.json'), fragment)

if (orderedReceipts.length === 1) {
  console.log(JSON.stringify(orderedReceipts[0], null, 2))
} else {
  console.log(JSON.stringify({ version, output, targets: orderedReceipts, fragment }, null, 2))
}
