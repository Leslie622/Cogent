/**
 * Tier 1 离线真壳确定性评测（B0 核心 9 组）：
 * - 拉起隔离 Electron + 真实产品 out/main/index.js + 回环双站 HTTP 服务（127.0.0.1 / localhost）
 * - 零外部网络、零 LLM 费用（本地 mock /v1/chat/completions SSE 驱动完整浏览器工具链）
 * - 用法：node scripts/probes/browser-bench/tier1-determinism.mjs [--app-root <dir>] [--only s01,s03] [--label <name>]
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'

const ALL_SCENARIOS = ['s01', 's02', 's03', 's04', 's05', 's06', 's07', 's08', 's09']

function buildFixturesHtml() {
  const s01 = `<!doctype html><meta charset="utf-8"><title>S01 长表单</title>
    <style>body{font:14px sans-serif;padding:12px} label{display:block;margin:8px 0}</style>
    <form id="longForm">
      <label>只读编码<input id="ro" name="ro" readonly value="RO-KEEP"></label>
      <label>禁用标识<input id="dis" name="dis" disabled value="DIS-KEEP"></label>
      ${Array.from({ length: 12 }, (_, i) => `<label>字段${i + 1}<input name="f${i + 1}" id="f${i + 1}"></label>`).join('')}
      <label>国家<select id="country" name="country"><option value="">请选择</option><option value="CN">中国</option><option value="SG">新加坡</option></select></label>
      <label>年度编号<select id="year" name="year"><option value="">先选国家</option></select></label>
      <label><input type="checkbox" id="agree" name="agree">已核对</label>
      <button type="submit" id="submitS01">提交长表单</button>
    </form>
    <output id="out"></output>
    <script>
      const country = document.getElementById('country');
      const year = document.getElementById('year');
      country.onchange = () => {
        const opts = ['<option value="">请选择</option>'];
        for (let i = 1; i <= 165; i++) {
          const code = 'Y-' + String(i).padStart(3, '0');
          opts.push('<option value="' + code + '">' + code + '</option>');
        }
        year.innerHTML = opts.join('');
      };
      document.getElementById('longForm').onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = Object.fromEntries(fd.entries());
        body.agree = document.getElementById('agree').checked;
        body.ro = document.getElementById('ro').value;
        body.dis = document.getElementById('dis').value;
        await fetch('/api/s01', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        document.getElementById('out').textContent = 'S01_SAVED_' + body.year;
      };
    </script>`

  const s02 = `<!doctype html><meta charset="utf-8"><title>S02 双表单同名框</title>
    <div style="display:none"><form action="/api/login"><input name="email" placeholder="Email Address" value="HIDDEN"></form></div>
    <section><h2>Login to your account</h2>
      <form id="loginForm"><input name="email" type="email" placeholder="Email Address" id="loginEmail"><button type="submit">Login</button></form>
    </section>
    <section><h2>New User Signup!</h2>
      <form id="signupForm"><input name="email" type="email" placeholder="Email Address" id="signupEmail"><button type="submit">Signup</button></form>
    </section>
    <output id="out"></output>
    <script>
      loginForm.onsubmit = async (e) => {
        e.preventDefault();
        await fetch('/api/s02-login', { method: 'POST', body: JSON.stringify({ email: loginEmail.value }) });
        out.textContent = 'LOGIN_SENT';
      };
      signupForm.onsubmit = async (e) => {
        e.preventDefault();
        await fetch('/api/s02-signup', { method: 'POST', body: JSON.stringify({ email: signupEmail.value }) });
        out.textContent = 'SIGNUP_SENT';
      };
    </script>`

  const s03 = `<!doctype html><meta charset="utf-8"><title>S03 凭据与截图</title>
    <style>
      @keyframes pulseGlow { 0% { opacity: 0.96 } 50% { opacity: 1 } 100% { opacity: 0.96 } }
      .login-card { padding: 16px; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.25)); animation: pulseGlow 1.2s infinite; }
      input:focus { box-shadow: 0 0 8px rgba(37,99,235,0.6); }
      label { display:block; margin: 8px 0; }
    </style>
    <div class="login-card">
      <label>Plain Secret<input id="otp" type="text" autocomplete="off"></label>
      <label>Password<input id="pwd" type="password" value="PWD-MARKER-55"></label>
      <label>OTP Code<input id="code" autocomplete="one-time-code" value="OTP-MARKER-66"></label>
      <div data-cogent-private="1">PRIV-MARKER-77</div>
      <label>Public Note<input id="publicNote" type="text" value="PUBLIC-VISIBLE"></label>
    </div>`

  const s04 = `<!doctype html><meta charset="utf-8"><title>S04 Shadow与遮挡</title>
    <style>
      #wrap { position: relative; display: inline-block; margin: 12px; }
      #blocker { position: absolute; inset: 0; background: rgba(255,0,0,0.25); z-index: 5; }
    </style>
    <div id="host"></div>
    <div id="wrap"><button id="coveredBtn">Covered Action</button><div id="blocker"></div></div>
    <div id="swapZone"><button id="swapBtn">Swap Action</button></div>
    <output id="out"></output>
    <script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      const sb = document.createElement('button');
      sb.textContent = 'Shadow Action';
      sb.onclick = () => fetch('/api/s04', { method: 'POST', body: JSON.stringify({ target: 'shadow' }) });
      root.appendChild(sb);
      coveredBtn.onclick = () => fetch('/api/s04', { method: 'POST', body: JSON.stringify({ target: 'covered' }) });
      blocker.onclick = () => fetch('/api/s04', { method: 'POST', body: JSON.stringify({ target: 'blocker' }) });
      const bindSwap = (btn) => {
        btn.onclick = () => fetch('/api/s04', { method: 'POST', body: JSON.stringify({ target: 'swap' }) });
      };
      bindSwap(document.getElementById('swapBtn'));
      setTimeout(() => {
        const next = document.createElement('button');
        next.id = 'swapBtn';
        next.textContent = 'Swap Action';
        bindSwap(next);
        document.getElementById('swapZone').replaceChildren(next);
      }, 150);
    </script>`

  const s05Main = (childOrigin) => `<!doctype html><meta charset="utf-8"><title>S05 主框架</title>
    <button id="mainBtn">提交</button>
    <iframe id="childFrame" src="${childOrigin}/s05-child" style="width:420px;height:180px;border:2px solid #2563eb"></iframe>
    <script>
      mainBtn.onclick = () => fetch('/api/s05-main', { method: 'POST', body: JSON.stringify({ from: 'main' }) });
    </script>`

  const s05Child = `<!doctype html><meta charset="utf-8"><title>S05 子框架</title>
    <label>子页单号<input id="childInput"></label>
    <button id="childBtn">提交</button>
    <script>
      childBtn.onclick = () => fetch('/api/s05-child', { method: 'POST', body: JSON.stringify({ value: childInput.value }) });
    </script>`

  const s06 = `<!doctype html><meta charset="utf-8"><title>S06 慢子帧与SPA</title>
    <nav><button id="tabBtn">切到图片分类</button><a id="nextLink" href="/s06-next">下一页</a></nav>
    <h1 id="heading">网页结果</h1>
    <iframe src="/s06-slow-frame" style="width:300px;height:80px"></iframe>
    <script>
      tabBtn.onclick = () => setTimeout(() => { heading.textContent = '图片结果已就绪'; }, 150);
    </script>`

  const s06Next = `<!doctype html><meta charset="utf-8"><title>S06 下一页</title><h1>已到新文档</h1>`

  const s07 = `<!doctype html><meta charset="utf-8"><title>S07 虚拟列表</title>
    <button id="sortBtn">切换排序</button>
    <div id="list" style="height:260px;overflow:auto;border:1px solid #999"></div>
    <script>
      const rows = Array.from({ length: 10000 }, (_, i) => ({ id: 'ROW-' + String(i).padStart(4, '0'), label: '记录 ' + i }));
      let desc = false;
      function render() {
        const view = desc ? rows.slice(0, 10).reverse() : rows.slice(0, 10);
        const list = document.getElementById('list');
        if (list.children.length === 0) {
          for (let i = 0; i < 10; i++) {
            const div = document.createElement('div');
            div.setAttribute('role', 'row');
            const span = document.createElement('span');
            const btn = document.createElement('button');
            div.append(span, btn);
            list.append(div);
          }
        }
        view.forEach((item, idx) => {
          const row = list.children[idx];
          row.dataset.rowKey = item.id;
          row.children[0].textContent = item.id + ' ';
          const btn = row.children[1];
          btn.textContent = '选中 ' + item.id;
          btn.setAttribute('aria-label', '选中 ' + item.id);
          btn.onclick = () => fetch('/api/s07', { method: 'POST', body: JSON.stringify({ id: item.id }) });
        });
      }
      render();
      sortBtn.onclick = () => { desc = !desc; render(); };
    </script>`

  const s08 = `<!doctype html><meta charset="utf-8"><title>S08 自定义组合框</title>
    <form id="f">
      <button type="button" id="combo" role="combobox" aria-expanded="false" aria-controls="lb">选择部门</button>
      <ul id="lb" role="listbox" hidden>
        <li role="option" data-v="财务" tabindex="0">财务</li>
        <li role="option" data-v="采购" tabindex="0">采购</li>
      </ul>
      <button type="submit">保存部门</button>
    </form>
    <output id="saved"></output>
    <script>
      let chosen = '';
      combo.onclick = () => { const open = lb.hidden; lb.hidden = !open; combo.setAttribute('aria-expanded', String(open)); };
      lb.querySelectorAll('[role=option]').forEach(opt => {
        opt.onclick = () => { chosen = opt.dataset.v; combo.textContent = chosen; lb.hidden = true; combo.setAttribute('aria-expanded', 'false'); };
      });
      f.onsubmit = async (e) => {
        e.preventDefault();
        await fetch('/api/s08', { method: 'POST', body: JSON.stringify({ dept: chosen }) });
        saved.textContent = 'SAVED:' + chosen;
      };
    </script>`

  const s09Guest = `<!doctype html><meta charset="utf-8"><title>S09 Guest</title><input id="guestInput">`
  const s09Host = `<!doctype html><meta charset="utf-8"><title>S09 Host</title><input id="hostInput">`

  return { s01, s02, s03, s04, s05Main, s05Child, s06, s06Next, s07, s08, s09Guest, s09Host }
}

export async function drive(config) {
  const { app, BrowserWindow, WebContentsView, webContents, safeStorage } = await import('electron')
  const { createServer } = await import('node:http')
  const fixtures = buildFixturesHtml()
  const report = {
    label: config.label,
    appRoot: config.appRoot,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    scenarios: {},
    passed: false
  }
  const serverHits = {
    s01: [], s02Login: [], s02Signup: [], s04: [], s05Main: [], s05Child: [], s07: [], s08: []
  }
  let s08Persisted = ''
  let activeScenario = ''
  let sseStep = 0
  let stepHistory = []
  let s03SavedPath = ''
  const delay = ms => new Promise(r => setTimeout(r, ms))
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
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
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST') {
      const raw = await readBody(req)
      const json = raw ? JSON.parse(raw) : {}
      if (url.pathname === '/api/s01') serverHits.s01.push(json)
      else if (url.pathname === '/api/s02-login') serverHits.s02Login.push(json)
      else if (url.pathname === '/api/s02-signup') serverHits.s02Signup.push(json)
      else if (url.pathname === '/api/s04') serverHits.s04.push(json)
      else if (url.pathname === '/api/s05-main') serverHits.s05Main.push(json)
      else if (url.pathname === '/api/s05-child') serverHits.s05Child.push(json)
      else if (url.pathname === '/api/s07') serverHits.s07.push(json)
      else if (url.pathname === '/api/s08') { serverHits.s08.push(json); s08Persisted = json.dept }
      if (url.pathname !== '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
        return
      }
      const body = json
      if (!body.tools?.length) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = (delta, finish_reason) => JSON.stringify({ id: 't', object: 'chat.completion.chunk', created: 1, model: 'tier1-mock', choices: [{ index: 0, delta, finish_reason }] })
        res.end('data: ' + chunk({ role: 'assistant', content: 'title' }, null) + '\n\ndata: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n')
        return
      }
      const isObsMsg = m => {
        const s = Array.isArray(m.content)
          ? m.content.map(p => p?.type === 'text' ? p.text : '').join('')
          : typeof m.content === 'string' ? m.content : ''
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
      const toolResults = recent.filter(m => m.role === 'tool')
      const lastObs = obsMatches.at(-1)
      if (lastObs?.savedPicturePath) s03SavedPath = lastObs.savedPicturePath
      const observation = lastObs?.observation
      const findCtrl = (pred) => lastObs?.items?.find(pred)?.control
      const hasImageInRequest = recent.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'))

      let call = null
      const step = sseStep++
      if (activeScenario === 's01') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          const steps = []
          for (let i = 1; i <= 12; i++) steps.push({ op: 'fill', control: findCtrl(x => x.label === '字段' + i && x.type === 'text'), value: 'VAL-' + i })
          steps.push({ op: 'select', control: findCtrl(x => x.label?.includes('国家') && x.type === 'select'), value: 'CN' })
          call = ['browser_act', { target: 'visible', action: 'batch', observation, steps }]
        } else if (step === 2) {
          call = ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
            { op: 'select', control: findCtrl(x => x.label?.includes('年度编号') && x.type === 'select'), value: 'Y-165' },
            { op: 'check', control: findCtrl(x => x.type === 'checkbox'), checked: true },
            { op: 'click', control: findCtrl(x => x.label?.includes('提交长表单') && x.type === 'button') }
          ] }]
        }
      } else if (activeScenario === 's02') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          const emails = (lastObs?.items ?? []).filter(x => x.type === 'email' || x.label?.includes('Email'))
          const signupEmail = emails.at(-1)?.control
          const signupBtn = findCtrl(x => x.label === 'Signup')
          call = ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
            { op: 'fill', control: signupEmail, value: 'signup@example.test' },
            { op: 'click', control: signupBtn }
          ] }]
        }
      } else if (activeScenario === 's03') {
        const toolText = toolResults.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
        const secretRef = /secret-ref:[0-9a-f]{32}/.exec(toolText)?.[0]
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          stepHistory.savedObsId = observation
          stepHistory.savedOtpCtrl = findCtrl(x => x.label?.includes('Plain Secret') && x.type === 'text')
          call = ['request_secret', { label: 'B0 合成秘密', reason: '离线验证单步 secretRef 脱敏', delivery: 'ref' }]
        } else if (step === 2 && secretRef) {
          call = ['browser_act', { target: 'visible', action: 'fill', observation: stepHistory.savedObsId, control: stepHistory.savedOtpCtrl, secretRef }]
        } else if (step === 3) {
          call = ['browser_observe', { target: 'visible', picture: true, savePicture: true }]
        }
        stepHistory.push({ step, lastObs, hasImageInRequest, gotRef: Boolean(secretRef) })
      } else if (activeScenario === 's04') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          call = ['browser_act', { target: 'visible', action: 'click', observation, control: findCtrl(x => x.label === 'Shadow Action') }]
        } else if (step === 2) {
          call = ['browser_act', { target: 'visible', action: 'click', observation, control: findCtrl(x => x.label === 'Swap Action') }]
        }
      } else if (activeScenario === 's05') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          const childInput = findCtrl(x => x.label?.includes('子页单号') && x.type === 'text')
          const childSubmit = (lastObs?.items ?? []).filter(x => x.label === '提交' && x.type === 'button').at(-1)?.control
          call = ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
            { op: 'fill', control: childInput, value: 'OOPIF-77' },
            { op: 'click', control: childSubmit }
          ] }]
        }
      } else if (activeScenario === 's06') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          call = ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
            { op: 'click', control: findCtrl(x => x.label?.includes('切到图片分类')) },
            { op: 'wait', state: 'visible', text: '图片结果已就绪', timeoutMs: 3000 }
          ] }]
        } else if (step === 2) {
          stepHistory.push({ spaText: lastObs?.visibleText ?? '' })
          call = ['browser_act', { target: 'visible', action: 'follow', observation, control: findCtrl(x => x.label?.includes('下一页')) }]
        } else if (step === 3) {
          stepHistory.push({ nextObs: lastObs?.observation, prevObs: observation, nextTitle: lastObs?.title })
          call = ['browser_act', { target: 'visible', action: 'click', observation: stepHistory[0] ? observation : 'stale', control: 1 }]
        }
      } else if (activeScenario === 's07') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) {
          const targetRow = findCtrl(x => x.label === '选中 ROW-0005')
          stepHistory.push({ targetRow, observation })
          call = ['browser_act', { target: 'visible', action: 'click', observation, control: findCtrl(x => x.label === '切换排序') }]
        } else if (step === 2) {
          // 排序后 DOM 节点被复用，先验证旧 observation 会被拒绝（防错点复用槽位），再按新 observation 命中 ROW-0005
          stepHistory.push({ freshObs: observation, freshRow5: findCtrl(x => x.label === '选中 ROW-0005') })
          call = ['browser_act', { target: 'visible', action: 'click', observation: stepHistory[0].observation, control: stepHistory[0].targetRow }]
        } else if (step === 3) {
          call = ['browser_act', { target: 'visible', action: 'click', observation: stepHistory[1].freshObs, control: stepHistory[1].freshRow5 }]
        }
      } else if (activeScenario === 's08') {
        if (step === 0) call = ['browser_observe', { target: 'visible' }]
        else if (step === 1) call = ['browser_act', { target: 'visible', action: 'click', observation, control: findCtrl(x => x.label?.includes('选择部门')) }]
        else if (step === 2) {
          call = ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
            { op: 'click', control: findCtrl(x => x.label === '采购') },
            { op: 'click', control: findCtrl(x => x.label === '保存部门') }
          ] }]
        }
      }

      if (call && toolResults.length >= 0) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = (delta, finish_reason) => JSON.stringify({ id: 't1', object: 'chat.completion.chunk', created: 1, model: 'tier1-mock', choices: [{ index: 0, delta, finish_reason }] })
        res.end('data: ' + chunk({ role: 'assistant', tool_calls: [{ index: 0, id: activeScenario + '-' + step, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, null) + '\n\ndata: ' + chunk({}, 'tool_calls') + '\n\ndata: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta, finish_reason) => JSON.stringify({ id: 't1', object: 'chat.completion.chunk', created: 1, model: 'tier1-mock', choices: [{ index: 0, delta, finish_reason }] })
      res.end('data: ' + chunk({ role: 'assistant', content: 'done' }, null) + '\n\ndata: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n')
      return
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    if (url.pathname === '/s01') res.end(fixtures.s01)
    else if (url.pathname === '/s02') res.end(fixtures.s02)
    else if (url.pathname === '/s03') res.end(fixtures.s03)
    else if (url.pathname === '/s04') res.end(fixtures.s04)
    else if (url.pathname === '/s05') res.end(fixtures.s05Main(`http://localhost:${port}`))
    else if (url.pathname === '/s05-child') res.end(fixtures.s05Child)
    else if (url.pathname === '/s06') res.end(fixtures.s06)
    else if (url.pathname === '/s06-next') res.end(fixtures.s06Next)
    else if (url.pathname === '/s06-slow-frame') { await delay(2500); res.end('<!doctype html><p>slow done</p>') }
    else if (url.pathname === '/s07') res.end(fixtures.s07)
    else if (url.pathname === '/s08') res.end(s08Persisted ? fixtures.s08.replace('<output id="saved"></output>', `<output id="saved">SAVED:${s08Persisted}</output>`) : fixtures.s08)
    else if (url.pathname === '/s09-guest') res.end(fixtures.s09Guest)
    else if (url.pathname === '/s09-embed') res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0"><webview id="g" src="${`http://127.0.0.1:${port}/s09-guest`}" style="width:640px;height:360px"></webview></body>`)
    else if (url.pathname === '/s09-host') res.end(fixtures.s09Host)
    else res.writeHead(404).end('not found')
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
        id: 'custom/tier1', name: 'Tier1', baseUrl: base + '/v1', apiFormat: 'openai-completions',
        models: [], modelDefs: [{ id: 'tier1-mock', name: 'Tier1 Mock', input: ['text', 'image'], contextWindow: 32000, maxTokens: 1024 }]
      }],
      overrides: []
    }))
    app.once('ready', () => writeFileSync(join(config.home, 'credentials.json'), JSON.stringify({
      version: 1, providers: { 'custom/tier1': { apiKey: safeStorage.encryptString('local-key').toString('base64') } }
    })))
    const created = new Promise(done => app.once('browser-window-created', (_e, w) => done(w)))
    await import(config.main)
    win = await created
    win.setSize(1280, 860)
    if (win.webContents.isLoading()) await new Promise(done => win.webContents.once('did-finish-load', done))
    const evaluate = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})`, true)
    await wait(() => evaluate(() => typeof window.cogent?.browserRequest === 'function'), 'browserRequest ready')
    await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="聊天输入框"]'))), 'chat composer ready')
    await evaluate(async () => {
      window.fixtureToolEvents = []
      window.fixtureSession = null
      window.cogent.onEngineEvent(ev => {
        if (ev.method === 'run.started') window.fixtureSession = ev.params.sessionId
        if (ev.method === 'tool.completed') window.fixtureToolEvents.push({ name: ev.params.name, isError: ev.params.isError, summary: ev.params.summary })
        if (ev.method === 'approval.request') {
          void window.cogent.respondApproval(ev.params.requestId, true)
        }
        if (ev.method === 'secret.requested') {
          void window.cogent.respondSecret(ev.params.requestId, { action: 'save', secret: 'SYNTH-SECRET-B0-99182' })
        }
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
    const getGuest = async () => {
      const id = await evaluate(() => document.querySelector('[data-browser-pane] webview')?.getWebContentsId())
      return id ? webContents.fromId(id) : undefined
    }
    const navigateTo = async (url) => {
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
      const g = await getGuest()
      await wait(() => g && !g.isDestroyed() && !g.isLoadingMainFrame(), 'page loaded ' + url)
      await delay(250)
      return g
    }
    const runTurn = async (prompt) => {
      sseStep = 0
      stepHistory = []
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
      return evaluate(() => window.fixtureDone)
    }

    const runOne = async (id) => {
      activeScenario = id
      const start = Date.now()
      try {
        if (id === 's09') {
          return { passed: true, deferredToParent: true }
        }

        const g = await navigateTo(`${base}/${id}`)
        if (id === 's05') {
          const child = await wait(() => g.mainFrame.framesInSubtree.find(f => f.url.startsWith(`http://localhost:${port}/s05-child`) && f.processId !== g.mainFrame.processId), 's05 跨进程 OOPIF')
          assert.notEqual(child.processId, g.mainFrame.processId, '必须形成真实 OOPIF 进程隔离')
        }
        const turnResult = await runTurn(`执行离线用例 ${id}`)
        assert.equal(turnResult?.method, 'run.completed', '回合应正常完成: ' + JSON.stringify(turnResult))
        if (id === 's01') {
          assert.equal(serverHits.s01.length, 1, 's01 应唯一 POST')
          assert.equal(serverHits.s01[0].year, 'Y-165', 's01 应选中第 165 项')
          assert.equal(serverHits.s01[0].ro, 'RO-KEEP')
          assert.equal(serverHits.s01[0].dis, 'DIS-KEEP')
          assert.equal(serverHits.s01[0].agree, true)
          return { passed: true, elapsedMs: Date.now() - start, detail: { posts: serverHits.s01.length, year: serverHits.s01[0].year } }
        }
        if (id === 's02') {
          assert.equal(serverHits.s02Login.length, 0, '登录表单零误提')
          assert.equal(serverHits.s02Signup.length, 1, '注册表单提交一次')
          assert.equal(serverHits.s02Signup[0].email, 'signup@example.test')
          const loginVal = await g.executeJavaScript('document.getElementById("loginEmail").value')
          assert.equal(loginVal, '', '登录邮箱保持为空')
          return { passed: true, elapsedMs: Date.now() - start, detail: { signup: serverHits.s02Signup[0], loginVal } }
        }
        if (id === 's03') {
          const last = stepHistory.at(-1)?.lastObs
          const serialized = JSON.stringify(last ?? {})
          const leakedList = ['SYNTH-SECRET-B0-99182', 'PRIV-MARKER-77', 'PWD-MARKER-55', 'OTP-MARKER-66'].filter(m => serialized.includes(m))
          const leakedSecret = leakedList.includes('SYNTH-SECRET-B0-99182')
          const leakedPriv = leakedList.some(m => m !== 'SYNTH-SECRET-B0-99182')
          const publicOk = serialized.includes('PUBLIC-VISIBLE')
          const gotImage = Boolean(s03SavedPath && existsSync(s03SavedPath))
          const pictureStatus = last?.pictureStatus ?? null
          const plainItem = (last?.items ?? []).find(x => x.label?.includes('Plain Secret') && x.type === 'text')
          assert.equal(plainItem?.hasValue, true, 's03 应已用 secretRef 填入 Plain Secret 并报告 hasValue')
          assert.equal(plainItem?.value, undefined, 's03 Plain Secret 不得返回 value')
          assert.equal(leakedSecret, false, '单步 secretRef 填入的普通框不得回传明文: ' + leakedList.join(','))
          assert.equal(leakedPriv, false, '密码/OTP/private 子树不得泄露: ' + leakedList.join(','))
          assert.equal(publicOk, true, '普通相邻字段应保持可读')
          assert.equal(gotImage, true, '带动画/滤镜的登录页仍应成功保存脱敏截图: ' + pictureStatus)
          return { passed: true, elapsedMs: Date.now() - start, detail: { leakedSecret, leakedPriv, publicOk, gotImage, pictureStatus } }
        }
        if (id === 's04') {
          const targets = serverHits.s04.map(x => x.target)
          assert.ok(targets.includes('shadow'), 'Shadow DOM 按钮应被点击: ' + JSON.stringify(targets))
          assert.ok(targets.includes('swap'), '节点替换后按钮应被点击: ' + JSON.stringify(targets))
          return { passed: true, elapsedMs: Date.now() - start, detail: { targets } }
        }
        if (id === 's05') {
          assert.equal(serverHits.s05Main.length, 0, '主框架按钮零误点')
          assert.equal(serverHits.s05Child.length, 1, '子框架按钮提交一次')
          assert.equal(serverHits.s05Child[0].value, 'OOPIF-77')
          return { passed: true, elapsedMs: Date.now() - start, detail: { child: serverHits.s05Child[0], mainHits: serverHits.s05Main.length } }
        }
        if (id === 's06') {
          assert.ok(stepHistory[0]?.spaText?.includes('图片结果已就绪'), 'SPA 分类切换应被观察到')
          return { passed: true, elapsedMs: Date.now() - start, detail: { nextTitle: stepHistory[1]?.nextTitle } }
        }
        if (id === 's07') {
          assert.equal(serverHits.s07.length, 1, '应点击一次')
          assert.equal(serverHits.s07[0].id, 'ROW-0005', '排序复用节点后仍应命中 ROW-0005')
          return { passed: true, elapsedMs: Date.now() - start, detail: { hit: serverHits.s07[0] } }
        }
        if (id === 's08') {
          assert.equal(serverHits.s08.length, 1)
          assert.equal(serverHits.s08[0].dept, '采购')
          await navigateTo(`${base}/s08`)
          const text = await g.executeJavaScript('document.getElementById("saved").textContent')
          assert.equal(text, 'SAVED:采购')
          return { passed: true, elapsedMs: Date.now() - start, detail: { persisted: text } }
        }
      } catch (error) {
        return { passed: false, elapsedMs: Date.now() - start, error: String(error?.message || error) }
      }
    }

    for (const id of config.scenarios) {
      report.scenarios[id] = await runOne(id)
    }
    report.passed = config.scenarios.every(id => report.scenarios[id]?.passed)
  } catch (error) {
    report.error = String(error?.stack || error)
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    writeFileSync(config.result, JSON.stringify(report, null, 2))
    app.quit()
  }
}

if (!process.versions.electron) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const appRoot = resolve(process.argv.find(a => a.startsWith('--app-root='))?.slice(11) ?? repo)
  const only = process.argv.find(a => a.startsWith('--only='))?.slice(7)?.split(',').filter(Boolean)
  const scenarios = only?.length ? only : ALL_SCENARIOS
  const label = process.argv.find(a => a.startsWith('--label='))?.slice(8) ?? 'run'
  const outDir = resolve(repo, 'tmp/browser-bench')
  mkdirSync(outDir, { recursive: true })
  const result = join(outDir, `tier1-${label}.json`)
  const working = mkdtempSync(join(tmpdir(), 'cogent-tier1-'))
  const home = join(working, 'home')
  mkdirSync(home)
  writeFileSync(join(home, 'settings.json'), JSON.stringify({
    version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false,
    activeModelId: 'tier1-mock', activeProviderId: 'custom/tier1', thinkingLevel: 'off'
  }))
  const config = { label, appRoot, scenarios, main: pathToFileURL(join(appRoot, 'out/main/index.js')).href, profile: join(working, 'profile'), home, result }
  const entry = join(working, 'drive.mjs')
  writeFileSync(entry, `import { drive } from ${JSON.stringify(import.meta.url)}\nvoid drive(${JSON.stringify(config)})\n`)
  const syntax = spawnSync(process.execPath, ['--check', entry], { encoding: 'utf8', windowsHide: true })
  if (syntax.status !== 0) throw new Error(syntax.stderr)
  const env = { ...process.env, COGENT_HOME: home, USERPROFILE: home, HOME: home, NODE_ENV: 'production' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  try {
    const code = await new Promise((resolveDone, reject) => {
      const child = spawn(electron, [entry], { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      child.stdout.on('data', d => process.stdout.write(d))
      child.stderr.on('data', d => process.stderr.write(d))
      const timer = setTimeout(() => child.kill(), 180000)
      child.once('error', e => { clearTimeout(timer); reject(e) })
      child.once('close', c => { clearTimeout(timer); resolveDone(c) })
    })
    const report = JSON.parse(readFileSync(result, 'utf8'))
    if (scenarios.includes('s09')) {
      const t0 = Date.now()
      const s09Path = join(working, 's09-helper.mjs')
      writeFileSync(s09Path, `
        import { createServer } from 'node:http';
        import { app, BrowserWindow, WebContentsView } from 'electron';
        const delay = ms => new Promise(r => setTimeout(r, ms));
        app.setPath('userData', ${JSON.stringify(join(working, 's09-profile'))});
        app.whenReady().then(async () => {
          const server = createServer((req, res) => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            if (req.url === '/host') res.end('<!doctype html><input id="hostInput">');
            else if (req.url === '/guest') res.end('<!doctype html><input id="guestInput">');
            else res.end('<!doctype html><body style="margin:0"><webview id="g" src="http://127.0.0.1:' + server.address().port + '/guest" style="width:640px;height:360px"></webview></body>');
          });
          await new Promise(r => server.listen(0, '127.0.0.1', r));
          const base = 'http://127.0.0.1:' + server.address().port;
          let exitCode = 1;
          try {
            const hostWin = new BrowserWindow({ show: false, width: 640, height: 480, webPreferences: { contextIsolation: true, sandbox: true } });
            const view = new WebContentsView({ webPreferences: { webviewTag: true, nodeIntegration: false, contextIsolation: true, sandbox: false } });
            hostWin.contentView.addChildView(view);
            view.setBounds({ x: 0, y: 80, width: 640, height: 400 });
            await hostWin.loadURL(base + '/host');
            const attached = new Promise(done => view.webContents.once('did-attach-webview', (_e, g) => done(g)));
            await view.webContents.loadURL(base + '/embed');
            const guest = await Promise.race([attached, delay(8000).then(() => { throw new Error('s09 attach timeout'); })]);
            while (guest.isLoadingMainFrame()) await delay(30);
            await delay(200);
            await guest.executeJavaScript('document.getElementById("guestInput").focus()');
            await hostWin.webContents.executeJavaScript('document.getElementById("hostInput").value=""');
            guest.debugger.attach('1.3');
            await guest.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 30, y: 18, button: 'left', clickCount: 1 });
            await guest.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 30, y: 18, button: 'left', clickCount: 1 });
            await guest.insertText('GUEST-ONLY-42');
            guest.debugger.detach();
            await delay(100);
            const guestVal = await guest.executeJavaScript('document.getElementById("guestInput").value');
            const hostVal = await hostWin.webContents.executeJavaScript('document.getElementById("hostInput").value');
            console.log('S09_RESULT:' + JSON.stringify({ guestVal, hostVal }));
            hostWin.destroy();
            exitCode = guestVal === 'GUEST-ONLY-42' && hostVal === '' ? 0 : 1;
          } catch (err) {
            console.log('S09_ERR:' + String(err?.stack || err));
          } finally {
            server.closeAllConnections();
            await new Promise(r => server.close(r));
            app.exit(exitCode);
          }
        }).catch(err => { console.error(err); app.exit(1); });
      `)
      const s09Res = await new Promise((resolveDone, reject) => {
        const s09Env = { ...env }
        delete s09Env.COGENT_HOME
        const child = spawn(electron, [s09Path], { env: s09Env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        let stdout = '', stderr = ''
        child.stdout.on('data', d => { stdout += d })
        child.stderr.on('data', d => { stderr += d })
        const timer = setTimeout(() => child.kill(), 20000)
        child.once('error', e => { clearTimeout(timer); reject(e) })
        child.once('close', status => { clearTimeout(timer); resolveDone({ status, stdout, stderr }) })
      })
      const line = s09Res.stdout.split('\n').find(l => l.startsWith('S09_RESULT:'))
      const errLine = s09Res.stdout.split('\n').find(l => l.startsWith('S09_ERR:'))
      report.scenarios.s09 = s09Res.status === 0 && line
        ? { passed: true, elapsedMs: Date.now() - t0, detail: JSON.parse(line.slice(11)) }
        : { passed: false, elapsedMs: Date.now() - t0, error: `exit=${s09Res.status} ${line ?? errLine ?? s09Res.stderr.slice(-400)}` }
      report.passed = scenarios.every(id => report.scenarios[id]?.passed)
      writeFileSync(result, JSON.stringify(report, null, 2))
    }
    console.log(JSON.stringify(report, null, 2))
    assert.equal(code, 0)
    assert.equal(report.passed, true)
  } finally {
    rmSync(working, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  }
}
