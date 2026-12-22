/**
 * B0.5 内置浏览器技术探针（仅验证 playwright-core@1.59.1）：
 * - 从独立目录 tmp/browser-bench/pw-probe 读取固定版本，不改主 package.json/lockfile
 * - 在真实 Electron 40.9.3 隔离世界注入 InjectedScript，实测快照、敏感值泄露、跨帧 ref、选择器、遮挡与输入
 * - 用法：node scripts/probes/browser-bench/b05-playwright-probe.mjs
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import electron from 'electron'

const GENERATED_ASSIGNMENT = /const source\s*=\s*/

function readStringLiteralEnd(source, start) {
  const quote = source[start]
  if (quote !== '"' && quote !== "'") throw new Error('source assignment is not a string literal')
  let escaped = false
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === quote) return i + 1
  }
  throw new Error('unterminated string literal')
}

export function extractInjectedSource(pkgRoot) {
  const pkgJson = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  const licensePath = join(pkgRoot, 'LICENSE')
  const generatedPath = join(pkgRoot, 'lib', 'generated', 'injectedScriptSource.js')
  const mod = readFileSync(generatedPath, 'utf8')
  const match = GENERATED_ASSIGNMENT.exec(mod)
  if (!match) throw new Error('Unable to locate const source = assignment')
  const start = match.index + match[0].length
  const end = readStringLiteralEnd(mod, start)
  const decoded = runInNewContext(mod.slice(start, end), Object.create(null), { timeout: 1000 })
  assert.equal(typeof decoded, 'string')
  for (const marker of ['InjectedScript', 'incrementalAriaSnapshot', 'parseSelector', 'querySelectorAll', 'elementState', 'expectHitTarget']) {
    assert.ok(decoded.includes(marker), 'missing marker: ' + marker)
  }
  return {
    version: pkgJson.version,
    licenseExists: existsSync(licensePath),
    bytes: Buffer.byteLength(decoded, 'utf8'),
    sha256: createHash('sha256').update(decoded).digest('hex'),
    source: decoded
  }
}

