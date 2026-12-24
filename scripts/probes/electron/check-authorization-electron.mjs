/** 隔离的真实产品边界回归：可信窗口正常工作，外来导航、同名 demo、iframe 均不借权。 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createServer as createViteServer } from 'vite'
import electron from 'electron'

const root = mkdtempSync(join(tmpdir(), 'cogent-authorization-'))
const evidence = resolve('tmp/authorization-electron')
const devGuest = process.argv.includes('--dev-guest')
const vite = devGuest ? await createViteServer({ configFile: 'tests/browser-harness.config.ts', root: resolve('src/renderer'), optimizeDeps: { entries: ['index.html', 'demo.html'] }, server: { host: '127.0.0.1', port: 0 } }) : undefined
await vite?.listen()
const renderer = vite ? `http://127.0.0.1:${vite.httpServer.address().port}/index.html` : pathToFileURL(resolve('out/renderer/index.html')).href
const home = join(root, 'home')
mkdirSync(home); mkdirSync(evidence, { recursive: true })
writeFileSync(join(home, 'settings.json'), JSON.stringify({ version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false }))
const foreignDemo = join(root, 'demo.html')
writeFileSync(foreignDemo, '<!doctype html><title>隔离同名文件</title>')

async function driver(config) {
  const { app, BrowserWindow, webContents } = await import('electron')
  const { writeFileSync } = await import('node:fs')
  const { createServer } = await import('node:http')
  app.setPath('userData', config.profile)
  app.on('browser-window-created', (_event, win) => { win.show = () => {} })
  const report = { checks: [], errors: [], passed: false }
  const check = (ok, label) => { if (!ok) throw new Error(label); report.checks.push(label) }
  const wait = async (test, label) => {
    const end = Date.now() + (config.devGuest ? 45000 : 15000)
    while (Date.now() < end) { const value = await test(); if (value) return value; await new Promise(done => setTimeout(done, 20)) }
    throw new Error('超时：' + label)
  }
  let server
  try {
    const created = new Promise(done => app.once('browser-window-created', (_event, win) => done(win)))
    await import(config.main)
    const main = await created
    await wait(() => main.webContents.executeJavaScript('!!document.querySelector("[data-home-split]")'), '主界面')
    const sessions = await main.webContents.executeJavaScript('window.cogent.engineRequest("session.list", {})')
    check(Array.isArray(sessions), '主窗口 sandbox preload 与 Host 正常接通')
    await main.webContents.executeJavaScript('window.cogent.openConsole()')
    const consoleWindow = await wait(() => BrowserWindow.getAllWindows().find(win => win !== main && win.webContents.getURL().endsWith('#console')), '控制台')
    await wait(() => consoleWindow.webContents.executeJavaScript('!!window.cogent'), '控制台 preload')
    check(Array.isArray(await consoleWindow.webContents.executeJavaScript('window.cogent.engineRequest("session.list", {})')), '控制台可读取会话')
    const denied = await consoleWindow.webContents.executeJavaScript('window.cogent.engineRequest("session.create", {}).then(() => false, () => true)')
    check(denied, '控制台不能修改会话')

    if (config.devGuest) {
    // 在硬化监听之后取消一次有效 demo，再交错完成普通浏览器与同 owner 的有效 demo。
    // 旧 FIFO 会让取消留下的 true 被普通浏览器消费，随后 valid demo 错取 false。
    const cancelled = new Promise(done => main.webContents.once('will-attach-webview', event => { event.preventDefault(); done() }))
    await main.webContents.executeJavaScript(`(() => { const view=document.createElement('webview');view.dataset.cancelledDemo='';view.src=${JSON.stringify(config.demo)};document.body.append(view) })()`)
    await cancelled
    await main.webContents.executeJavaScript('document.querySelector("[data-cancelled-demo]").remove();document.querySelector("[aria-label=展开标签页区]").click()')
    await wait(() => main.webContents.executeJavaScript('!!document.querySelector("[aria-label=打开内置浏览器]")'), '普通浏览器入口')
    await main.webContents.executeJavaScript('document.querySelector("[aria-label=打开内置浏览器]").click()')
    const ordinaryGuest = await wait(() => Promise.resolve(webContents.getAllWebContents().find(contents => contents.getType() === 'webview' && contents.hostWebContents === main.webContents)), '取消后普通浏览器附加')
    check(await ordinaryGuest.executeJavaScript('typeof window.cogentHost === "undefined"'), '普通浏览器不获得 Agent SDK')
    await main.webContents.executeJavaScript(`(() => { const view=document.createElement('webview');view.dataset.authorizedDemo='';view.src=${JSON.stringify(config.demo)};document.body.append(view) })()`)
    const interleavedDemo = await wait(async () => {
      const id = await main.webContents.executeJavaScript('document.querySelector("[data-authorized-demo]")?.getWebContentsId()').catch(() => undefined)
      return id && webContents.fromId(id)
    }, '取消与交错后的 demo')
    check(ordinaryGuest.session !== interleavedDemo.session, '普通浏览器与 demo 绑定独立原生 Session')
    await wait(() => interleavedDemo.executeJavaScript('!!window.cogentHost'), '交错 demo SDK')
    check(Array.isArray(await interleavedDemo.executeJavaScript('window.cogentHost.request("session.list", {})')), '同 owner 取消/交错附加后 demo 仍可签票并读取 Host')
    await main.webContents.executeJavaScript('document.querySelector("[data-authorized-demo]").remove()')
    await main.webContents.executeJavaScript('window.cogent.openEmbedded()')
    const embedded = await wait(() => BrowserWindow.getAllWindows().find(win => win.webContents.getURL().endsWith('#embedded')), 'demo 容器')
    const guest = await wait(async () => {
      const id = await embedded.webContents.executeJavaScript('document.querySelector("webview")?.getWebContentsId()').catch(() => undefined)
      return id && webContents.fromId(id)
    }, '真实 demo guest')
    await wait(() => guest.executeJavaScript('!!window.cogentHost'), 'demo SDK')
    const result = await guest.executeJavaScript('(async () => ({ ready: await window.cogentHost.ready(), sessions: await window.cogentHost.request("session.list", {}) }))()')
    check(Array.isArray(result.sessions), '开发 demo 可取得 SDK 并读取 Host')
    } else {
      check(await main.webContents.executeJavaScript('window.cogent.openEmbedded().then(()=>false,()=>true)'), '生产态拒绝打开未分发的调试页')
    }

    let attached = false
    main.webContents.on('did-attach-webview', () => { attached = true })
    const rejected = new Promise(done => main.webContents.once('will-attach-webview', () => setTimeout(done, 50)))
    await main.webContents.executeJavaScript(`(() => { const view = document.createElement('webview'); view.src = ${JSON.stringify(config.foreignDemo)}; document.body.append(view); })()`)
    await rejected
    check(!attached, '应用目录外同名 demo 在附加前被拒绝')

    await main.webContents.executeJavaScript(`new Promise(resolve => { const frame = document.createElement('iframe'); frame.onload = () => { resolve(typeof frame.contentWindow.cogent === 'undefined'); frame.remove() }; frame.src = ${JSON.stringify(config.renderer)}; document.body.append(frame) })`).then(value => check(value, 'iframe 不获得特权 preload'))
    server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>隔离外来页面</title>') })
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    const foreign = `http://127.0.0.1:${server.address().port}/foreign`
    const original = main.webContents.getURL()
    const navigation = new Promise(done => main.webContents.once('will-frame-navigate', event => { if (event.isMainFrame) setTimeout(done, 50) }))
    await main.webContents.executeJavaScript(`setTimeout(() => { location.href = ${JSON.stringify(foreign)} }, 0); true`)
    await navigation
    check(main.webContents.getURL() === original, '主窗口外来顶层导航被阻止')
    // main 直接 loadURL 会绕过 will-navigate，仍须由每次 IPC 的文档校验兜住。
    await main.webContents.loadURL(foreign)
    check(await main.webContents.executeJavaScript('window.cogent.engineRequest("session.create", {}).then(() => false, () => true)'), '强制换成外来文档后 IPC 仍拒绝')
    report.passed = true
  } catch (error) { report.errors.push(String(error.stack || error)) }
  finally {
    server?.closeAllConnections(); server?.close()
    writeFileSync(config.result, JSON.stringify(report, null, 2))
    app.quit()
  }
}

const result = join(evidence, 'result.json'), entry = join(root, 'driver.mjs')
rmSync(result, { force: true })
writeFileSync(entry, `(${driver.toString()})(${JSON.stringify({ main: pathToFileURL(resolve('out/main/index.js')).href, renderer, devGuest, demo: new URL('demo.html', renderer).href, foreignDemo: pathToFileURL(foreignDemo).href, profile: join(root, 'profile'), result })});`)
const env = { ...process.env, COGENT_HOME: home, USERPROFILE: home, HOME: home, NODE_ENV: 'production' }
delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL
if (devGuest) env.ELECTRON_RENDERER_URL = renderer
const child = spawn(electron, [entry], { env, stdio: 'inherit', windowsHide: true })
const deadline = setTimeout(() => {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
  else child.kill('SIGKILL')
}, devGuest ? 120000 : 45000)
try {
  const code = await new Promise((done, reject) => { child.once('close', done); child.once('error', reject) })
  const report = existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : { passed: false, errors: ['未生成结果'] }
  console.log(JSON.stringify(report, null, 2))
  if (code !== 0 || !report.passed) process.exitCode = 1
} finally {
  clearTimeout(deadline)
  await vite?.close()
  if (!root.startsWith(join(tmpdir(), 'cogent-authorization-'))) throw new Error('临时目录边界错误')
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
