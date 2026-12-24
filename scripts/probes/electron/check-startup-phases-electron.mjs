/** 启动分段探针：以隔离 COGENT_HOME/profile 加载 out/main 的真实应用（隐藏窗口），
 *  记录页面脚本加载完成、Host 就绪、启动遮罩开始退场三个时点与常驻内存，输出 RESULT JSON。
 *  用途：验证「遮罩等的是 Host 而不是页面脚本」这一前提，以及渲染层分包调整前后的对比。
 *  边界：依赖先 npm run build 出 out/；每轮独立临时目录与单实例锁，不触碰用户真实数据；
 *  测量值受机器负载影响，只作同轮次相对比较。写法沿用 check-workspace-electron.mjs 的隔离方式。 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import electron from 'electron'

const repo = process.cwd()
const mainEntry = resolve(repo, 'out/main/index.js')
if (!existsSync(mainEntry)) {
  console.error('缺少 out/main/index.js，先运行 npm run build')
  process.exit(1)
}

const runs = (() => {
  const index = process.argv.indexOf('--runs')
  if (index === -1) return 3
  const value = Number(process.argv[index + 1])
  return Number.isInteger(value) && value > 0 && value <= 20 ? value : 3
})()

// 单轮驱动：拦截 host ready 日志与窗口创建，页面里观测遮罩 data-state，退场即出结果。
// 拉起的子进程（Host 等）记录 pid，退出前统一清理；win.show 置空保持窗口隐藏。
function driver(config) {
  const { app, BrowserWindow } = require('electron')
  const cp = require('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const { pathToFileURL } = require('node:url')
  const { syncBuiltinESMExports } = require('node:module')

  const root = mkdtempSync(join(tmpdir(), 'cogent-startup-probe-'))
  const home = join(root, 'home')
  mkdirSync(home)
  process.env.COGENT_HOME = home

  const pids = new Set()
  const origSpawn = cp.spawn
  cp.spawn = (...args) => { const child = origSpawn(...args); if (child.pid) pids.add(child.pid); return child }
  syncBuiltinESMExports()
  app.setPath('userData', join(root, 'profile'))

  const t0 = Date.now()
  const marks = {}
  const origLog = console.log
  const origInfo = console.info
  console.info = (...args) => {
    if (String(args[0] ?? '').startsWith('[main] host ready ')) marks.hostReady = Date.now() - t0
    origInfo(...args)
  }
  const origError = console.error
  console.error = (...args) => {
    if (String(args[0] ?? '').includes('[main] host start failed')) marks.hostFailed = Date.now() - t0
    origError(...args)
  }

  // 首帧静态遮罩由 index.html 绘制；探针在页面里挂 MutationObserver 观测退场
  const PAGE = String.raw`(() => {
    const shell = document.getElementById('startup-shell')
    const out = { dcl: 0, load: 0, origin: performance.timeOrigin, longtasks: [] }
    const timing = performance.timing
    out.dcl = timing.domContentLoadedEventEnd - timing.navigationStart
    out.load = timing.loadEventEnd - timing.navigationStart
    // Resource Timing 在 file:// 上下文为空（实测），改用 longtask 定位 load 后的主线程阻塞
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) out.longtasks.push({ s: Math.round(entry.startTime), d: Math.round(entry.duration) })
      }).observe({ entryTypes: ['longtask'] })
    } catch {}
    if (shell) {
      const observer = new MutationObserver(() => {
        if (out.fading === undefined && (shell.getAttribute('data-state') === 'fading' || !shell.isConnected)) {
          out.fading = performance.now()
        }
      })
      observer.observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['data-state'], childList: true })
    }
    // 挂载时刻：#root 长出第一个子节点（main.tsx 双层 rAF 推迟挂载，需区分挂载慢与数据慢）
    const root = document.getElementById('root')
    if (root !== null && root.childElementCount === 0) {
      const rootObserver = new MutationObserver(() => {
        if (out.mounted === undefined && root.childElementCount > 0) out.mounted = performance.now()
      })
      rootObserver.observe(root, { childList: true })
    } else if (root !== null) out.mounted = 0
    window.__startupProbeMarks = out
    return out
  })()`

  let poller = null
  function finish(reason) {
    if (marks.finished) return
    marks.finished = reason
    clearInterval(poller)
    clearTimeout(deadline)
    const page = marks.page ?? {}
    const rel = (v) => (page.origin !== undefined && v !== undefined ? Math.round(t0 + v - page.origin) : null)
    // 常驻内存：各进程 workingSetSize（KB）之和，仅作前后相对比较
    let memoryBytes = null
    try { memoryBytes = app.getAppMetrics().reduce((sum, m) => sum + (m.memory?.workingSetSize ?? 0), 0) } catch {}
    const result = {
      reason,
      windowCreated: marks.windowCreated ?? null,
      finishLoad: marks.finishLoad ?? null,
      dcl: page.dcl ?? null,
      load: page.load ?? null,
      fadingFromNav: page.fading !== undefined ? Math.round(page.fading) : null,
      mountedFromNav: page.mounted !== undefined ? Math.round(page.mounted) : null,
      longtasks: page.longtasks ?? null,
      hostReady: marks.hostReady ?? null,
      hostReadyFromNav: rel(marks.hostReady),
      hostFailed: marks.hostFailed ?? null,
      memoryBytes,
      electron: process.versions.electron
    }
    origLog('RESULT ' + JSON.stringify(result))
    for (const pid of pids) { try { process.kill(pid) } catch {} }
    app.exit(0)
  }

  const deadline = setTimeout(() => finish('timeout'), 30000)
  app.on('browser-window-created', (_event, win) => {
    marks.windowCreated = Date.now() - t0
    // 窗口必须真实显示：main.tsx 用双层 rAF 推迟挂载，隐藏窗口的 rAF 长时间不出帧，
    // 会把挂载推迟 1s 以上（2026-11-30 实测），测出的退场时间不代表真实可见窗口。
    const wc = win.webContents
    wc.once('did-finish-load', () => {
      marks.finishLoad = Date.now() - t0
      wc.executeJavaScript(PAGE, true).catch(() => {})
      poller = setInterval(() => {
        if (win.isDestroyed()) { finish('window-destroyed'); return }
        wc.executeJavaScript('window.__startupProbeMarks', false).then((m) => {
          if (!m) return
          marks.page = m
          if (m.fading !== undefined && !marks.collected) {
            // 退场一刻快照：longtask 已由页面内观察者持续记录，随 marks.page 带出。
            // 只从快照回调收尾，轮询后续拍不再走兜底，避免竞态漏数据。
            marks.collected = true
            finish('fading')
          }
        }).catch(() => {})
      }, 25)
    })
  })

  import(pathToFileURL(config.main).href).catch((error) => {
    console.error('[startup-probe] main 加载失败:', error)
    app.exit(1)
  })
}

const driverRoot = mkdtempSync(join(tmpdir(), 'cogent-startup-probe-driver-'))
const driverPath = join(driverRoot, 'driver.cjs')
writeFileSync(driverPath, '(' + driver.toString() + ')(' + JSON.stringify({ main: mainEntry }) + ');')

const results = []
for (let i = 1; i <= runs; i++) {
  const runRoot = mkdtempSync(join(tmpdir(), 'cogent-startup-probe-root-'))
  const home = join(runRoot, 'home')
  mkdirSync(home)
  const env = { ...process.env, COGENT_HOME: home, USERPROFILE: home, HOME: home }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(electron, [driverPath], { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  let stdout = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
    process.stdout.write(chunk)
  })
  const timeout = setTimeout(() => {
    console.error(`[startup-probe] 第 ${i} 轮超时，强制结束`)
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    else child.kill('SIGKILL')
  }, 60000)
  const code = await new Promise((done) => child.once('exit', done))
  clearTimeout(timeout)
  rmSync(runRoot, { recursive: true, force: true })
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '))
  if (code !== 0 || !line) {
    console.error(`[startup-probe] 第 ${i}/${runs} 轮失败（exit ${code}）`)
    process.exitCode = 1
    break
  }
  const result = JSON.parse(line.slice('RESULT '.length))
  if (result.reason !== 'fading' || result.hostReady === null || result.hostFailed !== null) {
    console.error(`[startup-probe] 第 ${i}/${runs} 轮缺少成功的 Host 握手或遮罩退场记录`)
    process.exitCode = 1
    break
  }
  results.push(result)
}

if (results.length > 0) {
  const ms = (v) => (v === null ? '  n/a' : String(v).padStart(6) + 'ms')
  console.log('\n[startup-probe] 汇总（自窗口页面 navigationStart 起算；hostReady 另列进程口径）')
  console.log('轮次  页面load  遮罩退场  Host就绪(nav)  Host就绪(进程)  建窗(进程)  内存(MB,workingSet)')
  results.forEach((r, idx) => {
    console.log(
      `${String(idx + 1).padStart(3)}  ${ms(r.load)}  ${ms(r.fadingFromNav)}  ${ms(r.hostReadyFromNav)}  ${ms(r.hostReady)}  ${ms(r.windowCreated)}  ${r.memoryBytes === null ? 'n/a' : String(Math.round(r.memoryBytes / 1024))}`
    )
  })
  console.log(`[startup-probe] 完成 ${results.length}/${runs} 轮；结论只作同机同轮次相对比较`)
}
rmSync(driverRoot, { recursive: true, force: true })
