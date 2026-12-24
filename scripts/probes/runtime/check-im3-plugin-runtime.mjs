#!/usr/bin/env node
/** 最终插件的独立 Node/Python 和四办公 MCP 冒烟：先验外部索引摘要，隔离 PATH，执行后再验只读制品。 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { verifyArtifactIndex } from '../../plugin/artifact.mjs'

const [directory, expectedHash, report] = process.argv.slice(2)
assert(directory && /^[a-f0-9]{64}$/.test(expectedHash || '') && report, 'Usage: node scripts/probes/runtime/check-im3-plugin-runtime.mjs <plugin-root> <index-sha256> <report-json>')
const root = resolve(directory)
console.log('Verifying pinned artifact:', root)
const index = await verifyArtifactIndex(root, expectedHash)
assert.equal(index.target, 'win-x64', 'This probe currently verifies Windows x64 binaries; Linux requires its target desktop')
assert.equal(process.platform, 'win32', 'Windows x64 runtime smoke must execute on Windows')
const cwd = await mkdtemp(join(tmpdir(), 'cogent-g7-runtime-'))
const runtimeRoot = join(root, 'resources/runtime')
const toolchainRoot = join(runtimeRoot, 'toolchain/win-x64')
const node = join(runtimeRoot, 'win-x64/bin/node.exe')
const nodeEntry = join(toolchainRoot, 'bin/cogent-node.exe')
const python = join(toolchainRoot, 'python/python.exe')
const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (/^(PATH|NODE_PATH|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|PYTHON.*|COGENT_.*|BASH_ENV|ENV)$/i.test(key)) delete env[key]
}
env.PATH = join(process.env.SystemRoot || 'C:/Windows', 'System32')
env.PYTHONNOUSERSITE = '1'
env.PYTHONDONTWRITEBYTECODE = '1'
env.HOME = cwd
env.USERPROFILE = cwd
env.APPDATA = cwd
env.LOCALAPPDATA = cwd
env.COGENT_NODE = node
env.COGENT_WORKSPACE_ROOT = cwd
env.COGENT_OFFICE_WORKER = join(root, 'out/main/office-worker.js')
env.COGENT_OFFICE_FONTS_DIR = join(toolchainRoot, 'fonts')

function execute(file, args) {
  console.log('Executing:', file)
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 1024 * 1024 })
  assert.equal(result.status, 0, `${file}: ${result.error || result.stderr}`)
  return { file, exitCode: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

async function handshake(name) {
  console.log('MCP handshake:', name)
  const pluginRoot = join(root, 'resources/plugins', name)
  const config = JSON.parse(await readFile(join(pluginRoot, 'mcp.json'), 'utf8')).mcpServers.office
  assert.equal(config.type, 'stdio')
  assert.equal(config.command, 'cogent-node')
  const args = config.args.map(value => value.replaceAll('${PLUGIN_ROOT}', pluginRoot))
  const child = spawn(nodeEntry, args, { cwd, env: { ...env, ...config.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = '', id = 0
  let terminal = false
  const pending = new Map()
  const exited = new Promise((yes, no) => { child.once('error', error => { terminal = true; no(error) }); child.once('exit', (code, signal) => { terminal = true; yes({ code, signal }) }) })
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-16384) })
  child.stdin.on('error', error => { for (const waiter of pending.values()) waiter.reject(error); pending.clear() })
  child.stdout.on('data', bytes => {
    stdout += bytes.toString()
    if (Buffer.byteLength(stdout) > 1024 * 1024) {
      for (const waiter of pending.values()) waiter.reject(new Error('MCP stdout exceeded 1MiB'))
      pending.clear(); child.kill(); return
    }
    let newline
    while ((newline = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, newline); stdout = stdout.slice(newline + 1)
      if (!line.trim()) continue
      let message
      try { message = JSON.parse(line) } catch (error) {
        for (const waiter of pending.values()) waiter.reject(error)
        pending.clear(); continue
      }
      const waiter = pending.get(message.id)
      if (waiter) { pending.delete(message.id); message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result) }
    }
  })
  function request(method, params) {
    assert(!terminal, `MCP ${name} already exited`)
    const nextId = ++id
    return new Promise((yes, no) => {
      const timer = setTimeout(() => { pending.delete(nextId); no(new Error(`MCP ${name}/${method} timeout: ${stderr}`)) }, 30_000)
      const settle = callback => value => { clearTimeout(timer); callback(value) }
      pending.set(nextId, { resolve: settle(yes), reject: settle(no) })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }) + '\n')
    })
  }
  exited.then(status => {
    for (const waiter of pending.values()) waiter.reject(new Error(`MCP exited ${JSON.stringify(status)}: ${stderr}`))
    pending.clear()
  }, error => { for (const waiter of pending.values()) waiter.reject(error); pending.clear() })
  try {
    const initialized = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'im3-g7-release-probe', version: '1.0.0' } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const listing = await request('tools/list', {})
    assert(Array.isArray(listing.tools) && listing.tools.length > 0)
    child.stdin.end()
    let timer
    const status = await Promise.race([exited, new Promise(yes => { timer = setTimeout(() => { child.kill(); yes(null) }, 5000) })])
    clearTimeout(timer)
    const final = status || await exited
    assert.equal(final.code, 0, `MCP ${name} did not exit cleanly: ${JSON.stringify(final)} ${stderr}`)
    return { name, command: nodeEntry, args, server: initialized.serverInfo, protocolVersion: initialized.protocolVersion, tools: listing.tools.map(tool => tool.name), exitCode: final.code, stderr }
  } finally {
    child.stdin.end()
    if (!terminal) {
      child.kill()
      let timer
      try { await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP ${name} process exit was not confirmed`)), 5000) })]) }
      finally { clearTimeout(timer) }
    }
  }
}

const results = {
  root, indexSha256: expectedHash, target: index.target, cwd, path: env.PATH,
  bundledNode: execute(node, ['-e', 'console.log(JSON.stringify({execPath:process.execPath,node:process.version,cwd:process.cwd(),PATH:process.env.PATH}))']),
  toolchainNode: execute(nodeEntry, ['-e', 'const mods=["docx","exceljs","pptxgenjs","pdf-lib"];for(const mod of mods)require(mod);console.log(JSON.stringify({execPath:process.execPath,node:process.version,imports:mods}))']),
  bundledPython: execute(python, ['-I', '-B', '-c', 'import sys,json,docx,pptx,openpyxl,pypdf,lxml,reportlab;print(json.dumps({"executable":sys.executable,"version":sys.version,"imports":["docx","pptx","openpyxl","pypdf","lxml","reportlab"]}))']),
  mcp: []
}
for (const name of ['documents', 'spreadsheets', 'presentations', 'pdf']) results.mcp.push(await handshake(name))
console.log('Rechecking immutable artifact after runtime smoke')
await verifyArtifactIndex(root, expectedHash)
results.artifactUnchanged = true
await mkdir(dirname(resolve(report)), { recursive: true })
await writeFile(resolve(report), JSON.stringify(results, null, 2) + '\n')
console.log(JSON.stringify(results, null, 2))
