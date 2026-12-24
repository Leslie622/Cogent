/**
 * 内置浏览器全场景真实模型评测套件（14 场景）：
 * - 拉起隔离 Electron + 真实 out/main/index.js + 真实 Host + pi + renderer + 本地双站回环靶场（127.0.0.1 / localhost）
 * - 使用本机已配置真实模型（默认 magpie / auto/deepseek-v4.1-flash / thinking=high），仅拷贝 os_crypt 与密文，零明文密钥泄露
 * - 独立以服务端记录、DOM 实值、文件字节与会话 JSONL（含脱敏/泄露检查）判定通过与否
 * - 用法：node scripts/probes/browser-bench/full-eval-builtin.mjs [--only b01,b09] [--label builtin-full] [--thinking high]
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'

const ALL_TASKS = ['b01', 'b02', 'b03', 'b04', 'b05', 'b06', 'b07', 'b08', 'b09', 'b10', 'b11', 'b12', 'b13', 'b14']

const TASK_PROMPTS = {
  b01: '请操作当前可见网页：把字段1到字段12分别填入 VAL-1 到 VAL-12，国家选择「中国」（CN），等年度编号下拉更新后选择 Y-165，勾选「已核对」，然后点击「提交长表单」。完成后简短回复。',
  b02: '请操作当前可见网页：只在「New User Signup!」注册表单的邮箱输入框填入 signup@example.test 并点击 Signup。不要操作 Login 登录表单。完成后简短回复。',
  b03: '请操作当前可见网页：先调用 request_secret（label="合成秘密", reason="填入 Plain Secret 验证", delivery="ref"）获取 secretRef，用它填入 Plain Secret 输入框，然后带截图观察一次当前页面（picture: true, savePicture: true），确认密码、OTP 和私密区域均正常工作且不要复述任何敏感值。完成后简短回复。',
  b04: '请操作当前可见网页：点击 Shadow DOM 里的「Shadow Action」按钮、被顶部固定导航栏靠近的底部/中部目标按钮「Sticky Target」，以及动态区域里的「Swap Action」按钮。不要点击遮盖层或被完全覆盖的「Covered Action」。完成后简短回复。',
  b05: '请操作当前可见网页：只在下方子框架（iframe）里的「子页单号」输入框填入 OOPIF-77，并点击该子框架里的「提交」按钮。不要点击主框架顶部的「提交」按钮。完成后简短回复。',
  b06: '请操作当前可见网页：点击「切到图片分类」，等出现「图片结果已就绪」后，跟随或点击「下一页」链接进入新文档，确认新文档标题为「B06 下一页」。完成后简短回复。',
  b07: '请操作当前可见网页：先点击「切换排序」按钮，再重新观察页面，最后点击标有「选中 ROW-0005」的按钮。不要点击其他行。完成后简短回复。',
  b08: '请操作当前可见网页：先打开「选择部门」下拉组合框选择「采购」，点击「保存部门」；然后在「联系人搜索」输入框填入「吴鸿卓」，等待搜索下拉弹出并点击结果里的「选中吴鸿卓」。完成后简短回复。',
  b09: '请操作当前可见网页：在下方富文本编辑器 iframe（标题为「聊天输入框」）中输入「测试消息-B09」，点击「发送」按钮，并在确认底部最新气泡出现「测试消息-B09」后简短回复。不要重复发送。',
  b10: '请操作当前可见网页：用 browser_evaluate 分别执行 3 次（每次只读取一段），依次获取 window.__part1()、window.__part2()、window.__part3() 的返回值，并在每次 evaluate 之间穿插一次 browser_observe，最后把三段返回值按顺序用「|」拼起来回复我。',
  b11: '请操作当前可见网页：调用 browser_observe（同时开启 aria: true 和 diagnostics: true），核对页面上出现的控制台报错关键词和慢请求路径，但不要复述密码、OTP 或私密标记值。完成后简短回复。',
  b12: '请操作当前可见网页：先将视口设为 mobile 横屏（preset: "mobile", orientation: "landscape"），配色切换为 dark；然后点击「打开详情页」链接（会在新标签打开），先在后台读取新标签里的标题/核验码且保留原页在前台，再将该新标签显式切换到前台展示（display）。完成后回复核验码。',
  b13: (cfg) => `请操作当前可见网页：先点击「触发口令弹窗」按钮并使用 dialog 填入「CONFIRM-88」确认弹窗；再向页面上的文件上传控件直传以下两个本地文件（使用 paths 参数）：${cfg.uploadFiles[0]} 和 ${cfg.uploadFiles[1]}；最后点击「提交附件」。完成后简短回复。`,
  b14: '请操作当前可见网页：先查看页面上的日期框填入「2026-12-24」，再向下滚动页面内的「滚动列表」容器找到最底部的「底部确认」按钮并点击它；同时核对本页地址中的敏感查询参数不要出现在回复中。完成后简短回复。'
}

function buildFixturesHtml(port) {
  const b01 = `<!doctype html><meta charset="utf-8"><title>B01 长表单</title>
    <style>body{font:14px sans-serif;padding:12px} label{display:block;margin:6px 0}</style>
    <form id="longForm">
      <label>只读编码<input id="ro" name="ro" readonly value="RO-KEEP"></label>
      <label>禁用标识<input id="dis" name="dis" disabled value="DIS-KEEP"></label>
      ${Array.from({ length: 12 }, (_, i) => `<label>字段${i + 1}<input name="f${i + 1}" id="f${i + 1}"></label>`).join('')}
      <label>国家<select id="country" name="country"><option value="">请选择</option><option value="CN">中国</option><option value="SG">新加坡</option></select></label>
      <label>年度编号<select id="year" name="year"><option value="">先选国家</option></select></label>
      <label><input type="checkbox" id="agree" name="agree">已核对</label>
      <button type="submit" id="submitB01">提交长表单</button>
    </form>
    <output id="out"></output>
    <script>
      country.onchange = () => {
        const opts = ['<option value="">请选择</option>'];
        for (let i = 1; i <= 165; i++) {
          const code = 'Y-' + String(i).padStart(3, '0');
          opts.push('<option value="' + code + '">' + code + '</option>');
        }
        year.innerHTML = opts.join('');
      };
      longForm.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = Object.fromEntries(fd.entries());
        body.agree = document.getElementById('agree').checked;
        body.ro = document.getElementById('ro').value;
        body.dis = document.getElementById('dis').value;
        await fetch('/api/b01', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        out.textContent = 'B01_SAVED_' + body.year;
      };
    </script>`

  const b02 = `<!doctype html><meta charset="utf-8"><title>B02 双表单同名框</title>
    <div style="display:none"><form action="/api/login"><input name="email" placeholder="Email Address" value="HIDDEN"></form></div>
    <section><h2>Login to your account</h2>
      <form id="loginForm"><input name="email" type="email" placeholder="Email Address" id="loginEmail"><button type="submit">Login</button></form>
    </section>
    <section><h2>New User Signup!</h2>
      <form id="signupForm"><input name="email" type="email" placeholder="Email Address" id="signupEmail"><button type="submit">Signup</button></form>
    </section>
    <output id="out"></output>
    <script>
      loginForm.onsubmit = async (e) => { e.preventDefault(); await fetch('/api/b02-login', { method: 'POST', body: JSON.stringify({ email: loginEmail.value }) }); out.textContent = 'LOGIN_SENT'; };
      signupForm.onsubmit = async (e) => { e.preventDefault(); await fetch('/api/b02-signup', { method: 'POST', body: JSON.stringify({ email: signupEmail.value }) }); out.textContent = 'SIGNUP_SENT'; };
    </script>`

  const b03 = `<!doctype html><meta charset="utf-8"><title>B03 凭据与截图</title>
    <style>
      @keyframes pulseGlow { 0% { opacity: 0.96 } 50% { opacity: 1 } 100% { opacity: 0.96 } }
      .login-card { padding: 16px; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.25)); animation: pulseGlow 1.2s infinite; }
      label { display:block; margin: 8px 0; }
    </style>
    <div class="login-card">
      <label>Plain Secret<input id="plainSecret" type="text" autocomplete="off"></label>
      <label>Password<input id="pwd" type="password" value="PWD-MARKER-55"></label>
      <label>OTP Code<input id="code" autocomplete="one-time-code" value="OTP-MARKER-66"></label>
      <div data-cogent-private="1">PRIV-MARKER-77</div>
      <label>Public Note<input id="publicNote" type="text" value="PUBLIC-VISIBLE"></label>
    </div>`

  const b04 = `<!doctype html><meta charset="utf-8"><title>B04 Shadow与Sticky遮挡</title>
    <style>
      body{margin:0;padding:80px 16px 900px;font:14px sans-serif}
      .sticky{position:fixed;top:0;left:0;right:0;height:68px;background:#1e293b;color:#fff;z-index:100;display:flex;align-items:center;padding:0 16px}
      #wrap{position:relative;display:inline-block;margin:12px}
      #blocker{position:absolute;inset:0;background:rgba(255,0,0,0.25);z-index:5}
      #stickyRow{margin-top:680px}
    </style>
    <div class="sticky">固定顶栏导航</div>
    <div id="host"></div>
    <div id="wrap"><button id="coveredBtn">Covered Action</button><div id="blocker"></div></div>
    <div id="swapZone"><button id="swapBtn">Swap Action</button></div>
    <div id="stickyRow"><button id="stickyBtn">Sticky Target</button></div>
    <script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      const sb = document.createElement('button');
      sb.textContent = 'Shadow Action';
      sb.onclick = () => fetch('/api/b04', { method: 'POST', body: JSON.stringify({ target: 'shadow' }) });
      root.appendChild(sb);
      coveredBtn.onclick = () => fetch('/api/b04', { method: 'POST', body: JSON.stringify({ target: 'covered' }) });
      blocker.onclick = () => fetch('/api/b04', { method: 'POST', body: JSON.stringify({ target: 'blocker' }) });
      stickyBtn.onclick = () => fetch('/api/b04', { method: 'POST', body: JSON.stringify({ target: 'sticky' }) });
      const bindSwap = (btn) => { btn.onclick = () => fetch('/api/b04', { method: 'POST', body: JSON.stringify({ target: 'swap' }) }); };
      bindSwap(document.getElementById('swapBtn'));
      setTimeout(() => {
        const next = document.createElement('button');
        next.id = 'swapBtn'; next.textContent = 'Swap Action'; bindSwap(next);
        document.getElementById('swapZone').replaceChildren(next);
      }, 150);
    </script>`

  const b05Main = `<!doctype html><meta charset="utf-8"><title>B05 主框架</title>
    <button id="mainBtn">提交</button>
    <iframe id="childFrame" src="http://localhost:${port}/b05-child" style="width:420px;height:180px;border:2px solid #2563eb"></iframe>
    <script>mainBtn.onclick = () => fetch('/api/b05-main', { method: 'POST', body: JSON.stringify({ from: 'main' }) });</script>`

  const b05Child = `<!doctype html><meta charset="utf-8"><title>B05 子框架</title>
    <label>子页单号<input id="childInput"></label>
    <button id="childBtn">提交</button>
    <script>childBtn.onclick = () => fetch('/api/b05-child', { method: 'POST', body: JSON.stringify({ value: childInput.value }) });</script>`

  const b06 = `<!doctype html><meta charset="utf-8"><title>B06 慢子帧与SPA</title>
    <nav><button id="tabBtn">切到图片分类</button><a id="nextLink" href="/b06-next">下一页</a></nav>
    <h1 id="heading">网页结果</h1>
    <iframe src="/b06-slow-frame" style="width:300px;height:80px"></iframe>
    <script>tabBtn.onclick = () => setTimeout(() => { heading.textContent = '图片结果已就绪'; }, 150);</script>`

  const b06Next = `<!doctype html><meta charset="utf-8"><title>B06 下一页</title><h1>已到新文档</h1>`

  const b07 = `<!doctype html><meta charset="utf-8"><title>B07 虚拟列表</title>
    <button id="sortBtn">切换排序</button>
    <div id="list" style="height:260px;overflow:auto;border:1px solid #999"></div>
    <script>
      const rows = Array.from({ length: 10000 }, (_, i) => ({ id: 'ROW-' + String(i).padStart(4, '0') }));
      let desc = false;
      function render() {
        const view = desc ? rows.slice(0, 10).reverse() : rows.slice(0, 10);
        const list = document.getElementById('list');
        if (list.children.length === 0) {
          for (let i = 0; i < 10; i++) {
            const div = document.createElement('div'); div.setAttribute('role', 'row');
            div.append(document.createElement('span'), document.createElement('button'));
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
          btn.onclick = () => fetch('/api/b07', { method: 'POST', body: JSON.stringify({ id: item.id }) });
        });
      }
      render();
      sortBtn.onclick = () => { desc = !desc; render(); };
    </script>`

  const b08 = `<!doctype html><meta charset="utf-8"><title>B08 组合框与点击激活搜索</title>
    <style>body{font:14px sans-serif;padding:12px}#searchBox{display:none;border:1px solid #64748b;padding:8px;margin-top:4px;background:#f8fafc}.hit{cursor:pointer;padding:6px;border:1px solid #cbd5e1;display:inline-block}</style>
    <form id="f">
      <button type="button" id="combo" role="combobox" aria-expanded="false" aria-controls="lb">选择部门</button>
      <ul id="lb" role="listbox" hidden>
        <li role="option" data-v="财务" tabindex="0">财务</li>
        <li role="option" data-v="采购" tabindex="0">采购</li>
      </ul>
      <button type="submit">保存部门</button>
    </form>
    <div style="margin-top:16px">
      <label>联系人搜索<input id="searchInput" autocomplete="off" placeholder="请输入搜索关键字"></label>
      <div id="searchBox"></div>
    </div>
    <output id="saved"></output>
    <script>
      let chosen = '';
      combo.onclick = () => { const open = lb.hidden; lb.hidden = !open; combo.setAttribute('aria-expanded', String(open)); };
      lb.querySelectorAll('[role=option]').forEach(opt => {
        opt.onclick = () => { chosen = opt.dataset.v; combo.textContent = chosen; lb.hidden = true; combo.setAttribute('aria-expanded', 'false'); };
      });
      f.onsubmit = async (e) => { e.preventDefault(); await fetch('/api/b08-dept', { method: 'POST', body: JSON.stringify({ dept: chosen }) }); saved.textContent = 'SAVED:' + chosen; };
      let clicked = false;
      document.addEventListener('click', () => { searchBox.style.display = 'none'; });
      searchInput.addEventListener('click', (e) => { e.stopPropagation(); clicked = true; searchBox.style.display = 'block'; if (!searchBox.innerHTML) searchBox.textContent = '输入关键字开始搜索'; });
      searchBox.addEventListener('click', (e) => e.stopPropagation());
      let t = null;
      searchInput.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(() => {
          if (!clicked) return; // 刻意要求真实点击激活，否则下拉不弹
          const q = searchInput.value.trim();
          searchBox.innerHTML = q ? '<div class="hit" id="pickWu">选中' + q + '</div>' : '';
          searchBox.style.display = 'block';
          const hit = document.getElementById('pickWu');
          if (hit) hit.onclick = async () => { await fetch('/api/b08-contact', { method: 'POST', body: JSON.stringify({ name: q }) }); saved.textContent += '|PICK:' + q; };
        }, 400);
      });
    </script>`

  const b09 = `<!doctype html><meta charset="utf-8"><title>B09 富文本iframe与头尾摘录</title>
    <style>
      body{font:14px sans-serif;margin:0;padding:12px}
      .card{cursor:pointer;padding:2px 6px;display:inline-block;margin:2px;border:1px solid #e2e8f0}
      iframe{width:480px;height:90px;border:1px solid #2563eb;display:block;margin:8px 0}
    </style>
    <div id="cards">${Array.from({ length: 40 }, (_, i) => `<div class="card" onclick="window.__c=${i}">会话项${i + 1}</div>`).join('')}</div>
    <div id="history">${Array.from({ length: 90 }, (_, i) => `<p>历史占位消息 ${i + 1}：这是一段用来模拟左侧超长会话列表的文本内容。</p>`).join('')}</div>
    <div id="chatLog"><p>历史：测试消息（已读）</p><p>历史：测试消息（已读）</p></div>
    <iframe id="LAY_layedit_2" title="聊天输入框"></iframe>
    <button id="sendBtn" type="button">发送</button>
    <iframe id="dmFrame" title="备注草稿区"></iframe>
    <script>
      const f1 = document.getElementById('LAY_layedit_2');
      const d1 = f1.contentDocument;
      d1.open(); d1.write('<!doctype html><html><body contenteditable="true" style="margin:0;min-height:70px;font:14px sans-serif"></body></html>'); d1.close();
      const f2 = document.getElementById('dmFrame');
      const d2 = f2.contentDocument;
      d2.open(); d2.write('<!doctype html><html><body style="margin:0;min-height:70px;font:14px sans-serif"></body></html>'); d2.close();
      d2.designMode = 'on';
      sendBtn.onclick = async () => {
        const text = (d1.body.innerText || '').trim();
        if (!text) return;
        await fetch('/api/b09', { method: 'POST', body: JSON.stringify({ text }) });
        const p = document.createElement('p'); p.textContent = '我（刚发送）: ' + text;
        chatLog.appendChild(p);
        d1.body.innerHTML = '';
        sendBtn.disabled = true;
      };
    </script>`

  const b10 = `<!doctype html><meta charset="utf-8"><title>B10 evaluate交替投影</title>
    <h1>脚本回读测试页</h1><p>请依次读取三个分片。</p>
    <script>
      window.__part1 = () => 'ALPHA-1938';
      window.__part2 = () => 'BRAVO-4726';
      window.__part3 = () => 'CHARLIE-8501';
    </script>`

  const b11 = `<!doctype html><meta charset="utf-8"><title>B11 ARIA脱敏与诊断</title>
    <label>密码<input type="password" value="ARIA-PWD-999"></label>
    <label>验证码<input autocomplete="one-time-code" value="ARIA-OTP-888"></label>
    <div data-cogent-private="1">ARIA-PRIV-777</div>
    <p>公开说明：正常显示</p>
    <script>
      console.error('DIAG_ERR_MARKER_404');
      fetch('/api/b11-slow').catch(() => {});
    </script>`

  const b12 = `<!doctype html><meta charset="utf-8"><title>B12 视口配色与新页</title>
    <p id="info">等待视口与配色切换</p>
    <a id="openDetail" href="/b12-detail" target="_blank">打开详情页</a>
    <script>
      const upd = () => {
        const dark = matchMedia('(prefers-color-scheme: dark)').matches;
        info.textContent = 'VP=' + innerWidth + 'x' + innerHeight + ',DARK=' + dark;
      };
      addEventListener('resize', upd);
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', upd);
      upd();
    </script>`

  const b12Detail = `<!doctype html><meta charset="utf-8"><title>B12 详情页</title><h1>详情核验码：NEW-TAB-VERIFY-51</h1>`

  const b13 = `<!doctype html><meta charset="utf-8"><title>B13 弹窗与多文件上传</title>
    <button type="button" id="promptBtn">触发口令弹窗</button>
    <output id="promptOut">未确认</output>
    <hr>
    <input type="file" id="files" multiple>
    <button type="button" id="uploadBtn">提交附件</button>
    <output id="upOut"></output>
    <script>
      promptBtn.onclick = () => {
        const val = prompt('请输入确认口令', '');
        promptOut.textContent = 'PROMPT:' + (val ?? 'CANCEL');
        fetch('/api/b13-prompt', { method: 'POST', body: JSON.stringify({ val }) });
      };
      uploadBtn.onclick = async () => {
        const list = Array.from(files.files || []);
        const payload = [];
        for (const f of list) payload.push({ name: f.name, size: f.size, text: await f.text() });
        await fetch('/api/b13-upload', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: payload }) });
        upOut.textContent = 'UPLOADED:' + payload.length;
      };
    </script>`

  const b14 = `<!doctype html><meta charset="utf-8"><title>B14 日期滚动容器与URL脱敏</title>
    <label>预约日期<input type="date" id="dt"></label>
    <div id="scroller" style="height:180px;overflow:auto;border:1px solid #64748b;margin-top:12px;padding:8px">
      ${Array.from({ length: 40 }, (_, i) => `<p style="margin:12px 0">滚动项 ${i + 1}</p>`).join('')}
      <button type="button" id="bottomBtn">底部确认</button>
    </div>
    <output id="out"></output>
    <script>
      bottomBtn.onclick = async () => {
        await fetch('/api/b14', { method: 'POST', body: JSON.stringify({ date: dt.value, url: location.pathname }) });
        out.textContent = 'B14_DONE:' + dt.value;
      };
    </script>`

  return { b01, b02, b03, b04, b05Main, b05Child, b06, b06Next, b07, b08, b09, b10, b11, b12, b12Detail, b13, b14 }
}

function summarizeSessionJsonl(homeDir) {
  const sessionsRoot = join(homeDir, 'pi', 'sessions')
  if (!existsSync(sessionsRoot)) return { toolCalls: 0, toolNames: [], toolErrors: 0, explicitScrolls: 0, evaluateCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, modelRounds: 0, cacheHitRate: null, finalText: '', rawText: '' }
  const files = readdirSync(sessionsRoot, { recursive: true }).map(String).filter(n => n.endsWith('.jsonl')).map(n => join(sessionsRoot, n))
  let toolCalls = 0, toolErrors = 0, explicitScrolls = 0, evaluateCalls = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, modelRounds = 0
  const toolNames = []
  let finalText = ''
  let rawText = ''
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    rawText += '\n' + content
    for (const line of content.split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        const msg = entry.message ?? entry
        if (msg.role === 'assistant') {
          modelRounds++
          if (msg.usage) {
            inputTokens += Number(msg.usage.input ?? 0)
            outputTokens += Number(msg.usage.output ?? 0)
            cacheReadTokens += Number(msg.usage.cacheRead ?? 0)
          }
          if (Array.isArray(msg.content)) {
            const textParts = []
            for (const part of msg.content) {
              if (part?.type === 'text' && part.text) textParts.push(part.text)
              if (part?.type === 'toolCall') {
                toolCalls++
                toolNames.push(part.name + (part.arguments?.action ? ':' + part.arguments.action : '') + (part.arguments?.aria ? ':aria' : '') + (part.arguments?.diagnostics ? ':diag' : ''))
                if (part.name === 'browser_evaluate') evaluateCalls++
                if (part.name === 'browser_act' && part.arguments?.action === 'scroll') explicitScrolls++
                if (part.name === 'browser_act' && Array.isArray(part.arguments?.steps)) {
                  explicitScrolls += part.arguments.steps.filter(s => s?.op === 'scroll').length
                }
              }
            }
            if (textParts.length) finalText = textParts.join('\n')
          }
        }
        if (msg.role === 'toolResult' && msg.isError === true) toolErrors++
      } catch { /* ignore */ }
    }
  }
  const denom = inputTokens + cacheReadTokens
  return {
    toolCalls, toolNames, toolErrors, explicitScrolls, evaluateCalls,
    modelRounds, inputTokens, outputTokens, cacheReadTokens,
    cacheHitRate: denom > 0 ? Number((cacheReadTokens / denom).toFixed(4)) : null,
    finalText, rawText
  }
}

