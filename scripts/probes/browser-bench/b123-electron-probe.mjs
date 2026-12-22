/**
 * B1–B3 真实构建产物端到端 Electron 探针（零 LLM 费用、零外网）：
 * - 拉起隔离 Electron + 真实 out/main/index.js + 回环 HTTP 服务 + mock SSE
 * - B1：验证 browser_observe({ aria: true }) 隔离世界脱敏、跨帧唯一 ref 与 ariaIframeRefs
 * - B2：验证 browser_evaluate（主世界/隔离世界、死循环终止、慢 Promise 超时、64 KiB 截断）、diagnostics（Redirect/SlowRequest/HttpError/TypeError）
 * - B3：验证 resize 预设/方向/fill、devServerPort 回环跳转、授权多文件 paths 直传与未授权拦截、具名持久资料与临时资料存储隔离
 * - 用法：node scripts/probes/browser-bench/b123-electron-probe.mjs [--label <name>]
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'

export async function drive(config) {
  const { app, safeStorage, session } = await import('electron')
  const { createServer } = await import('node:http')
  const report = {
    label: config.label,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    checks: {},
    passed: false
  }
  const delay = ms => new Promise(r => setTimeout(r, ms))
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
  const wait = async (fn, label, ms = 15000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const v = await fn()
      if (v) return v
      await delay(30)
    }
    throw new Error('超时: ' + label)
  }

  let port = 0
  let active = ''
  let sseStep = 0
  const observations = []
  let uploadedRaw = ''
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      uploadedRaw = (await readBody(req)).toString('utf8')
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      if (!body.tools?.length) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = (delta, finish_reason) => JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 1, model: 'b123-mock', choices: [{ index: 0, delta, finish_reason }] })
        res.end('data: ' + chunk({ role: 'assistant', content: 'title' }, null) + '\n\ndata: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n')
        return
      }
      const isObsMsg = m => {
        const s = Array.isArray(m.content) ? m.content.map(p => p?.type === 'text' ? p.text : '').join('') : typeof m.content === 'string' ? m.content : ''
        return s.includes('<cogent-workspace-observation>') || s.includes('发送本条用户消息时的工作区标签快照')
      }
      const lastUserIdx = body.messages.findLastIndex(m => m.role === 'user' && !isObsMsg(m))
      const recent = lastUserIdx >= 0 ? body.messages.slice(lastUserIdx + 1) : body.messages
      const obsMatches = []
      for (const m of recent) {
        const texts = Array.isArray(m.content)
          ? m.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text)
          : typeof m.content === 'string' ? [m.content] : []
        for (const str of texts) {
          const re = /<cogent-workspace-observation>([\s\S]*?)<\/cogent-workspace-observation>/g
          let match
          while ((match = re.exec(str))) {
            try { obsMatches.push(JSON.parse(match[1])) } catch { /* ignore */ }
          }
        }
      }
      const lastObs = obsMatches.at(-1)
      if (lastObs) observations.push(lastObs)
      const observation = lastObs?.observation
      const step = sseStep++
      let call = null
      if (active === 'b1') {
        if (step === 0) call = ['browser_observe', { target: 'visible', aria: true }]
      } else if (active === 'b2') {
        if (step === 0) call = ['browser_evaluate', { target: 'visible', expression: 'window.__appState' }]
        else if (step === 1) call = ['browser_evaluate', { target: 'visible', expression: 'window.__appState', isolated: true }]
        else if (step === 2) call = ['browser_evaluate', { target: 'visible', expression: '(() => { while (true) {} })()', timeoutMs: 300 }]
        else if (step === 3) call = ['browser_evaluate', { target: 'visible', expression: 'new Promise(r => setTimeout(() => r("late"), 5000))', timeoutMs: 300 }]
        else if (step === 4) call = ['browser_evaluate', { target: 'visible', expression: '"中".repeat(25000)' }]
        else if (step === 5) call = ['browser_observe', { target: 'visible', diagnostics: true }]
      } else if (active === 'b3') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) call = ['browser_act', { target: 'visible', action: 'resize', preset: 'mobile', orientation: 'landscape' }]
        else if (step === 2) call = ['browser_act', { target: 'visible', action: 'resize', preset: 'tablet' }]
        else if (step === 3) call = ['browser_act', { target: 'visible', action: 'resize', mode: 'fill' }]
        else if (step === 4) call = ['browser_act', { target: 'visible', action: 'navigate', devServerPort: port, url: '/b3-dev' }]
        else if (step === 5) {
          const fileCtrl = lastObs?.items?.find(x => x.type === 'file')?.control
          call = ['browser_act', { target: 'visible', action: 'upload', observation, control: fileCtrl, paths: [config.deniedFile] }]
        } else if (step === 6) {
          const fileCtrl = observations.find(o => o?.items?.some(x => x.type === 'file'))?.items?.find(x => x.type === 'file')?.control
          const fileObs = observations.findLast(o => o?.observation && o?.items?.some(x => x.type === 'file'))?.observation
          call = ['browser_act', { target: 'visible', action: 'upload', observation: fileObs, control: fileCtrl, paths: [config.file1, config.file2] }]
        } else if (step === 7) {
          const submitCtrl = lastObs?.items?.find(x => x.label === '提交附件')?.control
          call = ['browser_act', { target: 'visible', action: 'click', observation, control: submitCtrl }]
        }
      }
      if (call) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = (delta, finish_reason) => JSON.stringify({ id: 't1', object: 'chat.completion.chunk', created: 1, model: 'b123-mock', choices: [{ index: 0, delta, finish_reason }] })
        res.end('data: ' + chunk({ role: 'assistant', tool_calls: [{ index: 0, id: active + '-' + step, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, null) + '\n\ndata: ' + chunk({}, 'tool_calls') + '\n\ndata: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta, finish_reason) => JSON.stringify({ id: 't1', object: 'chat.completion.chunk', created: 1, model: 'b123-mock', choices: [{ index: 0, delta, finish_reason }] })
      res.end('data: ' + chunk({ role: 'assistant', content: 'done' }, null) + '\n\ndata: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n')
      return
    }

    if (url.pathname === '/diag-redirect') { res.writeHead(302, { Location: '/diag-target' }).end(); return }
    if (url.pathname === '/diag-target') { res.writeHead(200).end('redirected'); return }
    if (url.pathname === '/diag-slow') { await delay(1150); res.writeHead(200).end('slow-ok'); return }
    if (url.pathname === '/diag-err') { res.writeHead(500).end('boom'); return }

    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (url.pathname === '/b1') {
      res.end(`<!doctype html><meta charset="utf-8"><title>B1 ARIA</title>
        <label>Password<input type="password" value="PWD-MARKER-55"></label>
        <label>OTP<input autocomplete="one-time-code" value="OTP-MARKER-66"></label>
        <div data-cogent-private="1">PRIV-MARKER-77</div>
        <label>Public<input id="pub" type="text" value="PUBLIC-OK"></label>
        <iframe src="http://localhost:${port}/b1-child" style="width:260px;height:100px"></iframe>`)
    } else if (url.pathname === '/b1-child') {
      res.end(`<!doctype html><meta charset="utf-8"><button id="cb">子框按钮</button>`)
    } else if (url.pathname === '/b2') {
      res.end(`<!doctype html><meta charset="utf-8"><title>B2 Eval Diag</title>
        <h1>B2</h1>
        <script>
          window.__appState = 42;
          fetch('/diag-redirect').catch(() => {});
          fetch('/diag-slow').catch(() => {});
          fetch('/diag-err').catch(() => {});
          setTimeout(() => { throw new TypeError('B2_BOOM_ERROR'); }, 20);
        </script>`)
    } else if (url.pathname === '/b3-start') {
      res.end(`<!doctype html><meta charset="utf-8"><title>B3 Start</title><h1>Start</h1>`)
    } else if (url.pathname === '/b3-dev') {
      res.end(`<!doctype html><meta charset="utf-8"><title>B3 Dev</title>
        <form id="uf">
          <input id="files" type="file" multiple accept=".txt">
          <button type="submit">提交附件</button>
        </form>
        <output id="out"></output>
        <script>
          uf.onsubmit = async (e) => {
            e.preventDefault();
            const items = [];
            for (const f of files.files) items.push({ name: f.name, size: f.size, text: await f.text() });
            await fetch('/api/upload', { method: 'POST', body: JSON.stringify(items) });
            out.textContent = 'UPLOADED:' + items.length;
          };
        </script>`)
    } else {
      res.writeHead(404).end('not found')
    }
  })

  app.setPath('userData', config.profile)
  app.commandLine.appendSwitch('site-per-process')

  let win
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    port = server.address().port
    const base = `http://127.0.0.1:${port}`
    writeFileSync(join(config.home, 'custom-providers.json'), JSON.stringify({
      version: 1,
      providers: [{
        id: 'custom/b123', name: 'B123', baseUrl: base + '/v1', apiFormat: 'openai-completions',
        models: [], modelDefs: [{ id: 'b123-mock', name: 'B123 Mock', input: ['text'], contextWindow: 32000, maxTokens: 1024 }]
      }],
      overrides: []
    }))
    writeFileSync(join(config.home, 'file-view-grants.json'), JSON.stringify({
      version: 1,
      grants: [{ id: 'grant-b3', path: config.allowedDir, realPath: realpathSync(config.allowedDir), kind: 'directory' }]
    }))
    app.once('ready', () => writeFileSync(join(config.home, 'credentials.json'), JSON.stringify({
      version: 1, providers: { 'custom/b123': { apiKey: safeStorage.encryptString('local-key').toString('base64') } }
    })))
    const created = new Promise(done => app.once('browser-window-created', (_e, w) => done(w)))
    await import(config.main)
    win = await created
    win.setSize(1280, 860)
    if (win.webContents.isLoading()) await new Promise(done => win.webContents.once('did-finish-load', done))
    const evaluate = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})`, true)
    await wait(() => evaluate(() => typeof window.cogent?.browserRequest === 'function'), 'browserRequest ready')
    await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="聊天输入框"]'))), 'chat composer ready')
    await evaluate(() => {
      window.cogent.onEngineEvent(ev => {
        if (ev.method === 'approval.request') void window.cogent.respondApproval(ev.params.requestId, true)
      })
    })
    win.show()
    win.focus()
    await wait(() => evaluate(async () => (await window.cogent?.getStatus())?.workspaceReferenceSources?.includes('web')), 'host web ref ready')
    await evaluate(() => document.querySelector('[aria-label="展开标签页区"]')?.click())
    await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="新建标签页"]') || document.querySelector('[aria-label="打开内置浏览器"]'))), 'workspace entry ready')
    if (!await evaluate(() => Boolean(document.querySelector('[aria-label="打开内置浏览器"]')))) {
      await evaluate(() => document.querySelector('[aria-label="新建标签页"]')?.click())
      await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="打开内置浏览器"]'))), 'open browser button ready')
    }
    await evaluate(() => document.querySelector('[aria-label="打开内置浏览器"]')?.click())
    await wait(() => evaluate(() => Boolean(document.querySelector('[data-browser-pane] webview'))), 'workspace browser webview mounted')
    const go = async (url) => {
      await wait(async () => {
        const lease = await evaluate(() => document.querySelector('[data-browser-pane]')?.dataset.browserLease)
        if (!lease) return false
        try {
          await evaluate((l, u) => window.cogent.browserRequest('navigate', { lease: l, url: u }), lease, url)
          return true
        } catch (err) {
          if (String(err).includes('网页尚未就绪')) return false
          throw err
        }
      }, 'attach & navigate ' + url)
    }
    const runTurn = async (prompt) => {
      sseStep = 0
      observations.length = 0
      await evaluate(() => {
        window.fixtureDone = null
        window.fixtureUnsub?.()
        window.fixtureUnsub = window.cogent.onEngineEvent(ev => {
          if (ev.method === 'run.completed' || ev.method === 'run.failed') {
            window.fixtureDone = { method: ev.method, error: ev.params?.error }
          }
        })
      })
      await evaluate((text) => {
        const input = document.querySelector('[aria-label="聊天输入框"]')
        input.focus()
        document.execCommand('insertText', false, text)
      }, prompt)
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
      await wait(() => evaluate(() => window.fixtureDone !== null), 'turn completed ' + prompt, 25000)
      await delay(200)
    }

    // --- B1: ARIA snapshot redaction + cross-frame ref ---
    active = 'b1'
    await go(`${base}/b1`)
    await delay(250)
    await runTurn('b1 aria')
    const b1Obs = observations.find(o => typeof o?.ariaSnapshot === 'string')
    const b1Yaml = b1Obs?.ariaSnapshot ?? ''
    const b1Leak = ['PWD-MARKER-55', 'OTP-MARKER-66', 'PRIV-MARKER-77'].filter(m => b1Yaml.includes(m))
    const b1Refs = (b1Obs?.items ?? []).map(i => i.ref)
    assert.ok(b1Yaml.length > 0, '未返回 ariaSnapshot; obs=' + JSON.stringify(observations).slice(0, 800))
    assert.equal(b1Leak.length, 0, 'ARIA 泄露敏感值: ' + b1Leak.join(','))
    assert.ok(b1Refs.length > 0 && new Set(b1Refs).size === b1Refs.length, 'ref 缺失或跨帧重复')
    report.checks.b1 = { ok: true, ariaLen: b1Yaml.length, refCount: b1Refs.length, iframeRefs: b1Obs?.ariaIframeRefs?.length ?? 0 }

    // --- B2: browser_evaluate + diagnostics ---
    active = 'b2'
    await go(`${base}/b2`)
    await delay(1450)
    await runTurn('b2 eval diag')
    const evals = observations.filter(o => o && typeof o === 'object' && 'world' in o)
    const mainEval = evals[0]
    const isoEval = evals[1]
    const loopEval = evals[2]
    const slowEval = evals[3]
    const bigEval = evals[4]
    const diagObs = observations.find(o => Array.isArray(o?.diagnostics))
    const diagTypes = new Set((diagObs?.diagnostics ?? []).map(d => d.type))
    assert.equal(mainEval?.value, 42, '主世界 evaluate 未读到 window.__appState=42: ' + JSON.stringify(mainEval))
    assert.equal(isoEval?.world, 'isolated', '隔离世界 evaluate 标记错误: ' + JSON.stringify(isoEval))
    assert.equal(isoEval?.value, null, '隔离世界不应读取主世界全局变量: ' + JSON.stringify(isoEval))
    assert.ok(Boolean(loopEval?.error), '同步死循环未超时终止: ' + JSON.stringify(loopEval))
    assert.ok(Boolean(slowEval?.error), '慢 Promise 未超时终止: ' + JSON.stringify(slowEval))
    assert.equal(bigEval?.truncated, true, '超 64 KiB 未截断: ' + JSON.stringify(bigEval))
    assert.ok(Buffer.byteLength(JSON.stringify(bigEval), 'utf8') <= 65536, 'evaluate 截断后仍超 64 KiB')
    assert.ok(diagTypes.has('Redirect') && diagTypes.has('SlowRequest') && diagTypes.has('HttpError') && diagTypes.has('TypeError'),
      '诊断缺失类型，实际: ' + JSON.stringify([...diagTypes]))
    report.checks.b2 = {
      ok: true,
      mainValue: mainEval.value,
      isoWorld: isoEval.world,
      loopError: loopEval.error,
      slowError: slowEval.error,
      bigTruncated: bigEval.truncated,
      diagTypes: [...diagTypes]
    }

    // --- B3: resize presets + devServerPort + multi-file upload + profile isolation ---
    active = 'b3'
    await go(`${base}/b3-start`)
    await delay(200)
    await runTurn('b3 actions')
    const resize1 = observations.find(o => o?.preset === 'mobile')
    const resize2 = observations.find(o => o?.preset === 'tablet')
    const resize3 = observations.find(o => o?.requestedViewport === 'fill')
    const navDev = observations.find(o => o?.navigated && o?.url?.includes('/b3-dev'))
    assert.deepEqual(resize1?.requestedViewport, { width: 844, height: 390 }, 'mobile landscape 尺寸不符: ' + JSON.stringify(resize1))
    assert.deepEqual(resize2?.requestedViewport, { width: 768, height: 1024 }, 'tablet 尺寸不符: ' + JSON.stringify(resize2))
    assert.equal(resize3?.requestedViewport, 'fill', 'fill 恢复不符: ' + JSON.stringify(resize3))
    assert.ok(Math.abs((resize1?.viewport?.scrollWidth ?? 0) - 844) <= 4, '真实视口宽度未同步更新: ' + JSON.stringify(resize1?.viewport))
    assert.ok(Math.abs((resize2?.viewport?.scrollWidth ?? 0) - 768) <= 4, 'tablet 真实视口宽度未同步更新: ' + JSON.stringify(resize2?.viewport))
    assert.ok(Boolean(navDev), 'devServerPort 跳转未命中 /b3-dev')
    assert.ok(uploadedRaw.length > 0, '服务器未收到上传文件')
    const uploaded = JSON.parse(uploadedRaw)
    assert.equal(uploaded.length, 2, '多文件上传数量不符')
    assert.equal(uploaded[0].text, 'FILE-ONE-DATA')
    assert.equal(uploaded[1].text, 'FILE-TWO-LONGER-DATA')

    // 额外验证真实 Electron session.fromPartition 资料隔离（具名持久 alpha/beta vs 临时 ephemeral）。
    const rAlpha = await evaluate(() => window.cogent.browserRequest('reserve', { scopeId: 'p-check', tabId: 'ta', profileId: 'alpha' }))
    const rBeta = await evaluate(() => window.cogent.browserRequest('reserve', { scopeId: 'p-check', tabId: 'tb', profileId: 'beta' }))
    const rEph = await evaluate(() => window.cogent.browserRequest('reserve', { scopeId: 'p-check', tabId: 'te', ephemeral: true }))
    assert.ok(rAlpha.partition.startsWith('persist:') && rAlpha.partition.includes('profile-alpha'))
    assert.ok(rBeta.partition.startsWith('persist:') && rBeta.partition.includes('profile-beta'))
    assert.notEqual(rAlpha.partition, rBeta.partition)
    assert.ok(!rEph.partition.startsWith('persist:'))
    await session.fromPartition(rAlpha.partition).cookies.set({ url: base, name: 'prof', value: 'alpha' })
    const betaCookies = await session.fromPartition(rBeta.partition).cookies.get({ url: base })
    assert.equal(betaCookies.length, 0, '不同具名 profile 的 cookie 发生串用')
    await evaluate((l1, l2, l3) => Promise.all([
      window.cogent.browserRequest('release', { lease: l1 }),
      window.cogent.browserRequest('release', { lease: l2 }),
      window.cogent.browserRequest('release', { lease: l3 })
    ]), rAlpha.lease, rBeta.lease, rEph.lease)

    report.checks.b3 = { ok: true, devUrl: navDev.url, uploadedCount: uploaded.length, profilesIsolated: true }
    report.passed = true
  } catch (error) {
    report.error = error instanceof Error ? (error.stack || error.message) : String(error)
  } finally {
    try { win?.destroy() } catch { /* ignore */ }
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    writeFileSync(config.output, JSON.stringify(report, null, 2))
    app.quit()
  }
}

if (!process.versions.electron) {
  const args = process.argv.slice(2)
  const eqLabel = args.find(a => a.startsWith('--label='))?.slice(8)
  const labelIdx = args.indexOf('--label')
  const label = eqLabel ?? (labelIdx >= 0 ? args[labelIdx + 1] : 'b123')
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const mainFile = join(repoRoot, 'out/main/index.js')
  assert.ok(existsSync(mainFile), '缺失构建产物: ' + mainFile)
  const work = mkdtempSync(join(tmpdir(), 'cogent-b123-'))
  const home = join(work, 'home')
  const profile = join(work, 'profile')
  const allowedDir = join(work, 'allowed')
  const deniedDir = join(work, 'denied')
  mkdirSync(home, { recursive: true })
  mkdirSync(profile, { recursive: true })
  mkdirSync(allowedDir, { recursive: true })
  mkdirSync(deniedDir, { recursive: true })
  const file1 = join(allowedDir, 'one.txt')
  const file2 = join(allowedDir, 'two.txt')
  const deniedFile = join(deniedDir, 'secret.txt')
  writeFileSync(file1, 'FILE-ONE-DATA')
  writeFileSync(file2, 'FILE-TWO-LONGER-DATA')
  writeFileSync(deniedFile, 'SHOULD-NOT-UPLOAD')
  writeFileSync(join(home, 'settings.json'), JSON.stringify({
    version: 1,
    closeBehavior: 'quit',
    soundEnabled: false,
    toastEnabled: false,
    activeProviderId: 'custom/b123',
    activeModelId: 'b123-mock',
    thinkingLevel: 'off'
  }))
  const outDir = join(repoRoot, 'tmp/browser-bench')
  mkdirSync(outDir, { recursive: true })
  const output = join(outDir, `b123-${label}.json`)
  const config = {
    label, home, profile, allowedDir, file1, file2, deniedFile,
    main: pathToFileURL(mainFile).href, output
  }
  const entry = join(work, 'drive.mjs')
  writeFileSync(entry, `import { drive } from ${JSON.stringify(import.meta.url)}\nvoid drive(${JSON.stringify(config)})\n`)
  const syntax = spawnSync(process.execPath, ['--check', entry], { encoding: 'utf8', windowsHide: true })
  if (syntax.status !== 0) throw new Error(syntax.stderr)
  const env = { ...process.env, COGENT_HOME: home, USERPROFILE: home, HOME: home, NODE_ENV: 'production' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  try {
    const exitCode = await new Promise((resolveDone, reject) => {
      const child = spawn(electron, [entry], { env, cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      child.stdout.on('data', d => process.stdout.write(d))
      child.stderr.on('data', d => process.stderr.write(d))
      const timer = setTimeout(() => child.kill(), 90000)
      child.once('error', e => { clearTimeout(timer); reject(e) })
      child.once('close', code => { clearTimeout(timer); resolveDone(code ?? 1) })
    })
    if (existsSync(output)) {
      const res = JSON.parse(readFileSync(output, 'utf8'))
      console.log(JSON.stringify(res, null, 2))
      if (!res.passed) process.exitCode = 1
    } else {
      console.error('b123 未生成报告文件，exit=' + exitCode)
      process.exitCode = exitCode || 1
    }
    if (exitCode !== 0) process.exitCode = exitCode
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  }
}
