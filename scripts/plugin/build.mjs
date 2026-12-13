#!/usr/bin/env node
/** G4/G7：复用正式编译、运行闭包与办公审计，生成自包含 IM3 插件候选包。 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectRuntimeClosure, scanMainExternalImports, stagePackagedAppDir, verifyUnpackedBundle } from '../../packaging/lib/runtime-closure.mjs'
import { ensureOfficeNativeClosure } from '../../packaging/lib/office-native.mjs'
import { stageToolchainForPack } from '../../packaging/lib/release-staging.mjs'
import { auditOfficeBundle } from '../../packaging/lib/office-audit.mjs'
import { toolchainIdentity } from '../toolchain/identity.mjs'
import { hashFile, pluginManifest, writeArtifactIndex, writeJsonAtomic } from './artifact.mjs'

const root = resolve(fileURLToPath(import.meta.url), '../../..')
const args = process.argv.slice(2)
const value = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const target = value('--target', process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`)
if (!['win-x64', 'linux-x64', 'linux-arm64'].includes(target)) throw new Error(`不支持插件目标：${target}`)
const output = resolve(value('--output', join(root, 'dist/plugins')))
const built = resolve(value('--build-output', join(root, 'out-plugin')))
const version = value('--version', JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version)
const sdkVersion = JSON.parse(readFileSync(join(root, 'node_modules/@im3/plugin-sdk/package.json'), 'utf8')).version
pluginManifest(version, target)
const finalDirectory = join(output, `cogent-${version}-${target}`)
if (existsSync(finalDirectory)) throw new Error(`候选目录已存在，指定新 --output 或 --version：${finalDirectory}`)
const stage = join(output, '.staging', `${target}-${Date.now()}`)
const artifact = join(stage, 'cogent')
const runtime = join(root, 'resources/runtime', target)
const toolchain = join(root, 'resources/runtime/toolchain', target)
for (const file of [join(runtime, 'runtime.json'), join(runtime, 'bin', target.startsWith('win') ? 'node.exe' : 'node'), join(toolchain, 'runtime.json')]) {
  if (!existsSync(file)) throw new Error(`目标运行时未准备：${file}。先执行该目标 fetch:runtime / prepare:toolchain；不借宿主 PATH。`)
}
async function command(file, parameters, options = {}) {
  await new Promise((yes, no) => {
    const child = spawn(file, parameters, { cwd: root, stdio: 'inherit', windowsHide: true, ...options })
    child.once('error', no); child.once('exit', code => code === 0 ? yes() : no(new Error(`${file} 退出 ${code}`)))
  })
}
async function gitHead(cwd) {
  const { execFile } = await import('node:child_process')
  return await new Promise((yes, no) => execFile('git', ['rev-parse', 'HEAD'], { cwd, windowsHide: true }, (error, stdout) => error ? no(error) : yes(stdout.trim())))
}
if (!args.includes('--skip-build')) {
  await command(process.execPath, [join(root, 'scripts/build/build-office-plugins.mjs')])
  await command(process.execPath, [join(root, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'], { env: { ...process.env, COGENT_PLUGIN_BUILD: '1', COGENT_PLUGIN_OUTPUT: built } })
}
const packConfig = JSON.parse(readFileSync(join(root, 'packaging/pack.config.json'), 'utf8'))
const project = { ...packConfig.projects.cogent, version }
const nativeTarget = target.startsWith('win-') ? target.replace('win-', 'win32-') : target
const externalRoots = [...new Set([...scanMainExternalImports(join(built, 'main')), 'pdfjs-dist', '@napi-rs/canvas'])].sort()
let closure = collectRuntimeClosure({ rootPackages: externalRoots, projectRoot: root, excludeOptional: packConfig.packaging.excludeOptionalDeps })
closure = ensureOfficeNativeClosure({ projectRoot: root, closure, targetPlatformKey: nativeTarget, cacheRoot: join(output, '.native-cache') })
stagePackagedAppDir({ projectRoot: root, stagingAppDir: artifact, rootPackageJson: { type: 'module', main: 'out/main/plugin-entry.js', license: 'MIT' }, projectConfig: project, closure, targetPlatformKey: nativeTarget, buildOutputRoot: built })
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
const identity = await toolchainIdentity(root)
const staged = stageToolchainForPack({ repo: root, projectConfig: project, targetPlatformKey: nativeTarget, runtimeDirKey: target, stagingRoot: stage, lockId: identity })
if (staged.overlayDir) cpSync(staged.overlayDir, join(artifact, 'resources/runtime/toolchain', target), { recursive: true })
// Same runtime/office audits as the standalone product, with plugin root passed explicitly.
verifyUnpackedBundle({ resourcesDir: join(artifact, 'resources'), pluginRoot: artifact, requiredExternalPackages: externalRoots, targetPlatformKey: nativeTarget, runtimePlatformDir: target })
auditOfficeBundle(join(artifact, 'resources'), nativeTarget, { pluginRoot: artifact })
const index = await writeArtifactIndex(artifact, { id: 'cogent', version, target, sdkVersion, electronVersion: '40.9.3', toolchainLockId: identity, externalRoots,
  source: { cogentCommit: await gitHead(root), packageLockSha256: await hashFile(join(root, 'package-lock.json')), referenceLockSha256: await hashFile(join(root, 'reference.lock.json')) } })
mkdirSync(finalDirectory, { recursive: true })
const { renameSync } = await import('node:fs')
renameSync(artifact, join(finalDirectory, 'cogent'))
const candidate = join(finalDirectory, 'cogent')
const indexSha256 = await hashFile(join(candidate, 'artifact-index.json'))
let archive = null
if (!args.includes('--directory-only')) {
  const require = createRequire(import.meta.url)
  const archiver = require('archiver')
  archive = join(output, `cogent-${version}-${target}.zip`)
  if (existsSync(archive)) throw new Error(`候选 ZIP 已存在：${archive}`)
  await new Promise((yes, no) => {
    const destination = createWriteStream(archive, { flags: 'wx' })
    const zip = archiver('zip', { zlib: { level: 3 } })
    destination.once('close', yes); destination.once('error', no); zip.once('error', no)
    zip.pipe(destination); zip.directory(candidate, 'cogent'); void zip.finalize()
  })
}
const receipt = { formatVersion: 1, id: index.id, version, target, root: candidate, indexSha256, archive, archiveSha256: archive ? await hashFile(archive) : null,
  files: Object.keys(index.files).length, expandedBytes: Object.values(index.files).reduce((sum, item) => sum + item.bytes, 0), archiveBytes: archive ? statSync(archive).size : null,
  nativeExecutionVerified: false, hostMatchesTarget: process.platform === (target.startsWith('win') ? 'win32' : 'linux') && process.arch === target.split('-')[1], publication: 'candidate-only' }
await writeJsonAtomic(join(finalDirectory, 'receipt.json'), receipt)
console.log(JSON.stringify(receipt, null, 2))
