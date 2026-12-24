/** 独立版正式EXE/ASAR冒烟；Inspector仅作隔离启动和真实页面驱动，不替换产品入口。 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const packaged = process.argv[2] ? resolve(process.argv[2]) : null
if (!packaged) throw new Error('Usage: node scripts/probes/electron/check-im3-standalone-electron.mjs <win-unpacked>')
const executable = readdirSync(packaged).find(name => name.endsWith('.exe') && !name.startsWith('Uninstall'))
if (!executable) throw new Error('Standalone executable missing')
const folder = mkdtempSync(join(project, 'tmp/r1r7-standalone-'))
const result = { folder, packaged, executable: join(packaged, executable), cases: [], hostPids: [], stages: [] }
const report = () => writeFileSync(join(folder, 'result.json'), JSON.stringify(result, null, 2))
const stage = name => { result.stages.push({ name, at: Date.now() }); console.log('[standalone probe]', name); report() }
const env = { ...process.env, COGENT_HOME: join(folder, 'home'), PYTHONDONTWRITEBYTECODE: '1' }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(result.executable, ['--inspect-brk=127.0.0.1:0'], { cwd: packaged, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = '', stdout = '', endpoint, connected = false
child.stdout.on('data', bytes => { stdout += bytes.toString(); process.stdout.write(bytes) })
child.stderr.on('data', bytes => { stderr += bytes.toString(); process.stderr.write(bytes); endpoint ||= /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(stderr)?.[1] })
const exited = new Promise((resolveExit, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolveExit({ code, signal })) })
let socket, nextId = 0
const pending = new Map()
const events = new Map()
function send(method, params = {}) {
  const id = ++nextId
  return new Promise((yes, no) => {
    const timer = setTimeout(() => { pending.delete(id); no(new Error(`Inspector timeout: ${method}`)) }, 30000)
    pending.set(id, { yes: value => { clearTimeout(timer); yes(value) }, no: error => { clearTimeout(timer); no(error) } })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
function event(method) { return new Promise(yes => { events.set(method, yes) }) }
async function evaluate(expression, awaitPromise = true) {
  const response = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails))
  return response.result?.value
}
async function until(test, label, ms = 60000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`Standalone exited while waiting: ${label}`)
    try { if (await test()) return } catch (error) { last = error }
    await new Promise(yes => setTimeout(yes, 50))
  }
  throw new Error(`${label} timeout: ${last?.message || 'not ready'}`)
}
try {
  stage('spawn actual packaged executable, paused before product entry')
  await until(() => endpoint, 'Inspector endpoint', 15000)
  socket = new WebSocket(endpoint)
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data))
    const waiter = pending.get(message.id)
    if (waiter) { pending.delete(message.id); message.error ? waiter.no(new Error(JSON.stringify(message.error))) : waiter.yes(message.result) }
    const observer = events.get(message.method)
    if (observer) { events.delete(message.method); observer(message.params) }
  })
  await new Promise((yes, no) => { socket.addEventListener('open', yes, { once: true }); socket.addEventListener('error', no, { once: true }) })
  connected = true
  await send('Runtime.enable'); await send('Debugger.enable')
  const paused = event('Debugger.paused')
  await send('Runtime.runIfWaitingForDebugger')
  await paused
  stage('Inspector paused at real packaged entry')
  await evaluate(`globalThis.__standaloneProbeElectron = process.getBuiltinModule('node:module').createRequire(process.execPath)('electron'); __standaloneProbeElectron.app.setPath('userData', ${JSON.stringify(join(folder, 'profile'))}); __standaloneProbeElectron.app.setPath('sessionData', ${JSON.stringify(join(folder, 'profile'))}); true`, false)
  await evaluate(`globalThis.__standaloneProbeHostPids = []; var cp = process.getBuiltinModule('node:child_process'); var originalSpawn = cp.spawn; cp.spawn = function(...args) { var child = originalSpawn(...args); if (args[1]?.[0]?.endsWith('host.js')) __standaloneProbeHostPids.push(child.pid); return child }; process.getBuiltinModule('node:module').syncBuiltinESMExports(); true`, false)
  await send('Debugger.resume')
  stage('original ASAR main resumed')
  await until(() => evaluate('!!__standaloneProbeElectron.app.isReady() && __standaloneProbeElectron.BrowserWindow.getAllWindows().length > 0'), 'real main window')
  const js = source => evaluate(`__standaloneProbeElectron.BrowserWindow.getAllWindows().find(w=>!w.isDestroyed()).webContents.executeJavaScript(${JSON.stringify(source)})`)
  await until(() => js("!!document.querySelector('header.app-header')&&!document.querySelector('#startup-shell')"), 'renderer mounted')
  stage('packaged renderer mounted')
  if (await js('cogent.host.getPresentation().mode') !== 'standalone') throw new Error('wrong standalone presentation')
  if (await js('typeof native') !== 'undefined') throw new Error('IM native leaked')
  await until(() => js("cogent.getStatus().then(s=>s.state==='running')"), 'real Host ready')
  stage('real Host ready')
  const session = await js("cogent.engineRequest('session.create',{title:'isolated standalone',permissionMode:'ask'})")
  await js('cogent.restartHost()')
  const sessions = await js("cogent.engineRequest('session.list',{})")
  if (!sessions.some(item => item.id === session.id)) throw new Error('standalone history lost')
  result.cases.push('actual standalone EXE/ASAR/renderer/private preload start independently', 'real Host restart restores its own data')
  result.hostPids = await evaluate('[...new Set(__standaloneProbeHostPids)]')
  if (result.hostPids.length !== 2) throw new Error(`Expected original and restarted Host PIDs, got ${JSON.stringify(result.hostPids)}`)
  result.runtime = await evaluate('({versions:process.versions,appPath:__standaloneProbeElectron.app.getAppPath(),userData:__standaloneProbeElectron.app.getPath("userData"),resourcesPath:process.resourcesPath})')
  stage('request normal product app.quit')
  await evaluate('setTimeout(()=>__standaloneProbeElectron.app.quit(),10); true', false)
  socket.close()
  let exitTimer
  let exit
  try { exit = await Promise.race([exited, new Promise((_, no) => { exitTimer = setTimeout(() => no(new Error('Standalone normal shutdown timeout')), 30000) })]) }
  finally { clearTimeout(exitTimer) }
  result.exitCode = exit.code; result.completed = exit.code === 0
  if (!result.completed) throw new Error(`Standalone exited ${JSON.stringify(exit)}`)
} catch (error) {
  result.failure = error.stack
  if (connected && child.exitCode === null) {
    try { await evaluate('setTimeout(()=>__standaloneProbeElectron.app.quit(),10); true', false) } catch {}
  }
  socket?.close()
  if (child.exitCode === null) child.kill()
  await exited.catch(() => {})
  process.exitCode = 1
} finally {
  writeFileSync(join(folder, 'stdout.log'), stdout); writeFileSync(join(folder, 'stderr.log'), stderr)
  result.remainingHostPids = result.hostPids.filter(pid => { try { process.kill(pid, 0); return true } catch { return false } })
  if (result.remainingHostPids.length) { result.failure = `Host processes remain: ${result.remainingHostPids.join(',')}`; result.completed = false; process.exitCode = 1 }
  report()
  console.log(JSON.stringify({ file: join(folder, 'result.json'), result }, null, 2))
}