export async function drive(config) {
  const { app, BrowserWindow } = await import('electron')
  const { createServer } = await import('node:http')
  const report = { electron: process.versions.electron, chromium: process.versions.chrome, checks: {}, passed: false }
  const hits = []
  let port = 0
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      hits.push({ path: url.pathname, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200).end('ok')
      return
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (url.pathname === '/child') {
      res.end(`<!doctype html><title>Child</title><button id="cbtn">子框提交</button><script>cbtn.onclick=()=>fetch('/api/child',{method:'POST',body:'child'})</script>`)
      return
    }
    res.end(`<!doctype html><title>B0.5 Probe</title>
      <style>
        .masked { -webkit-text-security: disc; }
        .wrap { position: relative; display: inline-block; }
        .cover { position: absolute; inset: 0; background: rgba(0,0,0,0.2); z-index: 9; }
      </style>
      <div style="display:none"><button data-testid="dup-btn">Duplicate</button></div>
      <button data-testid="dup-btn" id="visDup">Duplicate</button>
      <label>Public Field<input id="pub" value="PUBLIC-OK"></label>
      <label>Password<input id="pwd" type="password" value="PWD-MARKER-55"></label>
      <label>OTP<input id="otp" autocomplete="one-time-code" value="OTP-MARKER-66"></label>
      <div id="cssMask" contenteditable="true" class="masked">CSS-MASK-MARKER-88</div>
      <div data-cogent-private="1">PRIV-MARKER-77</div>
      <div id="sh"></div>
      <div class="wrap"><button id="covered">Covered</button><div class="cover"></div></div>
      <iframe id="f1" src="http://localhost:${port}/child" style="width:260px;height:100px"></iframe>
      <script>
        const sr = sh.attachShadow({ mode: 'open' });
        const b = document.createElement('button');
        b.textContent = 'Shadow Click';
        b.onclick = () => fetch('/api/shadow', { method: 'POST', body: 'ok' });
        sr.appendChild(b);
      </script>`)
  })
  app.commandLine.appendSwitch('site-per-process')
  app.setPath('userData', config.profile)
  try {
    await app.whenReady()
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    port = server.address().port
    const win = new BrowserWindow({ show: false, width: 1024, height: 768, webPreferences: { sandbox: true, contextIsolation: true } })
    await win.loadURL(`http://127.0.0.1:${port}/`)
    const dbg = win.webContents.debugger
    dbg.attach('1.3')
    await dbg.sendCommand('Page.enable')
    await dbg.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] })
    const tree = await dbg.sendCommand('Page.getFrameTree')
    const mainFrameId = tree.frameTree.frame.id
    const world = await dbg.sendCommand('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'cogent-b05-pw' })
    const ctxId = world.executionContextId

    const injectStart = Date.now()
    const source = config.injectedSource
    const initExpr = `(() => {
      const module = {};
      ${source}
      globalThis.__pw = new (module.exports.InjectedScript())(globalThis, {
        browserName: 'chromium', customEngines: [], isUnderTest: false, sdkLanguage: 'javascript',
        stableRafCount: 1, testIdAttributeName: 'data-testid'
      });
      return true;
    })()`
    const initRes = await dbg.sendCommand('Runtime.evaluate', { contextId: ctxId, expression: initExpr, returnByValue: true })
    assert.equal(initRes.exceptionDetails, undefined, 'inject failed: ' + JSON.stringify(initRes.exceptionDetails))
    const injectMs = Date.now() - injectStart

    const evalIn = async (expr) => {
      const r = await dbg.sendCommand('Runtime.evaluate', { contextId: ctxId, expression: expr, returnByValue: true, awaitPromise: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }

    const snap1Start = Date.now()
    const snap1 = await evalIn(`globalThis.__pw.incrementalAriaSnapshot(document.body, { mode: 'ai' })`)
    const snap1Ms = Date.now() - snap1Start
    const snap2Start = Date.now()
    const snap2 = await evalIn(`globalThis.__pw.incrementalAriaSnapshot(document.body, { mode: 'ai' })`)
    const snap2Ms = Date.now() - snap2Start

    const fullYaml = snap1.full ?? ''
    const leaks = {
      password: fullYaml.includes('PWD-MARKER-55'),
      otp: fullYaml.includes('OTP-MARKER-66'),
      cssMask: fullYaml.includes('CSS-MASK-MARKER-88'),
      privateZone: fullYaml.includes('PRIV-MARKER-77'),
      publicPresent: fullYaml.includes('PUBLIC-OK')
    }

    const strictVisible = await evalIn(`(() => {
      const pw = globalThis.__pw;
      const parsed = pw.parseSelector('internal:testid=[data-testid="dup-btn"]');
      const all = pw.querySelectorAll(parsed, document);
      const vis = all.filter(el => pw.elementState(el, 'visible').matches);
      return { allCount: all.length, visCount: vis.length, visId: vis[0]?.id ?? null };
    })()`)

    const hitTest = await evalIn(`(() => {
      const pw = globalThis.__pw;
      const covered = document.getElementById('covered');
      const r = covered.getBoundingClientRect();
      const res = pw.expectHitTarget({ x: r.left + r.width / 2, y: r.top + r.height / 2 }, covered);
      return { resultType: typeof res, isDone: res === 'done', desc: typeof res === 'object' ? res.hitTargetDescription : String(res) };
    })()`)

    const shadowClickPt = await evalIn(`(() => {
      const pw = globalThis.__pw;
      const parsed = pw.parseSelector('internal:role=button[name="Shadow Click"i]');
      const matches = pw.querySelectorAll(parsed, document);
      if (matches.length !== 1) return { count: matches.length };
      const r = matches[0].getBoundingClientRect();
      return { count: 1, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)
    assert.equal(shadowClickPt.count, 1, 'Shadow DOM role selector should match 1 button')
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: shadowClickPt.x, y: shadowClickPt.y })
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: shadowClickPt.x, y: shadowClickPt.y, button: 'left', clickCount: 1 })
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: shadowClickPt.x, y: shadowClickPt.y, button: 'left', clickCount: 1 })
    await new Promise(r => setTimeout(r, 150))

    const sourceLines = config.injectedSource.split('\n')
    const valueLines = []
    for (let i = 0; i < sourceLines.length; i++) {
      if (/element\.value|ariaSnapshot/i.test(sourceLines[i]) && (i > 3950 && i < 3975 || i > 6560 && i < 6590)) {
        valueLines.push({ line: i + 1, text: sourceLines[i].trim().slice(0, 140) })
      }
    }

    report.checks = {
      meta: config.meta,
      timings: { injectMs, snap1Ms, snap2Ms },
      snap1Length: fullYaml.length,
      snap2Keys: Object.keys(snap2),
      iframeRefs: snap1.iframeRefs ?? [],
      leaks,
      strictVisible,
      hitTest,
      shadowClickHits: hits.filter(h => h.path === '/api/shadow').length,
      valueLines,
      snapPreview: fullYaml.slice(0, 600)
    }
    report.passed = strictVisible.allCount === 2 && strictVisible.visCount === 1 && hitTest.isDone === false && report.checks.shadowClickHits === 1
    dbg.detach()
    win.destroy()
  } catch (error) {
    report.error = String(error?.stack || error)
  } finally {
    server.closeAllConnections()
    await new Promise(r => server.close(r))
    writeFileSync(config.result, JSON.stringify(report, null, 2))
    app.quit()
  }
}

if (!process.versions.electron) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const pkgRoot = resolve(repo, 'tmp/browser-bench/pw-probe/node_modules/playwright-core')
  const extracted = extractInjectedSource(pkgRoot)
  const outDir = resolve(repo, 'tmp/browser-bench')
  mkdirSync(outDir, { recursive: true })
  const result = join(outDir, 'b05-playwright-1.59.1.json')
  const working = mkdtempSync(join(tmpdir(), 'cogent-b05-'))
  const config = {
    meta: { version: extracted.version, licenseExists: extracted.licenseExists, bytes: extracted.bytes, sha256: extracted.sha256 },
    injectedSource: extracted.source,
    profile: join(working, 'profile'),
    result
  }
  const entry = join(working, 'drive.mjs')
  writeFileSync(entry, `import { drive } from ${JSON.stringify(import.meta.url)}\nimport { readFileSync } from 'node:fs'\nvoid drive(JSON.parse(readFileSync(${JSON.stringify(join(working, 'cfg.json'))}, 'utf8')))\n`)
  writeFileSync(join(working, 'cfg.json'), JSON.stringify(config))
  const syntax = spawnSync(process.execPath, ['--check', entry], { encoding: 'utf8', windowsHide: true })
  if (syntax.status !== 0) throw new Error(syntax.stderr)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const code = await new Promise((done, reject) => {
      const child = spawn(electron, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      child.stdout.on('data', d => process.stdout.write(d))
      child.stderr.on('data', d => process.stderr.write(d))
      const timer = setTimeout(() => child.kill(), 60000)
      child.once('error', e => { clearTimeout(timer); reject(e) })
      child.once('close', c => { clearTimeout(timer); done(c) })
    })
    const report = JSON.parse(readFileSync(result, 'utf8'))
    console.log(JSON.stringify(report, null, 2))
    assert.equal(code, 0)
    assert.equal(report.passed, true)
  } finally {
    rmSync(working, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  }
}