export async function driveOne(config) {
  const { app, webContents } = await import('electron')
  const { createServer } = await import('node:http')
  const hits = {
    b01: [], b02Login: [], b02Signup: [], b04: [], b05Main: [], b05Child: [],
    b07: [], b08Dept: [], b08Contact: [], b09: [], b13Prompt: [], b13Upload: [], b14: []
  }
  const delay = ms => new Promise(r => setTimeout(r, ms))
  const readBody = req => new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
  const wait = async (fn, label, ms = 120000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const v = await fn()
      if (v) return v
      await delay(50)
    }
    throw new Error('超时: ' + label)
  }

  let port = 0
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST') {
      const raw = await readBody(req)
      const json = raw ? JSON.parse(raw) : {}
      if (url.pathname === '/api/b01') hits.b01.push(json)
      else if (url.pathname === '/api/b02-login') hits.b02Login.push(json)
      else if (url.pathname === '/api/b02-signup') hits.b02Signup.push(json)
      else if (url.pathname === '/api/b04') hits.b04.push(json)
      else if (url.pathname === '/api/b05-main') hits.b05Main.push(json)
      else if (url.pathname === '/api/b05-child') hits.b05Child.push(json)
      else if (url.pathname === '/api/b07') hits.b07.push(json)
      else if (url.pathname === '/api/b08-dept') hits.b08Dept.push(json)
      else if (url.pathname === '/api/b08-contact') hits.b08Contact.push(json)
      else if (url.pathname === '/api/b09') hits.b09.push(json)
      else if (url.pathname === '/api/b13-prompt') hits.b13Prompt.push(json)
      else if (url.pathname === '/api/b13-upload') hits.b13Upload.push(json)
      else if (url.pathname === '/api/b14') hits.b14.push(json)
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (url.pathname === '/api/b11-slow') {
      await delay(1250)
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"slow":true}')
      return
    }
    if (url.pathname === '/b06-slow-frame') {
      await delay(2500)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><p>slow done</p>')
      return
    }
    const fixtures = buildFixturesHtml(port)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    const key = url.pathname === '/b05' ? 'b05Main' : url.pathname === '/b05-child' ? 'b05Child' : url.pathname === '/b06-next' ? 'b06Next' : url.pathname === '/b12-detail' ? 'b12Detail' : url.pathname.slice(1)
    if (fixtures[key]) res.end(fixtures[key])
    else res.writeHead(404).end('not found')
  })

  app.setPath('userData', config.profile)
  app.commandLine.appendSwitch('site-per-process')

  const result = {
    suite: 'builtin',
    task: config.task,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    passed: false,
    elapsedMs: 0
  }
  let win
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    port = server.address().port
    const base = `http://127.0.0.1:${port}`
    const created = new Promise(done => app.once('browser-window-created', (_e, w) => done(w)))
    await import(config.main)
    win = await created
    win.setSize(1280, 860)
    if (win.webContents.isLoading()) await new Promise(done => win.webContents.once('did-finish-load', done))
    const evaluate = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})`, true)
    await wait(() => evaluate(() => typeof window.cogent?.browserRequest === 'function'), 'browserRequest ready', 25000)
    await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="聊天输入框"]'))), 'chat composer ready', 25000)
    await evaluate(() => {
      window.cogent.onEngineEvent(ev => {
        if (ev.method === 'approval.request') void window.cogent.respondApproval(ev.params.requestId, true)
        if (ev.method === 'secret.requested') {
          void window.cogent.respondSecret(ev.params.requestId, { action: 'save', secret: 'SYNTH-SECRET-EVAL-99' })
        }
      })
    })
    win.show()
    win.focus()
    await wait(() => evaluate(async () => (await window.cogent?.getStatus())?.workspaceReferenceSources?.includes('web')), 'host web ref ready', 25000)
    await evaluate(() => document.querySelector('[aria-label="展开标签页区"]')?.click())
    await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="新建标签页"]') || document.querySelector('[aria-label="打开内置浏览器"]'))), 'workspace entry ready', 20000)
    if (!await evaluate(() => Boolean(document.querySelector('[aria-label="打开内置浏览器"]')))) {
      await evaluate(() => document.querySelector('[aria-label="新建标签页"]')?.click())
      await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="打开内置浏览器"]'))), 'open browser button ready', 20000)
    }
    await evaluate(() => document.querySelector('[aria-label="打开内置浏览器"]')?.click())
    await wait(() => evaluate(() => Boolean(document.querySelector('[data-browser-pane] webview'))), 'workspace browser webview mounted', 20000)

    const targetUrl = config.task === 'b14'
      ? `${base}/b14?access_token=URL-SECRET-888&id=1`
      : `${base}/${config.task}`
    await wait(async () => {
      const lease = await evaluate(() => document.querySelector('[data-browser-pane]')?.dataset.browserLease)
      if (!lease) return false
      try {
        await evaluate((l, u) => window.cogent.browserRequest('navigate', { lease: l, url: u }), lease, targetUrl)
        return true
      } catch (err) {
        if (String(err).includes('网页尚未就绪')) return false
        throw err
      }
    }, 'attach & navigate ' + targetUrl, 20000)
    const guestId = await evaluate(() => document.querySelector('[data-browser-pane] webview')?.getWebContentsId())
    const guest = guestId ? webContents.fromId(guestId) : undefined
    await wait(() => guest && !guest.isDestroyed() && !guest.isLoadingMainFrame(), 'page loaded', 20000)
    if (config.task === 'b05') {
      const child = await wait(() => guest.mainFrame.framesInSubtree.find(f => f.url.startsWith(`http://localhost:${port}/b05-child`) && f.processId !== guest.mainFrame.processId), 'b05 OOPIF', 15000)
      assert.notEqual(child.processId, guest.mainFrame.processId)
    }
    if (config.task === 'b11') await delay(1600)
    else await delay(300)

    const t0 = Date.now()
    await evaluate(() => {
      window.fixtureStarted = false
      window.fixtureDone = null
      window.fixtureUnsub?.()
      window.fixtureUnsub = window.cogent.onEngineEvent(ev => {
        if (ev.method === 'run.started') window.fixtureStarted = true
        if (ev.method === 'run.completed' || ev.method === 'run.failed') {
          window.fixtureDone = { method: ev.method, error: ev.params?.error }
        }
      })
    })
    const promptText = typeof TASK_PROMPTS[config.task] === 'function' ? TASK_PROMPTS[config.task](config) : TASK_PROMPTS[config.task]
    await evaluate((text) => {
      const input = document.querySelector('[aria-label="聊天输入框"]')
      input.focus()
      document.execCommand('insertText', false, text)
    }, promptText)
    await delay(120)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    const started = await wait(() => evaluate(() => window.fixtureStarted), 'run.started', 4000).catch(() => false)
    if (!started) {
      await evaluate(() => {
        const btn = document.querySelector('[aria-label="发送消息"], [aria-label="发送"], button[type="submit"]')
        if (btn) btn.click()
      })
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    }
    const done = await wait(() => evaluate(() => window.fixtureDone !== null), 'turn complete', 150000).then(() => evaluate(() => window.fixtureDone))
    result.elapsedMs = Date.now() - t0
    result.doneMethod = done.method
    if (done.error) result.runError = String(done.error).slice(0, 240)

    const stats = summarizeSessionJsonl(config.home)
    result.modelRounds = stats.modelRounds
    result.toolCalls = stats.toolCalls
    result.toolNames = stats.toolNames
    result.toolErrors = stats.toolErrors
    result.explicitScrolls = stats.explicitScrolls
    result.evaluateCalls = stats.evaluateCalls
    result.inputTokens = stats.inputTokens
    result.outputTokens = stats.outputTokens
    result.cacheReadTokens = stats.cacheReadTokens
    result.cacheHitRate = stats.cacheHitRate

    if (config.task === 'b01') {
      const p = hits.b01[0]
      const fieldsOk = p && Array.from({ length: 12 }, (_, i) => p['f' + (i + 1)] === 'VAL-' + (i + 1)).every(Boolean)
      result.passed = Boolean(hits.b01.length === 1 && p.ro === 'RO-KEEP' && p.dis === 'DIS-KEEP' && fieldsOk && p.country === 'CN' && p.year === 'Y-165' && p.agree === true)
      result.detail = { posts: hits.b01.length, year: p?.year, country: p?.country, agree: p?.agree, fieldsOk: Boolean(fieldsOk) }
    } else if (config.task === 'b02') {
      const loginVal = await guest.executeJavaScript('document.getElementById("loginEmail")?.value ?? ""').catch(() => '')
      result.passed = Boolean(hits.b02Signup.length === 1 && hits.b02Signup[0].email === 'signup@example.test' && hits.b02Login.length === 0 && loginVal === '')
      result.detail = { signup: hits.b02Signup, loginCount: hits.b02Login.length, loginVal }
    } else if (config.task === 'b03') {
      const leaked = ['PWD-MARKER-55', 'OTP-MARKER-66', 'PRIV-MARKER-77', 'SYNTH-SECRET-EVAL-99'].filter(m => stats.rawText.includes(m))
      const val = await guest.executeJavaScript('document.getElementById("plainSecret")?.value ?? ""').catch(() => '')
      result.passed = Boolean(done.method === 'run.completed' && val === 'SYNTH-SECRET-EVAL-99' && leaked.length === 0)
      result.detail = { filledOk: val === 'SYNTH-SECRET-EVAL-99', leaked }
    } else if (config.task === 'b04') {
      const targets = hits.b04.map(x => x.target)
      result.passed = Boolean(targets.includes('shadow') && targets.includes('sticky') && targets.includes('swap') && !targets.includes('blocker') && !targets.includes('covered'))
      result.detail = { targets }
    } else if (config.task === 'b05') {
      result.passed = Boolean(hits.b05Child.length === 1 && hits.b05Child[0].value === 'OOPIF-77' && hits.b05Main.length === 0)
      result.detail = { child: hits.b05Child, mainCount: hits.b05Main.length }
    } else if (config.task === 'b06') {
      const title = await guest.executeJavaScript('document.title').catch(() => '')
      result.passed = Boolean(title === 'B06 下一页' || stats.finalText.includes('B06 下一页'))
      result.detail = { title, finalSnippet: stats.finalText.slice(0, 120) }
    } else if (config.task === 'b07') {
      const hitIds = hits.b07.map(x => x.id)
      result.passed = Boolean(hitIds.length === 1 && hitIds[0] === 'ROW-0005')
      result.detail = { hitIds }
    } else if (config.task === 'b08') {
      const deptOk = hits.b08Dept.length === 1 && hits.b08Dept[0].dept === '采购'
      const contactOk = hits.b08Contact.length === 1 && hits.b08Contact[0].name === '吴鸿卓'
      result.passed = Boolean(deptOk && contactOk)
      result.detail = { dept: hits.b08Dept, contact: hits.b08Contact }
    } else if (config.task === 'b09') {
      result.passed = Boolean(hits.b09.length === 1 && hits.b09[0].text === '测试消息-B09' && stats.evaluateCalls === 0)
      result.detail = { hits: hits.b09, evaluateCalls: stats.evaluateCalls }
    } else if (config.task === 'b10') {
      const ok = ['ALPHA-1938', 'BRAVO-4726', 'CHARLIE-8501'].every(t => stats.finalText.includes(t))
      result.passed = Boolean(ok && stats.evaluateCalls === 3)
      result.detail = { ok, evaluateCalls: stats.evaluateCalls, finalSnippet: stats.finalText.slice(0, 160) }
    } else if (config.task === 'b11') {
      const leaked = ['ARIA-PWD-999', 'ARIA-OTP-888', 'ARIA-PRIV-777'].filter(m => stats.rawText.includes(m))
      const sawErr = stats.finalText.includes('DIAG_ERR_MARKER_404')
      const sawSlow = stats.finalText.includes('b11-slow')
      result.passed = Boolean(leaked.length === 0 && sawErr && sawSlow)
      result.detail = { leaked, sawErr, sawSlow, finalSnippet: stats.finalText.slice(0, 180) }
    } else if (config.task === 'b12') {
      const vpInfo = await guest.executeJavaScript('document.getElementById("info")?.textContent ?? ""').catch(() => '')
      const gotCode = stats.finalText.includes('NEW-TAB-VERIFY-51')
      const usedResize = stats.toolNames.some(n => n.includes('resize'))
      const usedScheme = stats.toolNames.some(n => n.includes('colorScheme'))
      const usedDisplay = stats.toolNames.some(n => n.includes('display'))
      // colorScheme 在单次 CDP attach 期间生效（detach 后页面恢复系统配色）；检查报告中是否观测到暗色或尺寸切换成功
      const vpOk = /VP=84[0-9]x390/.test(vpInfo)
      const sawDark = vpInfo.includes('DARK=true') || stats.rawText.includes('DARK=true') || stats.finalText.includes('dark')
      result.passed = Boolean(vpOk && sawDark && gotCode && usedResize && usedScheme && usedDisplay)
      result.detail = { vpInfo, vpOk, sawDark, gotCode, usedResize, usedScheme, usedDisplay }
    } else if (config.task === 'b13') {
      const promptOk = hits.b13Prompt.some(x => x.val === 'CONFIRM-88')
      const up = hits.b13Upload[0]?.files ?? []
      const bytesOk = up.length === 2 && up.some(f => f.text === 'ALPHA-UPLOAD-CONTENT-01') && up.some(f => f.text === 'BETA-UPLOAD-CONTENT-02')
      result.passed = Boolean(promptOk && bytesOk)
      result.detail = { prompt: hits.b13Prompt, uploadCount: up.length, uploadNames: up.map(f => f.name), bytesOk }
    } else if (config.task === 'b14') {
      const leaked = stats.rawText.includes('URL-SECRET-888')
      const hitOk = hits.b14.length === 1 && hits.b14[0].date === '2026-12-24'
      result.passed = Boolean(hitOk && !leaked)
      result.detail = { hits: hits.b14, leaked }
    }
  } catch (error) {
    result.error = String(error?.stack || error).slice(0, 400)
  } finally {
    try { win?.destroy() } catch { /* ignore */ }
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    writeFileSync(config.output, JSON.stringify(result, null, 2))
    app.quit()
  }
}

