#!/usr/bin/env node
/** G5：只编译插件及服务 renderer；不启动第二个 Electron，不覆盖运行中版本。 */
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { cp, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MainConfigFactory, PreloadConfigFactory, RendererConfigFactory, resolveConfig } from 'electron-vite'
import { build as viteBuild, createServer } from 'vite'
import { pluginManifest, writeJsonAtomic } from './artifact.mjs'
import { preparePluginRenderer } from './renderer-warmup.mjs'

const root = resolve(fileURLToPath(import.meta.url), '../../..')
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('Usage: node scripts/plugin/dev.mjs [--output <isolated-directory>] [--grant <declared-capability,...>] [--once]')
  process.exit(0)
}
const outputIndex = args.indexOf('--output')
const output = resolve(outputIndex < 0 ? join(root, 'out-plugin-dev') : args[outputIndex + 1])
const sessionNonce = randomBytes(16).toString('hex')
const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
const grantIndex = args.indexOf('--grant')
if (grantIndex >= 0 && (!args[grantIndex + 1] || args[grantIndex + 1].startsWith('--'))) throw new Error('--grant requires a comma-separated list of declared capabilities')
const approvedCapabilities = grantIndex < 0 ? [] : args[grantIndex + 1].split(',').map(value => value.trim())
const developmentManifest = pluginManifest(version, target)
const declaredCapabilities = new Set([...developmentManifest.requires, ...developmentManifest.optional])
if (new Set(approvedCapabilities).size !== approvedCapabilities.length || approvedCapabilities.some(value => !declaredCapabilities.has(value))) throw new Error('--grant may only include unique capabilities already declared by the plugin manifest')
process.env.COGENT_PLUGIN_BUILD = '1'
process.env.COGENT_PLUGIN_OUTPUT = join(output, 'compile')
const inline = { configFile: join(root, 'electron.vite.config.ts'), mode: 'development' }
const resolved = await resolveConfig(inline, 'build')
const configs = resolved.config
if (!configs?.main || !configs.preload || !configs.renderer) throw new Error('插件编译配置不完整')
const rendererConfig = await new RendererConfigFactory(configs.renderer, inline, { root }).build(true)
rendererConfig.plugins = [...(rendererConfig.plugins || []), {
  name: 'im3-development-identity',
  configureServer(server) {
    server.middlewares.use('/__im3_plugin_identity', (_request, response) => {
      response.setHeader('Content-Type', 'application/json')
      response.setHeader('Cache-Control', 'no-store')
      response.end(JSON.stringify({ id: 'cogent', sessionNonce }))
    })
  }
}]
rendererConfig.configFile = false
rendererConfig.cacheDir = join(output, '.vite-cache')
rendererConfig.server = { ...rendererConfig.server, host: '127.0.0.1', port: 0, strictPort: true }
const server = await createServer(rendererConfig)
await server.listen()
const address = server.httpServer.address()
if (!address || typeof address === 'string') throw new Error('Vite 未提供本机端口')
const rendererUrl = `http://127.0.0.1:${address.port}/`
await mkdir(output, { recursive: true })
const { open, rm } = await import('node:fs/promises')
const lockFile = join(output, 'development.lock')
try {
  const previous = JSON.parse(await readFile(lockFile, 'utf8'))
  try { process.kill(previous.pid, 0); throw new Error('This plugin output is already owned by a running development server') }
  catch (error) { if (error.code !== 'ESRCH') throw error }
  await rm(lockFile)
} catch (error) { if (error.code !== 'ENOENT') { await server.close(); throw error } }
const lock = await open(lockFile, 'wx')
await lock.writeFile(JSON.stringify({ pid: process.pid, sessionNonce }))
// Retain old build evidence, but never advertise its descriptor as this new session's ready source.
await writeJsonAtomic(join(output, 'status.json'), { sessionNonce, ready: false, changeAction: 'preparing', publishedAt: new Date().toISOString() })
let generation = Date.now()
let stopping = false
let rebuilding = false
let dirty = false
let previousLayers = {}
let timer
let previousMainGraph
let publishedLayers = {}
const publishedChanges = []
let rendererPrepared = false
async function mainGraph(mainRoot) {
  const visited = new Set()
  const files = {}
  async function visit(relativeFile) {
    if (visited.has(relativeFile)) return
    visited.add(relativeFile)
    const bytes = await readFile(join(mainRoot, relativeFile))
    files[relativeFile] = createHash('sha256').update(bytes).digest('hex')
    const source = bytes.toString('utf8')
    const pattern = /(?:from\s*|import\s*\(|import\s*)["'](\.\.?\/[^"']+\.js)["']/g
    for (const match of source.matchAll(pattern)) {
      const dependency = resolve(mainRoot, relativeFile, '..', match[1])
      const inside = relative(mainRoot, dependency)
      if (!inside.startsWith('..')) await visit(inside)
    }
  }
  await visit('plugin-entry.js')
  return JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))))
}
async function fingerprints() {
  async function layer(directories) {
    const hash = createHash('sha256')
    async function visit(dir) {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const file = join(dir, item.name)
        if (item.isDirectory()) await visit(file)
        else { const details = await stat(file); hash.update(`${relative(root, file)}:${details.size}:${details.mtimeMs}\n`) }
      }
    }
    for (const directory of directories) await visit(join(root, directory))
    return hash.digest('hex')
  }
  const config = createHash('sha256')
  for (const file of ['electron.vite.config.ts', 'package.json', 'package-lock.json']) config.update(await readFile(join(root, file)))
  return { main: await layer(['src/electron/main']), preload: await layer(['src/electron/preload']), host: await layer(['src/host']),
    shared: await layer(['src/node', 'src/protocol', 'src/shared']), config: config.digest('hex') }
}
async function compile(changedLayers = ['main', 'preload', 'host', 'shared', 'config']) {
  if (stopping) return
  if (rebuilding) { dirty = true; return }
  rebuilding = true
  try {
    const { existsSync } = await import('node:fs')
    const hadPreviousLink = existsSync(join(output, 'link.json'))
    const sourceLayers = await fingerprints()
    changedLayers = [...new Set([...changedLayers, ...Object.keys(sourceLayers).filter(layer => sourceLayers[layer] !== publishedLayers[layer])])]
    const current = ++generation
    const artifactRoot = join(output, 'builds', String(current), 'cogent')
    await mkdir(join(artifactRoot, 'out'), { recursive: true })
    const main = await new MainConfigFactory(configs.main, inline, { root, outDir: join(artifactRoot, 'out') }).build(true)
    const preload = await new PreloadConfigFactory(configs.preload, inline, { root, outDir: join(artifactRoot, 'out') }).build(true)
    main.build.outDir = join(artifactRoot, 'out/main')
    preload.build.outDir = join(artifactRoot, 'out/preload')
    main.configFile = false; preload.configFile = false
    await viteBuild(main)
    await viteBuild(preload)
    const graph = await mainGraph(join(artifactRoot, 'out/main'))
    if (previousMainGraph && graph !== previousMainGraph && !changedLayers.includes('main')) changedLayers = [...changedLayers, 'main']
    // Static entry checks still use the same manifest parser; runtime renderer
    // maps to the precise loopback document in this descriptor only.
    await mkdir(join(artifactRoot, 'out/renderer'), { recursive: true })
    await writeFile(join(artifactRoot, 'out/renderer/index.html'), '<!doctype html><title>Development document served by explicit rendererUrl</title>')
    await writeFile(join(artifactRoot, 'package.json'), JSON.stringify({ name: 'cogent-im3-plugin-development', type: 'module', version }))
    await writeFile(join(artifactRoot, 'manifest.json'), JSON.stringify(pluginManifest(version, target), null, 2))
    // Menus resolve from the immutable artifact, including in development.
    // Publish the same brand asset before making this generation discoverable.
    await mkdir(join(artifactRoot, 'resources/icons'), { recursive: true })
    await cp(join(root, 'packaging/icons/cogent/icon.png'), join(artifactRoot, 'resources/icons/icon.png'))
    // External modules resolve within this immutable build; a link to the source
    // node_modules is never written to the descriptor or a release artifact.
    const { scanMainExternalImports, collectRuntimeClosure } = await import('../../packaging/lib/runtime-closure.mjs')
    const externalRoots = scanMainExternalImports(join(artifactRoot, 'out/main'))
    const closureKey = createHash('sha256').update(await readFile(join(root, 'package-lock.json'))).update(JSON.stringify(externalRoots)).digest('hex')
    const cache = join(output, 'dependencies', closureKey)
    if (!existsSync(join(cache, '.complete'))) {
      const closure = collectRuntimeClosure({ rootPackages: externalRoots, projectRoot: root })
      for (const item of closure) await cp(item.sourceDir, join(cache, item.relativeDir), { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE })
      await writeFile(join(cache, '.complete'), closureKey)
    }
    // Build code is immutable; dependencies are keyed by the complete lock and
    // import roots. A local junction avoids recopying 361 packages per edit.
    // This dev-only link is never accepted by the release artifact validator.
    const { symlink } = await import('node:fs/promises')
    await symlink(join(cache, 'node_modules'), join(artifactRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    if (stopping) throw new Error('Development build canceled during shutdown')
    const preloadRoot = join(output, 'preloads', sessionNonce)
    await mkdir(preloadRoot, { recursive: true })
    const preloadHashes = {}
    for (const [key, entry] of Object.entries(pluginManifest(version, target).native.preloads)) {
      const bytes = await readFile(join(artifactRoot, entry))
      preloadHashes[key] = createHash('sha256').update(bytes).digest('hex')
      const file = join(preloadRoot, `${key}.cjs`), temporary = file + `.${process.pid}.tmp`
      await writeFile(temporary, bytes); await rename(temporary, file)
    }
    const descriptor = { formatVersion: 1, id: 'cogent', version, generation: current, sessionNonce, artifactRoot: relative(output, artifactRoot).split('\\').join('/'),
      manifest: relative(output, join(artifactRoot, 'manifest.json')).split('\\').join('/'), rendererUrl, resourceRoot: relative(output, join(root, 'resources')).split('\\').join('/'),
      preloadRoot: relative(output, preloadRoot).split('\\').join('/'), preloadHashes, approvedCapabilities }
    if (!rendererPrepared) {
      const prepared = await preparePluginRenderer(server, { onProgress: stage => console.log(`[Cogent plugin] Renderer preparing: ${stage}`) })
      if (stopping) throw new Error('Development renderer preparation canceled during shutdown')
      rendererPrepared = true
      console.log(`[Cogent plugin] Renderer prepared ${prepared.modules} modules in ${prepared.elapsedMs}ms; no workspace or Host started`)
    }
    await writeJsonAtomic(join(output, 'link.json'), descriptor)
    const changeAction = !hadPreviousLink ? 'initial' : changedLayers.some(layer => ['main', 'shared', 'config'].includes(layer)) ? 'restart-im3' : changedLayers.includes('host') ? 'restart-engine' : 'reload-plugin-documents'
    const change = { generation: current, previousGeneration: publishedChanges.at(-1)?.generation ?? null, changedLayers }
    const history = [...publishedChanges, change].slice(-256)
    const status = { generation: current, sessionNonce, ready: true, changedLayers, changeAction, history, renderer: 'vite-hmr', publishedAt: new Date().toISOString() }
    await writeJsonAtomic(join(output, 'status.json'), status)
    // Compare subsequent edits with the last fully published generation. A
    // failed dependency/preload publication must not advance this baseline.
    previousMainGraph = graph
    publishedLayers = sourceLayers
    publishedChanges.splice(0, publishedChanges.length, ...history)
    server.ws.send({ type: 'custom', event: 'im3-plugin:build', data: status })
    console.log(`[Cogent plugin] READY generation=${current} link=${join(output, 'link.json')} renderer=${rendererUrl}`)
    if (changeAction === 'restart-im3') console.log('[Cogent plugin] Main / shared chunks changed. Restart IM3 after normal task drain; current immutable build stays intact.')
    else if (changeAction !== 'initial') console.log(`[Cogent plugin] Pending ${changeAction}; apply explicitly after saving drafts and waiting for active work.`)
  } catch (error) {
    console.error('[Cogent plugin] compile failed; previous link retained:', error)
    await writeJsonAtomic(join(output, 'status.json'), { generation, sessionNonce, ready: false, error: String(error.message), changeAction: 'fix-and-rebuild' })
    if (args.includes('--once')) process.exitCode = 1
  } finally {
    rebuilding = false
    if (dirty && !stopping) { dirty = false; void compile() }
  }
}
previousLayers = await fingerprints()
await compile()
if (args.includes('--once')) { await server.close(); await lock.close(); await rm(lockFile, { force: true }); process.exit(process.exitCode || 0) }
timer = setInterval(async () => {
  try { const next = await fingerprints(); const changed = Object.keys(next).filter(layer => next[layer] !== previousLayers[layer]); if (changed.length) { previousLayers = next; await compile(changed) } }
  catch (error) { console.error('[Cogent plugin] source watch:', error.message) }
}, 1000)
async function close() { if (stopping) return; stopping = true; clearInterval(timer); await server.close(); await lock.close(); await rm(lockFile, { force: true }) }
process.once('SIGINT', () => { void close() }); process.once('SIGTERM', () => { void close() })