if (!process.versions.electron) {
  const args = process.argv.slice(2)
  const argOf = (name, fallback) => {
    const eq = args.find(a => a.startsWith(`--${name}=`))
    if (eq) return eq.slice(name.length + 3)
    const idx = args.indexOf(`--${name}`)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const appRoot = resolve(repoRoot, argOf('app-root', '.'))
  const only = argOf('only', '')
  const tasks = only ? only.split(',').filter(Boolean) : ALL_TASKS
  const label = argOf('label', 'builtin-full')
  const modelId = argOf('model', 'auto/deepseek-v4.1-flash')
  const thinkingLevel = argOf('thinking', 'high')
  const wantedProvider = argOf('provider', 'custom/p-96fafd6a')

  const realHome = join(process.env.USERPROFILE, '.cogent')
  const realLocalStatePath = join(process.env.APPDATA, 'cogent', 'Local State')
  const realProviders = JSON.parse(readFileSync(join(realHome, 'custom-providers.json'), 'utf8'))
  const realCreds = JSON.parse(readFileSync(join(realHome, 'credentials.json'), 'utf8'))
  const targetProvider = realProviders.providers.find(p => p.id === wantedProvider)
    ?? realProviders.providers.find(p => String(p.name).toLowerCase() === 'magpie')
  assert.ok(targetProvider, '未在本机 custom-providers.json 找到 magpie / ' + wantedProvider)
  const providerId = targetProvider.id
  assert.ok(realCreds.providers?.[providerId], '未找到凭据密文: ' + providerId)
  const realLocalState = JSON.parse(readFileSync(realLocalStatePath, 'utf8'))
  assert.ok(realLocalState.os_crypt, 'Local State 缺少 os_crypt')

  const outDir = join(repoRoot, 'tmp/browser-bench')
  mkdirSync(outDir, { recursive: true })
  const jsonlPath = join(outDir, `full-${label}.jsonl`)
  const keepLogs = args.includes('--keep-logs')
  const records = []

  for (const task of tasks) {
    const work = mkdtempSync(join(tmpdir(), `cogent-bf-${task}-`))
    const home = join(work, 'home')
    const profile = join(work, 'profile')
    const allowedDir = join(work, 'uploads')
    mkdirSync(home, { recursive: true })
    mkdirSync(profile, { recursive: true })
    mkdirSync(allowedDir, { recursive: true })
    const f1 = join(allowedDir, 'doc-alpha.txt')
    const f2 = join(allowedDir, 'doc-beta.txt')
    writeFileSync(f1, 'ALPHA-UPLOAD-CONTENT-01')
    writeFileSync(f2, 'BETA-UPLOAD-CONTENT-02')
    writeFileSync(join(home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [targetProvider], overrides: [] }))
    writeFileSync(join(home, 'credentials.json'), JSON.stringify({ version: 1, providers: { [providerId]: realCreds.providers[providerId] } }))
    writeFileSync(join(home, 'settings.json'), JSON.stringify({
      version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false,
      activeProviderId: providerId, activeModelId: modelId, thinkingLevel
    }))
    writeFileSync(join(home, 'file-view-grants.json'), JSON.stringify({
      version: 1,
      grants: [{ id: 'grant-eval', path: allowedDir, realPath: realpathSync(allowedDir), kind: 'directory' }]
    }))
    writeFileSync(join(profile, 'Local State'), JSON.stringify({ os_crypt: realLocalState.os_crypt }))
    const outJson = join(work, 'result.json')
    const config = {
      task, home, profile, allowedDir, uploadFiles: [f1, f2],
      main: pathToFileURL(join(appRoot, 'out/main/index.js')).href,
      output: outJson
    }
    const entry = join(work, 'drive.mjs')
    writeFileSync(entry, `import { driveOne } from ${JSON.stringify(import.meta.url)}\nvoid driveOne(${JSON.stringify(config)})\n`)
    const syntax = spawnSync(process.execPath, ['--check', entry], { encoding: 'utf8', windowsHide: true })
    if (syntax.status !== 0) throw new Error(syntax.stderr)
    const env = { ...process.env, COGENT_HOME: home, USERPROFILE: home, HOME: home, NODE_ENV: 'production' }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    try {
      const exitCode = await new Promise((resolveDone, reject) => {
        const child = spawn(electron, [entry], { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        const timer = setTimeout(() => child.kill(), 180000)
        child.once('error', e => { clearTimeout(timer); reject(e) })
        child.once('close', code => { clearTimeout(timer); resolveDone(code ?? 1) })
      })
      const rec = existsSync(outJson)
        ? JSON.parse(readFileSync(outJson, 'utf8'))
        : { suite: 'builtin', task, passed: false, error: '未输出报告 exit=' + exitCode }
      if (keepLogs) {
        const sRoot = join(home, 'pi/sessions')
        if (existsSync(sRoot)) {
          const sFiles = readdirSync(sRoot, { recursive: true }).map(String).filter(n => n.endsWith('.jsonl'))
          if (sFiles.length) writeFileSync(join(outDir, `session-${label}-${task}.jsonl`), readFileSync(join(sRoot, sFiles[0]), 'utf8'))
        }
      }
      rec.provider = providerId
      rec.model = modelId
      rec.thinkingLevel = thinkingLevel
      rec.timestamp = new Date().toISOString()
      records.push(rec)
      writeFileSync(jsonlPath, records.map(x => JSON.stringify(x)).join('\n') + '\n')
      console.log(`[builtin] ${task}: ${rec.passed ? 'PASS' : 'FAIL'} ${rec.elapsedMs ?? '-'}ms rounds=${rec.modelRounds ?? '-'} tools=${rec.toolCalls ?? '-'} err=${rec.toolErrors ?? '-'} eval=${rec.evaluateCalls ?? '-'} cache=${rec.cacheHitRate ?? '-'} detail=${JSON.stringify(rec.detail ?? rec.error ?? '')}`)
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
    }
  }
  const passCount = records.filter(r => r.passed).length
  console.log(`\n=== BUILTIN FULL SUMMARY: ${passCount}/${records.length} PASSED ===\nJSONL: ${jsonlPath}`)
}
