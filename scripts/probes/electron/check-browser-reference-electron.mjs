/** P3/P4 真壳验收。网页为回环夹具，默认使用固定 SSE，真实模型对照复用指定的已有配置。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'

export async function drive(config) {
  const { app, webContents, safeStorage, nativeImage, dialog } = await import('electron')
  const { createServer } = await import('node:http')
  const report = { electron: process.versions.electron, chromium: process.versions.chrome, scale: config.scale, checks: [], passed: false }
  let scope = 'BX-104'
  let variant = 'normal'
  let restarted = false
  let settling = false
  const initialCss = '#save{background:#1aaf47}'
  const finalCss = '#save{background:#2563eb}'
  let popup
  const orderForm = '<section><h2>订单 BX-105</h2>' +
    '<label>订单编码<input id="code"></label><label>备注内容<textarea id="memo"></textarea></label>' +
    '<label>地区<select id="city"><option>上海</option><option>北京</option></select></label>' +
    '<label>已复核<input type="checkbox" id="confirmed"></label>' +
    (config.rich ? '<label>服务日期<input type="date" id="serviceDate"></label>' +
      '<div aria-label="正文备注" contenteditable="true" style="min-height:20px">原备注</div>' : '') + '<button id="submitOrder">保存订单</button><output></output></section>'
  const orderScript = 'document.querySelector("#submitOrder").onclick=async event=>{' +
    'await fetch("/save",{method:"POST",body:JSON.stringify([code.value,memo.value,city.value,confirmed.checked,event.isTrusted])});' +
    (config.lost ? '' : 'document.querySelector("output").textContent="BX-105 草稿号 DR-128";') + '};true'
  let window
  const requests = []
  const submissions = []
  const controlSteps = []
  const navigationHits = []
  const searchHits = []
  let searchPhase = 0
  const fileBytes = 'Cogent P4 合成文件\n第二行'
  const approvals = []
  const check = (ok, label, detail = '') => {
    assert.ok(ok, label + ' ' + JSON.stringify(detail))
    report.checks.push(label)
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const wait = async (predicate, label, timeout = 15000) => {
    const expires = Date.now() + timeout
    do {
      const value = await predicate()
      if (value) return value
      await delay(30)
    } while (Date.now() < expires)
    throw new Error('超时 ' + label)
  }
  const server = createServer(async (request, response) => {
    if (request.url === '/tab-click') {
      navigationHits.push(await readRequest(request))
      response.end('ok')
      return
    }
    if (request.url === '/binary') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="fixture.txt"' }).end(fileBytes)
      return
    }
    if (request.url === '/popup') {
      submissions.push(await readRequest(request))
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end('<title>具名订单窗口</title><h1>订单 BX-105</h1>')
      return
    }
    if (request.url === '/save') {
      submissions.push(await readRequest(request))
      response.end('saved')
      return
    }
    if (request.url === '/v1/chat/completions') {
      const body = JSON.parse(await readRequest(request))
      requests.push(body)
      if (config.forward && body.tools) {
        const last = body.messages.filter(item => item.role === 'tool').at(-1)
        if (last) {
          const serialized = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
          const match = /<cogent-workspace-observation>(.*?)<\/cogent-workspace-observation>/.exec(serialized)
          controlSteps.push(match ? JSON.parse(match[1]) : serialized.slice(0, 240))
        }
        try { await config.forward(body, response) }
        catch (error) {
          report.upstream = error.name
          if (!response.headersSent) response.writeHead(502).end('上游模型不可用')
          else response.destroy()
        }
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta, finish_reason) => JSON.stringify({ id: 'fixture-turn', object: 'chat.completion.chunk',
        created: 1, model: config.liveModel?.id ?? 'browser-reference', choices: [{ index: 0, delta, finish_reason }] })
      if (config.control && requests.at(-1).tools?.some(t => t.function?.name === 'browser_act')) {
        const last = requests.at(-1).messages.filter(m => m.role === 'tool' &&
          (config.search ? m.tool_call_id?.startsWith('search' + searchPhase + '-') : settling ? m.tool_call_id?.startsWith('settle') : !restarted || m.tool_call_id?.startsWith('restart'))).at(-1)
        const data = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '')
        const match = /<cogent-workspace-observation>(.*?)<\/cogent-workspace-observation>/.exec(data)
        if (last) controlSteps.push(match ? JSON.parse(match[1]) : data.slice(0, 240))
        const observation = controlSteps.at(-1)?.observation
        const step = controlSteps.length
        if (step === 2) {
          scope = config.changed ? 'BX-105' : 'BX-104'
          if (!config.sourceCss) variant = 'blue'
        }
        const field = label => controlSteps.at(-1)?.items?.find(item => item.label === label && item.type)?.control
        const tabResult = controlSteps[1]
        const newPage = tabResult?.effects?.find(effect => effect.kind === 'tab')?.target
        const listedPage = controlSteps.find(result => result?.tabs)?.tabs.find(tab => tab.title === 'Images')
        const destination = newPage ?? (listedPage && (listedPage.target ?? 'tab:' + listedPage.id))
        const readImageResults = controlSteps.some(result => result?.title === 'Images' && result.visibleText?.includes('Image results'))
        const next = config.search ? (() => {
          const lastResult = controlSteps.at(-1)
          if (step === 0) return ['browser_observe', { target: 'visible' }]
          if (step === 1 && searchPhase === 0) return ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
            { op: 'fill', control: field('搜索'), value: '湖北' }, { op: 'press', control: field('搜索'), key: 'Enter' },
            ...(config.search === 'fixture-wait' ? [{ op: 'wait', state: 'load', urlIncludes: '/search?' }] : [])
          ] }]
          if (step === 2 && !lastResult?.title?.includes('湖北')) return ['browser_observe', { target: 'visible' }]
          if (step === 1 && searchPhase === 1) {
            if (config.search === 'fixture-inline') return ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
              { op: 'click', control: field('图片') }, { op: 'wait', state: 'visible', text: '湖北图片结果' }
            ] }]
            return ['browser_act', { target: 'visible', action: 'follow', observation, control: field('图片') }]
          }
        })() : config.tabs ? (() => {
          if (step === 0) return ['browser_observe', { target: 'visible' }]
          if (step === 1) {
            const link = field('Images')
            if (config.tabs === 'batch') return ['browser_act', { target: 'visible', action: 'batch', observation, steps: [
              { op: 'click', control: link }, { op: 'fill', control: field('Original input'), value: 'wrong page' }
            ] }]
            return ['browser_act', { target: 'visible', observation, control: link,
              action: config.tabs === 'follow' ? 'follow' : config.tabs === 'press' ? 'press' : 'click',
              ...(config.tabs === 'press' && { key: 'Enter' }),
              ...(['background', 'display'].includes(config.tabs) && { modifiers: ['Control'] }) }]
          }
          if (config.tabs === 'follow' || step >= 5) return undefined
          if (config.tabs === 'display' && destination && !controlSteps.some(r => r?.displayed))
            return ['browser_act', { target: destination, action: 'display' }]
          if (readImageResults) return undefined
          if (destination) return ['browser_observe', { target: destination }]
          if (step === 2) return ['workspace_status', {}]
        })() : restarted ? [
          ['browser_observe', {}],
          ['browser_act', { action: 'click', observation, control: field('保存订单') }]
        ][step] : config.transfer ? [
          ['browser_observe', {}],
          ['browser_act', { action: config.transfer === 'download' ? 'download' : 'upload', observation,
            control: field(config.transfer === 'download' ? '导出文件' : '选择文件') }]
        ][step] : config.navigation ? [
          ['browser_act', { target: 'link:1', action: 'open' }],
          ['browser_observe', { target: controlSteps[0]?.page }],
          ['browser_act', { target: controlSteps[0]?.page, action: 'follow', observation, control: field('详情') }],
          ['browser_observe', { target: controlSteps[0]?.page }],
          ['browser_act', { target: controlSteps[0]?.page, action: 'back', observation }],
          ['browser_observe', { target: controlSteps[0]?.page }],
          ['browser_act', { target: controlSteps[0]?.page, action: 'forward', observation }],
          ['browser_observe', { target: controlSteps[0]?.page }]
        ][step] : config.form ? [
          ['browser_observe', {}],
          ['browser_act', { action: 'batch', observation, steps: [
            { op: 'fill', control: field('订单编码'), value: '00128' }, { op: 'fill', control: field('备注内容'), value: '第一行\n中文' },
            { op: 'select', control: field('地区'), value: '北京' }, { op: 'check', control: field('已复核'), checked: true },
            ...(config.rich ? [
              { op: 'fill', control: field('服务日期'), value: '2026-12-23' },
              { op: 'fill', control: field('正文备注'), value: '更新正文' }
            ] : [])
          ] }],
          ['browser_observe', {}],
          ['browser_act', { action: 'click', observation, control: field('保存订单') }],
          ...(config.lost && !config.restart ? [['browser_observe', {}], ['browser_act', { action: 'click', observation, control: field('保存订单') }]] : [])
        ][step] : config.sourceCss ? [
          ['browser_act', { action: 'display' }], ['browser_observe', {}],
          ['write', { path: config.sourceCss, content: finalCss }],
          ['browser_act', { action: 'reload', observation: controlSteps[1]?.observation }], ['browser_observe', {}],
          ['browser_verify', { control: 1, observation, property: 'backgroundColor', expected: '#2563EB' }]
        ][step] : [
          ['browser_act', { action: 'display' }], ['browser_observe', {}],
          ['browser_act', { action: 'reload', observation }], ['browser_observe', {}],
          ['browser_verify', { control: 1, observation, property: 'backgroundColor', expected: '#2563EB' }]
        ][step]
        if (next && !(config.changed && step >= 4) && !(config.take && step >= 2)) {
          response.end('data: ' + chunk({ role: 'assistant', tool_calls: [{
            index: 0, id: (config.search ? 'search' + searchPhase + '-' : settling ? 'settle' : restarted ? 'restart' : 'operation') + step, type: 'function', function: { name: next[0], arguments: JSON.stringify(config.search || config.tabs || next[0] === 'write' ? next[1] : { target: config.form || config.transfer ? 'visible' : 'ref:1', ...next[1] }) }
          }] }, null) + '\n\ndata: ' + chunk({}, 'tool_calls') + '\n\ndata: [DONE]\n\n')
          return
        }
      }
      response.end('data: ' + chunk({ role: 'assistant', content: config.control && !requests.at(-1).tools ? '内置页检查' : '合成验收回执' }, null) +
        '\n\ndata: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n')
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.setHeader('Cache-Control', 'no-store')
    const url = new URL(request.url, 'http://fixture')
    if (request.url === '/search-start') response.end('<!doctype html><title>搜索</title><form action="/search"><label>搜索<input type="search" name="q"></label><button>提交搜索</button></form>')
    else if (config.search?.startsWith('fixture') && ['/search', '/images/search'].includes(url.pathname)) {
      const images = url.pathname === '/images/search'
      const q = url.searchParams.get('q') === '湖北' ? '湖北' : '未输入湖北'
      searchHits.push({ path: url.pathname, q, form: url.searchParams.get('form') })
      if (config.search === 'fixture-inline' && !images) {
        response.end(`<!doctype html><title>${q} - 搜索</title>
          <nav><button aria-pressed="true">网页</button><button id="pictures" aria-pressed="false">图片</button></nav>
          <h1>${q}网页结果</h1>
          <script>
            const pictures = document.querySelector('#pictures')
            pictures.onclick = () => {
              navigator.sendBeacon('/tab-click', 'Images')
              setTimeout(() => {
                document.querySelector('button').setAttribute('aria-pressed', 'false')
                pictures.setAttribute('aria-pressed', 'true')
                document.querySelector('h1').textContent = '${q}图片结果'
                const image = new Image(80, 60)
                image.className = 'mimg'
                image.src = '/search-image'
                document.body.append(image)
              }, 250)
            }
          </script>`)
        return
      }
      if (!images && config.search === 'fixture-wait') await delay(250)
      response.end('<!doctype html><title>' + q + (images ? ' - 图片' : ' - 搜索') + '</title>' +
        '<nav><a href="/search?q=' + encodeURIComponent(q) + '">网页</a> <a href="/images/search?q=' + encodeURIComponent(q) + '&amp;form=HDRSC2" target="_blank">图片</a></nav>' +
        '<h1>' + q + (images ? '图片结果</h1><img class="mimg" alt="湖北地图" width="80" height="60" src="/search-image">' : '网页结果</h1>'))
    } else if (request.url === '/search-image') {
      response.setHeader('Content-Type', 'image/gif')
      response.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'))
    } else if (request.url === '/tab-source') response.end('<title>Web</title><h1>Web results</h1><a href="/tab-images?q=test&amp;form=nav" target="_blank" onclick="navigator.sendBeacon(\'/tab-click\',\'Images\')">Images</a><label>Original input<input value="keep me"></label>')
    else if (request.url === '/tab-images?q=test&form=nav') {
      if (config.tabs === 'delayed') await delay(500)
      response.end('<title>Images</title><h1>Image results</h1><p>Images for test</p>')
    }
    else if (request.url === '/navigation') response.end('<h1>合成导航起点</h1><a href="/destination">详情</a>')
    else if (request.url === '/destination') response.end('<h1>合成导航终点</h1>')
    else if (request.url === '/order-form') response.end('<!doctype html><style>label{display:block}</style>' + orderForm +
      '<script>window.fixtureEvents=[];' + orderScript + '</script>')
    else if (request.url === '/inner') response.end('<style>iframe{border:4px solid orange;width:220px;height:100px;transform:rotate(2deg)}</style>' +
      '<iframe title="跨进程表单" src="http://localhost:' + server.address().port + '/leaf"></iframe>')
    else if (request.url === '/leaf') response.end(fixture(scope, variant, false))
    else response.end(fixture(scope, variant, true) +
      (config.sourceCss ? '<style>' + readFileSync(config.sourceCss, 'utf8') + '</style>' : ''))
  })
  async function readRequest(request) {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    return Buffer.concat(chunks).toString('utf8')
  }
  const evaluate = (fn, ...args) => window.webContents.executeJavaScript('(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(',') + ')', true)
  const page = '[role="tabpanel"]:not([hidden]) [data-browser-pane]'
  const input = (type, point, button = 'left', clickCount = 1) => window.webContents.sendInputEvent({ type, ...point, button, clickCount })
  const clickAt = (point, button = 'left', clickCount = 1) => {
    input('mouseMove', point)
    input('mouseDown', point, button, clickCount)
    input('mouseUp', point, button, clickCount)
  }
  const drag = async (from, to) => {
    input('mouseMove', from)
    input('mouseDown', from)
    window.webContents.sendInputEvent({ type: 'mouseMove', ...to, modifiers: ['leftButtonDown'] })
    await delay(35)
    input('mouseUp', to)
  }
  async function click(selector) {
    await wait(() => evaluate(selector => {
      const node = document.querySelector(selector)
      if (!node || node.disabled || !node.getClientRects().length) return
      node.click()
      return true
    }, selector), selector, 5000)
  }
  const clickText = (text, area = 'body') => evaluate((text, area) => {
    const button = Array.from(document.querySelector(area)?.querySelectorAll('button') ?? []).find(button => button.textContent.trim() === text)
    if (!button || button.disabled) return false
    button.click()
    return true
  }, text, area)
  async function open(address) {
    await click('[aria-label="打开内置浏览器"]')
    await wait(() => evaluate(selector => document.querySelector(selector + ' [aria-label="网页地址或搜索"]')?.disabled === false, page), 'BrowserPane 就绪')
    await evaluate((selector, address) => {
      const field = document.querySelector(selector + ' [aria-label="网页地址或搜索"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, address)
      field.dispatchEvent(new Event('input', { bubbles: true }))
      field.form.requestSubmit()
    }, page, address)
    await wait(() => evaluate(selector => document.querySelector(selector + ' [aria-label="引用网页"]')?.disabled === false, page), '网页加载并允许点选')
    const id = await evaluate(selector => document.querySelector(selector + ' webview').getWebContentsId(), page)
    return webContents.fromId(id)
  }
  async function pointInPane(ge) {
    return evaluate((pane, ge) => {
      const r = document.querySelector(pane + ' webview').getBoundingClientRect()
      return { x: Math.round(r.left + r.width * ge.x), y: Math.round(r.top + r.height * ge.y) }
    }, page, ge)
  }
  async function at(guest, selector, x = 0.5, y = 0.5) {
    const ge = await guest.executeJavaScript('(() => { const r = document.querySelector(' + JSON.stringify(selector) +
      ').getBoundingClientRect(); return { x: (r.x + r.width * ' + x + ') / innerWidth, y: (r.y + r.height * ' + y + ') / innerHeight } })()')
    return pointInPane(ge)
  }
  const picker = () => evaluate(() => (document.querySelector('[data-web-reference-picker]')?.innerText ?? ''))
  const composer = () => evaluate(() => (document.querySelector('[data-web-reference-composer]')?.innerText ?? ''))
  const startPicker = async () => {
    await click(page + ' [aria-label="引用网页"]')
    await wait(() => evaluate(() => document.querySelector('[data-web-reference-tools] button[aria-pressed="true"]')?.disabled === false), '浮窗进入选择并就绪')
  }
  const expandPicker = async () => {
    const expanded = await evaluate(() => document.querySelector('[data-web-reference-tools] button[aria-label="展开标注详情"]')?.getAttribute('aria-expanded'))
    if (expanded !== 'true') await click('[data-web-reference-tools] button[aria-label="展开标注详情"]')
  }
  const cancelPicker = () => click('[data-web-reference-tools] button[aria-label="取消"]')
  const choices = () => evaluate(() => document.querySelectorAll('[data-web-reference-composer] ol > li').length)
  const hasOutline = () => evaluate(selector => Boolean(document.querySelector(selector + ' [data-web-reference-outlines]')), page)
  const pictureAt = async (index) => {
    await expandPicker()
    const data = await evaluate(index => document.querySelectorAll('[data-web-reference-composer] ol > li')[index]?.querySelector('img')?.src, index)
    assert.ok(data)
    return nativeImage.createFromDataURL(data)
  }
  const rgb = image => {
    const buffer = image.toBitmap(), colors = new Set()
    for (let i = 0; i < buffer.length; i += 4) colors.add(buffer.readUInt32LE(i))
    return colors
  }
  const events = guest => guest.executeJavaScript('window.fixtureEvents')
  const zero = guest => guest.executeJavaScript('window.fixtureEvents.length=0')
  const tab = index => evaluate(index => document.querySelectorAll('[aria-label="工作区标签页"] [role="tab"]')[index].click(), index)
  async function addFileReference(existing) {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [config.file] })
    await click('[aria-label="新建标签页"]')
    await click('[aria-label="打开文件导航"]')
    await click('[aria-label="打开文件"]')
    await wait(() => evaluate(() => {
      const root = [...document.querySelectorAll('[data-code-preview] diffs-container')].find(node => node.getClientRects().length)?.shadowRoot
      const line = root?.querySelector('[data-line][data-line-index="1"]')
      if (!line?.textContent.includes('amount > 500')) return false
      const range = document.createRange()
      range.selectNodeContents(line)
      getSelection().setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset)
      line.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true }))
      return true
    }), '从真实源码查看器选取条款')
    await wait(() => clickText('引用', '[data-selection-action-pill]'), '点击浮动选区引用按钮')
    await wait(() => evaluate(count => document.querySelectorAll('[aria-label="聊天输入框"] [data-reference-id]').length === count + 1, existing),
      '源码与网页引用同时进入同一草稿')
    await tab(1)
  }
  app.setPath('userData', config.profile)
  app.commandLine.appendSwitch('site-per-process')
  if (config.scale) app.commandLine.appendSwitch('force-device-scale-factor', config.scale)
  try {
    await new Promise(resolve => server.listen(0, resolve))
    const address = 'http://127.0.0.1:' + server.address().port
    let provider = 'custom/reference-fixture'
    let modelDef = config.liveModel ?? { id: 'browser-reference', name: 'Reference fixture', input: ['text', 'image'], contextWindow: 16000, maxTokens: 1024 }
    if (config.realModel) {
      // 复用所选模型地址。Magpie 本机中转用测试占位 key，其余复用该模型的加密记录。
      const source = JSON.parse(readFileSync(join(config.modelRoot, 'custom-providers.json'), 'utf8'))
      const selected = source.providers.find(p => !p.disabled && p.modelDefs?.some(m => m.id === config.realModel))
      assert.ok(selected, '配置中找不到指定模型')
      provider = selected.id
      modelDef = selected.modelDefs.find(m => m.id === config.realModel)
      writeFileSync(join(config.home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [{ ...selected, models: [], modelDefs: [modelDef] }], overrides: [] }))
      if (config.magpie) {
        assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(selected.baseUrl).hostname), 'Magpie 对照使用本机中转')
        app.once('ready', () => writeFileSync(join(config.home, 'credentials.json'), JSON.stringify({ version: 1,
          providers: { [provider]: { apiKey: safeStorage.encryptString('magpie').toString('base64') } } })))
      } else {
        const stored = JSON.parse(readFileSync(join(config.modelRoot, 'credentials.json'), 'utf8'))
        assert.ok(stored.providers[provider], '配置的模型缺少凭据记录')
        writeFileSync(join(config.home, 'credentials.json'), JSON.stringify({ version: 1, providers: { [provider]: stored.providers[provider] } }))
      }
      const settingsPath = join(config.home, 'settings.json')
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
      writeFileSync(settingsPath, JSON.stringify({ ...settings, activeModelId: modelDef.id, activeProviderId: provider, thinkingLevel: 'off' }))
    } else {
      writeFileSync(join(config.home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [{
        id: provider, name: 'Reference fixture', baseUrl: address + '/v1', apiFormat: 'openai-completions',
        models: [], modelDefs: [modelDef]
      }], overrides: [] }))
      app.once('ready', () => writeFileSync(join(config.home, 'credentials.json'), JSON.stringify({ version: 1,
        providers: { [provider]: { apiKey: safeStorage.encryptString('local-fixture-key').toString('base64') } } })))
    }
    const created = new Promise(resolve => app.once('browser-window-created', (_event, created) => resolve(created)))
    await import(config.main)
    window = await created
    window.setSize(1450, 900)
    window.show()
    window.focus()
    window.webContents.focus()
    await wait(() => evaluate(async () => (await window.cogent?.getStatus())?.workspaceReferenceSources?.includes('web')), 'Host 支持网页引用')
    await click('[aria-label="展开标签页区"]')
    await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="新建标签页"]') ||
      document.querySelector('[aria-label="打开内置浏览器"]'))), '工作区已打开')
    if (!await evaluate(() => Boolean(document.querySelector('[aria-label="打开内置浏览器"]')))) {
      await click('[aria-label="新建标签页"]')
    }
    const a = await open(config.search === 'bing' ? 'https://cn.bing.com/' : address + (config.search ? '/search-start' : config.tabs ? '/tab-source' : '/same'))
    report.deviceScale = await evaluate(() => devicePixelRatio)
    if (config.zoom) {
      await evaluate((pane, factor) => window.cogent.browserRequest('zoom', { lease: document.querySelector(pane).dataset.browserLease, factor }),
        page, Number(config.zoom))
    }
    report.webZoom = a.getZoomFactor()
    const aId = a.id
    const idA = await evaluate(selector => document.querySelector(selector).dataset.browserPane, page)
    const model = await evaluate(() => window.cogent.engineRequest('models.list', {}))
    check(model.models.some(item => item.id === modelDef.id), '隔离模型目录就绪')
    if (config.search) {
      if (config.realModel) {
        const status = await evaluate(() => window.cogent.getCredentialsStatus())
        const keys = await evaluate(() => window.cogent.listApiKeys())
        check(status.error === null && keys.some(key => key.providerId === provider && key.keyConfigured), '所选模型凭据可用', status.error)
        await wait(() => evaluate(id => Boolean(document.querySelector('[aria-label="选择模型：' + id + '"]')), modelDef.id), '聊天框已选真实模型')
        // 测试 Cogent 内置能力，两个版本使用相同的隔离技能配置。
        await evaluate(async () => {
          const catalog = await window.cogent.engineRequest('skills.list', {})
          for (const skill of catalog.skills.filter(item => item.enabled)) {
            await window.cogent.engineRequest('skills.setEnabled', { scope: 'user', name: skill.name, value: 'disabled' })
          }
        })
      }
      const frontPage = async () => {
        const shell = await evaluate(selector => {
          const surface = document.querySelector(selector + ' [data-browser-surface]')
          const guest = surface?.querySelector('webview')
          if (!guest) return null
          const r = guest.getBoundingClientRect()
          const hit = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, r.x + r.width / 2)), Math.min(innerHeight - 1, Math.max(0, r.y + r.height / 2)))
          return { id: guest.getWebContentsId(), visible: r.width > 0 && r.height > 0 && surface.contains(hit),
            hit: hit?.tagName, slot: hit?.closest('[data-slot]')?.getAttribute('data-slot'), tabs: document.querySelectorAll('[aria-label="工作区标签页"] [role="tab"]').length }
        }, page)
        const guest = shell && webContents.fromId(shell.id)
        if (!guest || guest.isDestroyed()) return null
        const url = new URL(guest.getURL())
        const state = await guest.executeJavaScript(`(() => {
          const images = [...document.querySelectorAll('img.mimg, .iusc img')]
          return { webResults: document.querySelectorAll('#b_results .b_algo').length,
            fixtureWeb: document.querySelector('h1')?.textContent === '湖北网页结果',
            fixturePictures: document.querySelector('#pictures')?.getAttribute('aria-pressed') === 'true'
              && document.querySelector('h1')?.textContent === '湖北图片结果',
            images: images.length, loadedImages: images.filter(img => img.naturalWidth > 0 && img.getBoundingClientRect().width > 0).length }
        })()`).catch(() => null)
        return { ...state, host: url.hostname, path: url.pathname, queryMatches: url.searchParams.get('q') === '湖北', title: guest.getTitle(),
          guest: shell.id, visible: shell.visible && window.isVisible() && !window.isMinimized(), hit: shell.hit, slot: shell.slot, tabs: shell.tabs }
      }
      await wait(frontPage, '起始搜索页已显示')
      report.searchRuns = []
      report.model = modelDef.id
      await evaluate(() => {
        window.fixtureToolEvents = []
        window.fixtureApprovals = []
        window.cogent.onEngineEvent(event => {
          if (event.method === 'run.started') window.fixtureSession = event.params.sessionId
          if (event.method === 'tool.started' || event.method === 'tool.completed') window.fixtureToolEvents.push({ method: event.method, at: Date.now(), callId: event.params.callId, name: event.params.name, isError: event.params.isError, summary: event.params.summary })
          if (event.method === 'approval.request') {
            const approved = ['browser_observe', 'browser_act', 'browser_verify'].includes(event.params.toolName)
            window.fixtureApprovals.push({ tool: event.params.toolName, approved, at: Date.now() })
            void window.cogent.respondApproval(event.params.requestId, approved, approved ? undefined : { message: '请通过 Cogent 内置浏览器完成搜索。' })
          }
          if (event.method === 'run.completed' || event.method === 'run.failed') {
            window.fixtureRunEnded = event.method
            window.fixtureFinal = event.params.message?.content ?? event.params.message
          }
        })
      })
      for (const message of ['搜索湖北', '现在是网页，切换到图片']) {
        controlSteps.length = 0
        const entry = { message, started: Date.now(), passed: false }
        report.searchRuns.push(entry)
        await evaluate(text => {
          window.fixtureRunEnded = undefined
          window.fixtureFinal = undefined
          window.fixtureToolEvents = []
          window.fixtureApprovals = []
          const composer = document.querySelector('[aria-label="聊天输入框"]')
          composer.focus()
          document.execCommand('insertText', false, text)
        }, message)
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
        try {
          await wait(() => evaluate(() => window.fixtureRunEnded), '搜索流程回合结束', config.realModel ? 85000 : 20000)
          entry.terminal = await evaluate(() => window.fixtureRunEnded)
          entry.final = await evaluate(() => window.fixtureFinal)
        } catch (error) { entry.error = error.message }
        entry.elapsedMs = Date.now() - entry.started
        const events = await evaluate(() => window.fixtureToolEvents)
        const names = new Map(events.filter(event => event.method === 'tool.started').map(event => [event.callId, event.name]))
        entry.toolCalls = names.size
        entry.toolEvents = events.map(event => ({ method: event.method, tool: names.get(event.callId), at: event.at - entry.started, isError: event.isError, summary: String(event.summary ?? '').slice(0, 160) }))
        entry.approvals = await evaluate(() => window.fixtureApprovals)
        const sessionId = await evaluate(() => window.fixtureSession)
        if (sessionId) {
          const entries = (await evaluate(sessionId => window.cogent.engineRequest('inspect.entries', { sessionId }), sessionId)).entries
            .filter(record => record.run === searchPhase + 1)
          const apiRequests = entries.filter(record => record.kind === 'api.request')
          entry.modelRequests = apiRequests.length
          entry.modelVerified = apiRequests.length > 0 && apiRequests.every(record => record.overview?.some(item => item.label === '模型' && item.value === modelDef.id) && record.overview?.some(item => item.label === 'Provider' && item.value === provider))
          entry.timings = entries.filter(record => ['run.configured', 'api.request', 'api.stream', 'tool.started', 'tool.completed', 'approval.asked', 'approval.decided', 'run.completed'].includes(record.kind)).map(({ kind, ts, title, overview }) => ({ kind, at: ts - entry.started, title, overview }))
          entry.browserActions = await evaluate(async (sessionId, sequences) => {
            const actions = []
            for (const seq of sequences) {
              const detail = await window.cogent.engineRequest('inspect.entry', { sessionId, seq })
              const block = detail?.blocks.find(item => item.name === '调用参数')
              if (!block) continue
              const { action, target, observation, steps } = JSON.parse(block.content)
              actions.push({ action, targetKind: target?.split(':')[0], observation: Boolean(observation), steps: steps?.map(step => step.op) })
            }
            return actions
          }, sessionId, entries.filter(record => record.kind === 'tool.started' && record.title.endsWith(' · browser_act')).map(record => record.seq))
        }
        const matches = state => {
          if (!state?.visible || !state.queryMatches || config.search === 'bing' && !/(^|\.)bing\.com$/u.test(state.host)) return false
          if (searchPhase === 0) return state.path === '/search' && (state.webResults > 0 || state.fixtureWeb)
          if (!(state.loadedImages > 0)) return false
          return config.search === 'fixture-inline' ? state.path === '/search' && state.fixturePictures : state.path === '/images/search'
        }
        entry.foreground = await wait(async () => { const state = await frontPage(); if (matches(state)) return state }, '实际搜索结果已显示', 5000).catch(() => frontPage())
        entry.passed = entry.terminal === 'run.completed' && entry.modelVerified && Boolean(matches(entry.foreground))
        if (!config.realModel) entry.controlSteps = controlSteps.slice()
        if (!entry.passed) break
        searchPhase++
      }
      report.searchHits = searchHits
      check(report.searchRuns.length === 2 && report.searchRuns.every(run => run.passed), '先搜索湖北，再切换图片且实际展示正确')
      if (!config.realModel) {
        check(report.searchRuns.every(run => run.foreground.guest === aId && run.foreground.tabs === 1), '两个结果留在同一浏览器标签')
        const expectedHits = [{ path: '/search', q: '湖北', form: null }]
        if (config.search === 'fixture-inline') {
          const result = report.searchRuns[1].controlSteps[1]
          check(navigationHits.length === 1 && result?.progress?.[1]?.status === '已核实' && result.visibleText?.includes('湖北图片结果'),
            '原文档点击一次，等到分类选中且回读到异步图片结果')
        } else expectedHits.push({ path: '/images/search', q: '湖北', form: 'HDRSC2' })
        check(JSON.stringify(searchHits) === JSON.stringify(expectedHits), '请求次数与查询参数匹配', searchHits)
        if (config.search === 'fixture-wait') {
          const action = report.searchRuns[0].controlSteps[1]
          check(action?.title === '湖北 - 搜索' && action.progress?.[2]?.status === '已核实', '显式等待跨文档后核实新页面')
        }
      }
      report.passed = true
      return
    }
    if (config.tabs) {
      if (config.realModel) {
        const status = await evaluate(() => window.cogent.getCredentialsStatus())
        const keys = await evaluate(() => window.cogent.listApiKeys())
        check(status.error === null && keys.some(key => key.providerId === provider && key.keyConfigured), '所选模型凭据可用', status.error)
        await wait(() => evaluate(id => Boolean(document.querySelector('[aria-label="选择模型：' + id + '"]')), modelDef.id), '聊天框已选真实模型')
      }
      await evaluate(text => {
        window.fixtureRunEnded = undefined
        window.fixtureToolEvents = []
        window.cogent.onEngineEvent(event => {
          if (event.method === 'run.started') window.fixtureSession = event.params.sessionId
          if (event.method === 'tool.started' || event.method === 'tool.completed') window.fixtureToolEvents.push({ method: event.method, at: Date.now(), ...event.params })
          if (event.method === 'run.completed' || event.method === 'run.failed') {
            window.fixtureRunEnded = event.method
            window.fixtureFinal = event.params.message?.content ?? event.params.message
          }
        })
        const composer = document.querySelector('[aria-label="聊天输入框"]')
        composer.focus()
        document.execCommand('insertText', false, text)
      }, config.realModel && config.tabs === 'click' ? '请实际点击当前网页上的 Images 链接，保留原网页标签，切换到图片结果并确认。' : '请从网页结果切换到图片结果')
      const started = Date.now()
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
      await wait(async () => {
        const panel = await evaluate(() => {
          const p = document.querySelector('[data-slot="interaction-panel"]')
          const button = p?.querySelector('button[data-hover-slide]')
          if (!button || !p.innerText.includes('内置浏览器')) return
          const summary = p.innerText
          button.click()
          return summary
        })
        if (panel) approvals.push(panel)
        return evaluate(() => window.fixtureRunEnded)
      }, '完成跨标签场景', config.realModel ? 100000 : 45000)
      const ended = Date.now()
      if (config.realModel) {
        const events = await evaluate(() => window.fixtureToolEvents)
        const sessionId = await evaluate(() => window.fixtureSession)
        const records = (await evaluate(sessionId => window.cogent.engineRequest('inspect.entries', { sessionId }), sessionId)).entries.filter(entry => entry.run === 1)
        const names = new Map(events.filter(e => e.method === 'tool.started').map(e => [e.callId, e.name]))
        Object.assign(report, { model: modelDef.id, final: await evaluate(() => window.fixtureFinal), elapsedMs: ended - started,
          modelRequests: records.filter(entry => entry.kind === 'api.request').length,
          toolCalls: events.filter(e => e.method === 'tool.started').length,
          toolEvents: events.map(({ method, at, callId, name, summary, isError }) => ({ method, at: at - started, tool: name ?? names.get(callId), summary, isError })),
          timings: records.filter(entry => ['run.configured', 'api.request', 'api.stream', 'tool.started', 'tool.completed', 'approval.asked', 'approval.decided'].includes(entry.kind)).map(({ kind, ts, title, overview }) => ({ kind, at: ts - started, title, overview })) })
        check(report.modelRequests > 0 && records.filter(entry => entry.kind === 'api.request').every(entry => entry.overview?.some(item => item.label === '模型' && item.value === modelDef.id) && entry.overview?.some(item => item.label === 'Provider' && item.value === provider)), '实际模型请求身份一致')
      }
      const foreground = await wait(() => evaluate(selector => {
        const guest = document.querySelector(selector + ' webview')
        if (guest?.getBoundingClientRect().width > 0) return guest.getWebContentsId()
      }, page), '前台网页已挂载')
      const current = webContents.fromId(foreground)
      const finalUrl = address + '/tab-images?q=test&form=nav'
      const images = await wait(() => webContents.getAllWebContents().find(contents => contents.getType() === 'webview' && contents.getURL() === finalUrl && contents.getTitle() === 'Images'), '图片结果实际加载')
      const tabCount = await evaluate(() => document.querySelectorAll('[aria-label="工作区标签页"] [role="tab"]').length)
      Object.assign(report, { elapsedMs: ended - started, ...(!config.realModel && { modelRequests: requests.filter(r => r.tools).length,
        toolCalls: controlSteps.length, controlSteps }), navigationHits, tabCount, foreground: current.getTitle(), approvals })
      check(await evaluate(() => window.fixtureRunEnded) === 'run.completed', '聊天回合正常完成')
      check(await images.executeJavaScript('document.body.innerText.includes("Image results")'), '图片目标实际内容正确')
      check(config.tabs === 'background' ? current.id === aId : current.id === images.id, '实际前台符合任务')
      check(config.realModel && config.tabs === 'follow' ? tabCount <= 2 : config.tabs === 'follow' ? images.id === aId && tabCount === 1 : images.id !== aId && tabCount === 2, '仅创建预期标签')
      if (config.tabs !== 'follow') {
        await wait(() => navigationHits.length > 0, '收到点击记录')
        check(navigationHits.length === 1 && await a.executeJavaScript('document.querySelector("input").value') === 'keep me', '原页与输入保留，实际只点击一次')
        if (!config.realModel) check(controlSteps[1]?.effects?.some(effect => effect.target), '动作回执包含新页句柄')
        if (config.tabs === 'batch') check(controlSteps[1].progress[1].status === '未执行', '新页事件停止原批次后续输入')
      }
      if (!config.realModel) check(controlSteps.some(result => result?.title === 'Images' && result.visibleText?.includes('Image results')), '模型收到正确目标内容')
      report.passed = true
      return
    }
    a.focus()
    const control = await a.executeJavaScript('(() => { const r = document.querySelector("#save").getBoundingClientRect(); return { x: r.x+r.width/2, y: r.y+r.height/2 } })()')
    control.x = Math.round(control.x * report.webZoom)
    control.y = Math.round(control.y * report.webZoom)
    a.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...control })
    a.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...control })
    await wait(() => submissions.length === 1, '正常点击实际提交')
    check((await events(a)).includes('pointerdown'), '进入前业务监听可用')
    submissions.length = 0
    await zero(a)
    let total = 0
    if (!config.forward && !config.direct) {
      window.webContents.focus()
      await startPicker()
      const point = await at(a, '#save-icon')
      clickAt(point)
      await expandPicker()
      await wait(async () => (await choices()) === 1, '点击图标命中按钮')
      const summary = await evaluate(() => document.querySelector('[data-web-reference-composer] li [title]').title)
      check(summary.includes('保存草稿') && summary.includes('差旅报销'), '按钮、名称及分区匹配', summary)
      const crop = await pictureAt(0)
      check(!crop.isEmpty() && crop.getSize().width > 60, '用户看到冻结的按钮裁图')
      check(await evaluate(() => [...document.querySelectorAll('[data-web-reference-composer] li label')]
        .some(label => label.textContent.includes('计算样式') && label.querySelector('input')?.checked)), '已选中计算样式')
      for (let turn = 0; turn < 10; turn++) {
        clickAt(point, 'right')
        clickAt(point, 'middle')
        clickAt(point, 'left', 2)
      }
      await delay(250)
      check((await events(a)).length === 0 && submissions.length === 0, '点选、右键、中键和双击均无业务输入', await events(a))
      const countBeforeRegion = await choices()
      if (!config.scale && !config.zoom) {
        await a.executeJavaScript('(() => { const range = new Range(); range.selectNodeContents(document.querySelector("#description a")); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range) })()')
        await expandPicker()
        await wait(() => clickText('引用网页已选文字', '[data-web-reference-composer]'), '读取原生选文')
        await wait(async () => await choices() === countBeforeRegion + 1, '现有原生选文进入同一组引用')
      }
      const countBeforeBox = await choices()
      await clickText('区域', '[data-web-reference-tools]')
      await a.executeJavaScript('document.querySelector("#form").scrollIntoView({block:"center"})')
      const plain = rgb(await a.capturePage())
      check(plain.has(0xfffa00eb) && plain.has(0xffe75313), '原画面含两处合成保护像素')
      const regionFrom = await at(a, '#form', 0.08, -0.15), regionTo = await at(a, '#private-overflow', 0.92, 1.15)
      await drag(regionFrom, regionTo)
      total = countBeforeBox + 1
      await wait(() => clickText('加入对话 ' + total, '[data-web-reference-composer]'), '加入多处选择')
      await wait(() => evaluate(() => Boolean(document.querySelector('[aria-label="聊天输入框"] [data-reference-id]'))), '引用插入实际输入框')
      check(await evaluate(() => document.querySelectorAll('[aria-label="聊天输入框"] [data-reference-id]').length) >= countBeforeBox, '多处引用一次进入草稿')
      await wait(() => !a.debugger.isAttached(), '确认后调试连接释放')
    }
    await click('[aria-label="新建标签页"]')
    scope = 'BX-105'
    const b = await open(address + '/same')
    const idB = await evaluate(selector => document.querySelector(selector).dataset.browserPane, page)
    check(b.id !== aId && idA !== idB && a.getURL() === b.getURL() && a.getTitle() === b.getTitle(), 'A 和 B 是同名同 URL 的不同实例')
    const bScroll = await b.executeJavaScript('document.querySelector("input").value="B表单保留";scrollTo(0, 140);scrollY')
    assert.ok(bScroll > 0)
    let form = b
    if (config.form) {
      await b.executeJavaScript('scrollTo(0, 0)')
      if (config.cross) {
        const src = 'http://localhost:' + server.address().port + '/order-form'
        await b.executeJavaScript('document.body.innerHTML=' + JSON.stringify('<iframe style="width:100%;height:340px" src="' + src + '"></iframe>'))
        form = await wait(() => b.mainFrame.framesInSubtree.find(frame => frame.url === src && frame.processId !== b.mainFrame.processId), '跨进程表单框架')
        await wait(() => form.executeJavaScript('!!document.querySelector("#submitOrder")').catch(() => false), '表单控件就绪')
      } else {
        await b.executeJavaScript('document.body.innerHTML=' + JSON.stringify(orderForm))
        if (config.popup) {
          b.once('did-create-window', child => { popup = child })
          await b.executeJavaScript('submitOrder.onclick=()=>{const f=document.createElement("form");f.method="POST";f.action="/popup";f.target="p4OrderReceipt";' +
            'const input=document.createElement("input");input.name="record";input.value="BX-105";f.append(input);document.body.append(f);f.submit()};true')
        } else await b.executeJavaScript(orderScript)
      }
    }
    if (config.transfer) {
      await b.executeJavaScript('scrollTo(0, 0)')
      await b.executeJavaScript('document.body.innerHTML=' + JSON.stringify('<section><h2>合成文件传输</h2>' +
        '<label>选择文件<input type="file" id="chooseFixture" accept=".txt"></label>' +
        '<p><a href="/binary" download>导出文件</a></p></section>'))
      await b.executeJavaScript('chooseFixture.onchange=async()=>{if(chooseFixture.files.length) await fetch("/save",{method:"POST",body:await chooseFixture.files[0].text()})};true')
      dialog.showOpenDialog = async () => config.transfer === 'cancel-upload'
        ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [config.transferFile] }
      b.session.on('will-download', (_event, item, source) => {
        if (source === b && item.getURL() === address + '/binary') item.setSavePath(config.transferFile)
      })
    }
    if (config.file) await addFileReference(total)
    await evaluate(() => {
      window.fixtureRunEnded = undefined
      window.fixtureToolEvents = []
      window.cogent.onEngineEvent(event => {
        if (['tool.started', 'tool.completed', 'approval.request', 'run.failed'].includes(event.method))
          window.fixtureToolEvents.push({ method: event.method, tool: event.params.toolName ?? event.params.name,
            summary: event.params.summary ?? event.params.message })
        if (event.method === 'run.started') window.fixtureSession = event.params.sessionId
        if (event.method === 'run.completed' || event.method === 'run.failed') window.fixtureRunEnded = event.method
      })
    })
    const sendMessage = text => evaluate(text => { const composer = document.querySelector('[aria-label="聊天输入框"]'); composer.focus(); document.execCommand('insertText', false, text) }, text)
    const submit = () => {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    }
    const message = config.direct ? (config.navigation ? '打开 ' + address + '/navigation' + ' 并检查前进和后退。' : config.transfer ? '在当前页完成文件传输。' : '在当前页填写订单并保存。') :
      config.forward ? '操作我发消息时正在看的订单 BX-105，使用浏览器工具实际填表。订单编码填 00128，备注写两行「第一行」和「中文」，地区选北京，勾选已复核。核对后点一次保存订单并报告回执。' :
        config.navigation ? '这条引用属于哪张单？再打开 ' + address + '/navigation' : '这条引用属于哪张单？'
    await sendMessage(message)
    submit()
    const request = await wait(() => requests.find(value => config.forward || config.direct
      ? value.tools?.some(tool => tool.function?.name === 'browser_observe')
      : JSON.stringify(value.messages).includes('这条引用属于哪张单？') && JSON.stringify(value.messages).includes('<user-references>')), '发送请求到隔离模型', 30000)
    if (!config.forward && !config.direct) {
      check(JSON.stringify(request.messages).includes('font-size 16px'), '模型实际收到按钮计算样式')
    }
    if (config.control) {
      let tookControl = false
      await wait(async () => {
        if (config.take && !tookControl && await evaluate(() => document.querySelector('[data-slot="interaction-panel"]')?.innerText.includes('填写表单'))) {
          const p = await at(b, '#submitOrder')
          clickAt(p)
          tookControl = true
        }
        const panel = await evaluate((allowBatch, cssPrefix) => {
          const p = document.querySelector('[data-slot="interaction-panel"]')
          if (!p || !p.innerText.includes('内置浏览器') && !(cssPrefix && p.innerText.includes(cssPrefix)) ||
              !allowBatch && p.innerText.includes('填写表单')) return
          const summary = p.innerText
          p.querySelector('button[data-hover-slide]').click()
          return summary
        }, !config.take, config.sourceCss ? dirname(config.sourceCss).split(/[\\/]/).at(-1).slice(0, 24) : '')
        if (panel) approvals.push(panel)
        if (config.forward || config.take) return evaluate(() => window.fixtureRunEnded)
        return controlSteps.length >= (config.transfer ? 2 : config.navigation ? 8 : config.form ? config.lost && !config.restart ? 6 : 4 : config.changed ? 4 : config.sourceCss ? 6 : 5) && evaluate(() => document.body.innerText.includes('合成验收回执'))
      }, '完成内置网页操作', config.forward ? 145000 : 50000)
      if (config.forward) check(await evaluate(() => window.fixtureRunEnded) === 'run.completed', '真实模型完成聊天回合')
      if (config.form) report.input = await form.executeJavaScript('({code:code.value, memo:memo.value, city:city.value, checked:confirmed.checked, events:fixtureEvents})')
      if (config.take) {
        check(tookControl && (await events(b)).length === 0 && !submissions.length && report.input.code === '',
          '接管手势未触发网页控件，待批输入已取消')
        check(controlSteps[1]?.includes('已中止') || controlSteps[1]?.includes('接管'), '过期审批未派发')
        report.passed = true
        return
      }
      check(approvals.length >= (config.transfer ? 2 : 3) && approvals.filter(text => text.includes('内置浏览器')).every(text => !text.includes('始终允许此工作区')), '浏览器审批不继承文件规则')
      if (config.transfer) {
        if (config.transfer === 'download') {
          check(controlSteps[1]?.downloads?.length === 1 && controlSteps[1].started, '下载与实际发起动作对应')
          await wait(() => {
            try { return readFileSync(config.transferFile, 'utf8') === fileBytes } catch { return false }
          }, '核对最终落盘文件')
          check(true, '下载文件字节正确')
        } else if (config.transfer === 'cancel-upload') {
          check(controlSteps[1]?.includes('取消') && !submissions.length &&
            await b.executeJavaScript('chooseFixture.files.length') === 0, '取消文件选择无上传')
        } else {
          await wait(() => submissions.length === 1, '服务器收到用户所选文件')
          check(controlSteps[1]?.selected && submissions[0] === fileBytes, '上传准确传输所选文件字节')
        }
        report.passed = true
        return
      }
      if (config.navigation) {
        const heading = index => controlSteps[index]?.items?.find(item => item.role === 'heading')?.label
        check(controlSteps[0]?.opened && heading(1) === '合成导航起点' && heading(3) === '合成导航终点' &&
          heading(5) === '合成导航起点' && heading(7) === '合成导航终点', '原生工作区新开、跟随、后退和前进')
        check(await b.executeJavaScript('document.querySelector("input").value') === 'B表单保留' && !submissions.length, '原 B 保留')
        report.passed = true
        return
      }
      if (config.form) {
        check(report.input.code === '00128' && report.input.memo === '第一行\n中文' && report.input.city === '北京' && report.input.checked, '四个字段实际值正确')
        check(config.forward ? controlSteps.some(result => result?.progress?.some(step => ['已核实', '已满足', '已核对'].includes(step.status))) :
          controlSteps[1]?.progress?.length >= 4 && controlSteps[1].progress.every(step => ['已核实', '已满足', '已核对'].includes(step.status)), '四个字段逐项核对')
        if (config.popup) {
          await wait(() => popup && !popup.isDestroyed() && popup.webContents.getTitle() === '具名订单窗口', '原生 POST 子窗口')
          check(submissions.length === 1 && submissions[0] === 'record=BX-105' &&
            await popup.webContents.executeJavaScript('window.name === "p4OrderReceipt" && Boolean(window.opener)'),
            '具名子窗保留 opener 和真实 POST')
          popup.close()
          check(!b.isDestroyed() && report.input.code === '00128', '子窗关闭后原订单仍在')
          report.passed = true
          return
        }
        check(submissions.length === 1 && submissions[0] === JSON.stringify(['00128', '第一行\n中文', '北京', true, true]), '服务器收到唯一正确提交和可信事件')
        if (config.rich) {
          check(await form.executeJavaScript('serviceDate.value==="2026-12-23"&&document.querySelector("[contenteditable]").innerText==="更新正文"'),
            '日期和富文本正文读回一致')
        }
        if (config.lost && !config.restart) check(controlSteps[5]?.includes('禁止重发'), '结果丢失后换调用号不重提')
        if (!config.lost) {
          await wait(() => form.executeJavaScript('document.querySelector("output").textContent === "BX-105 草稿号 DR-128"'), '实际订单回执')
          check(submissions.length === 1, '核实本单新回执及唯一提交')
        }
        if (config.restart) {
          if (config.kill) {
            const { execFileSync } = await import('node:child_process')
            const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
              `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | Where-Object { $_.CommandLine -like '*host.js*' } | Select-Object -ExpandProperty ProcessId`
            ], { encoding: 'utf8' }).trim()
            const hostPid = Number(out.split(/\s+/)[0])
            check(Number.isInteger(hostPid) && hostPid > 0, '定位真实 Host 子进程 PID', out)
            process.kill(hostPid, 'SIGKILL')
            await delay(400)
          } else {
            await wait(() => evaluate(() => window.fixtureRunEnded === 'run.completed'), '首轮结果落盘')
          }
          await evaluate(() => window.cogent.restartHost())
          await wait(() => evaluate(async () => (await window.cogent.getStatus()).browserControlVersion === 1), 'Host 重连')
          check(!b.isDestroyed(), 'Host 重启后网页实例仍在')
          restarted = true
          controlSteps.length = 0
          await evaluate(() => { window.fixtureRunEnded = undefined })
          window.focus()
          window.webContents.focus()
          const accepted = await evaluate((tabId, modelId, providerId) => window.cogent.workspaceContext.submit({
            input: { sessionId: window.fixtureSession, inputId: crypto.randomUUID(), text: '核对上次操作，再尝试保存当前订单',
              model: modelId, provider: providerId },
            snapshot: { status: 'ok', observedAt: Date.now(), revision: 1, panel: 'visible', selectedTabId: tabId,
              visibleTabId: tabId, total: 1, omitted: 0, tabs: [{ id: tabId, kind: 'browser', title: '验收订单' }] }
          }), idB, modelDef.id, provider)
          check(accepted.accepted, '重启后由桌面提交入口受理本轮')
          await wait(async () => {
            await evaluate(() => {
              const p = document.querySelector('[data-slot="interaction-panel"]')
              if (p?.innerText.includes('读取可见内容')) p.querySelector('button[data-hover-slide]').click()
            })
            return controlSteps.length >= 2 && evaluate(() => window.fixtureRunEnded === 'run.completed')
          }, '重启后核对旧动作', 30000)
          check(controlSteps[1]?.includes('禁止重发') && submissions.length === 1, 'Host 重启后仍然拦住第二笔提交')
          if (config.settle) {
            await evaluate(() => {
              window.fixtureConfirmCalled = false
              window.confirm = () => { window.fixtureConfirmCalled = true; return false }
            })
            await wait(() => evaluate(() => Boolean(document.querySelector('[data-browser-control]')?.innerText.includes('待人工核对'))),
              '回合结束后工具栏仍展示待人工核对', 10000)
            check(await clickText('核对结果', '[data-browser-control]'), '回合外点击核对结果')
            check(await evaluate(() => !window.fixtureConfirmCalled), '内联确认未调用 window.confirm')
            await wait(() => clickText('我已核对', '[data-browser-control]'), '点击内联确认解除拦截', 5000)
            await wait(() => evaluate(() => !document.querySelector('[data-browser-control]')), '核对后控制条收起', 10000)
            check(submissions.length === 1, '人工核对本身不触发重复提交')
            settling = true
            controlSteps.length = 0
            await evaluate(() => { window.fixtureRunEnded = undefined })
            const acceptedAfterSettle = await evaluate((tabId, modelId, providerId) => window.cogent.workspaceContext.submit({
              input: { sessionId: window.fixtureSession, inputId: crypto.randomUUID(), text: '重新检查已核对订单',
                model: modelId, provider: providerId },
              snapshot: { status: 'ok', observedAt: Date.now(), revision: 2, panel: 'visible', selectedTabId: tabId,
                visibleTabId: tabId, total: 1, omitted: 0, tabs: [{ id: tabId, kind: 'browser', title: '验收订单' }] }
            }), idB, modelDef.id, provider)
            check(acceptedAfterSettle.accepted, '解除拦截后可发起新回合')
            await wait(async () => {
              await evaluate(() => {
                const p = document.querySelector('[data-slot="interaction-panel"]')
                if (p?.innerText.includes('内置浏览器')) p.querySelector('button[data-hover-slide]').click()
              })
              return controlSteps.length >= 2 && evaluate(() => window.fixtureRunEnded === 'run.completed')
            }, '解除拦截后新回合可正常执行', 30000)
            check(!String(controlSteps[1]).includes('禁止重发'), '解除拦截后不再报未决拦截')
          }
        }
        report.passed = true
        return
      }
      if (config.changed) {
        check(typeof controlSteps[3] === 'string' && controlSteps[3].includes('变化') && !submissions.length, '换单时拒绝旧目标')
        report.passed = true
        return
      }
      check(controlSteps[1]?.items?.[0].styles['background-color'] === 'rgb(26, 175, 71)' &&
        controlSteps[config.sourceCss ? 4 : 3]?.items?.[0].styles['background-color'] === 'rgb(37, 99, 235)' &&
        controlSteps[config.sourceCss ? 5 : 4]?.match, '独立观察和刷新后核验')
      if (config.sourceCss) check(readFileSync(config.sourceCss, 'utf8') === finalCss, '已有写入工具实际修改了测试项目 CSS')
      check(await a.executeJavaScript('getComputedStyle(document.querySelector("#save")).backgroundColor') === 'rgb(37, 99, 235)' &&
        !submissions.length && !(await events(a)).length, '原页实测蓝色且没有激活按钮')
      const preserved = await b.executeJavaScript('({scroll:scrollY,value:document.querySelector("input").value})')
      check(preserved.value === 'B表单保留' && preserved.scroll === bScroll && !(await events(b)).length, 'B 表单与滚动完好')
      check(!a.debugger.isAttached() && !b.debugger.isAttached(), '核验后释放两页')
      check(!JSON.stringify(controlSteps).includes('secret-A') && !JSON.stringify(controlSteps).includes('protected-fixture'), '网页结果不含保护标记')
      report.passed = true
      return
    }
    await wait(() => evaluate(() => document.body.innerText.includes('合成验收回执')), '实际聊天渲染回执')
    const payload = JSON.stringify(request)
    check(payload.includes('保存草稿') && payload.includes('差旅报销 BX-104') && payload.includes('font-size 16px') &&
      payload.includes('data:image/'), '最终模型请求收到正确样式、语义和配图',
    request.messages.map(message => ({ role: message.role, content: Array.isArray(message.content) ? message.content.map(item => item.type) : typeof message.content })))
    const messageText = request.messages.flatMap(message => typeof message.content === 'string' ? [message.content]
      : Array.isArray(message.content) ? message.content.flatMap(block => typeof block.text === 'string' ? [block.text] : []) : []).join('\n')
    const projection = /<user-references>[\s\S]+?<\/user-references>/u.exec(messageText)?.[0]
    check(projection && !projection.includes(idA) && !projection.includes('viewId') && !projection.includes('identity') &&
      !projection.includes('"content"') && !payload.includes('secret-A') && !payload.includes('protected-fixture'), '引用投影不含本机定位和保护区内容')
    const history = '[data-reference-id]'
    if (config.file) {
      check(projection.includes('policy.ts') && projection.includes('amount > 500') &&
        projection.includes('"kind":"file"') && !projection.includes('"origin"'), '混合消息发送了源码选区和网页引用，原文件身份留在本机')
      const fileRef = history + '[aria-label^="policy.ts"]'
      await click(fileRef)
      check(await evaluate(selector => document.querySelector(selector).dataset.browserPane, page) === idB, '查看文件快照保持 B 页')
      await wait(() => clickText('高亮原处'), '历史源码回跳入口')
      await wait(() => evaluate(() => Array.from(CSS.highlights.keys()).some(key => key.endsWith('-reference'))), '从历史回到原源码高亮')
      await evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      await tab(1)
    }
    const revealHistory = async () => {
      if (await clickText('高亮原处')) return
      await click(history)
      await wait(() => clickText('高亮原处'), '历史回跳入口')
    }
    const reload = async next => {
      const loaded = new Promise(resolve => a.once('did-finish-load', resolve))
      variant = next
      a.reload()
      await loaded
      await wait(() => evaluate(selector => document.querySelector(selector + ' [aria-label="引用网页"]')?.disabled === false, page), '刷新后页面可见')
    }
    await click(history)
    check(await evaluate(selector => document.querySelector(selector).dataset.browserPane, page) === idB, '打开历史预览时 B 仍可见')
    await revealHistory()
    await wait(() => evaluate(selector => Boolean(document.querySelector(selector + ' [data-web-reference-outlines]')), page), '回跳并描边')
    check(await evaluate(selector => document.querySelector(selector).dataset.browserPane, page) === idA && a.id === aId, '首发晋升后回到原 A 实例')
    await tab(1)
    const preserved = await b.executeJavaScript('({value:document.querySelector("input").value, scroll:scrollY})')
    check(preserved.value === 'B表单保留' && preserved.scroll === bScroll && (await events(b)).length === 0, 'B 的表单、滚动与业务事件保持原样')
    await tab(0)
    scope = 'BX-104'
    await reload('moved')
    await revealHistory()
    await wait(() => evaluate(selector => Boolean(document.querySelector(selector + ' [data-web-reference-outlines]')) &&
      document.body.innerText.includes('已重新定位'), page), '同单按钮换位置后重新高亮')
    const order = value => a.executeJavaScript('document.querySelector("#order").textContent=' + JSON.stringify(value))
    const candidateButton = '[data-web-reference-candidates] li button'
    await order('单号 BX-777')
    await revealHistory()
    await wait(() => evaluate(() => document.querySelector('[data-web-reference-candidates]')?.innerText.includes('网页内容已变化')), '原地址换单进入人工核对')
    check(!await hasOutline(), '同地址、标题和按钮换单后不自动高亮')
    await evaluate(selector => { window.oldCandidate = document.querySelector(selector) }, candidateButton)
    await order('单号 BX-778')
    await click(candidateButton)
    await wait(() => evaluate(selector => {
      const button = document.querySelector(selector)
      return button && !button.disabled && button !== window.oldCandidate
    }, candidateButton), '旧候选重新核对')
    check(!await hasOutline(), '候选生成后换单不能沿用旧候选')
    await clickText('关闭', '[data-web-reference-candidates]')
    await reload('duplicate')
    await revealHistory()
    await wait(() => evaluate(() => !!document.querySelector('[data-web-reference-candidates]')), '重复目标列出候选')
    check(await evaluate(() => document.querySelectorAll('[data-web-reference-candidates] li').length) === 2, '相同目标要求手动辨认')
    await click('[data-web-reference-candidates] li:nth-child(2) button')
    await wait(() => evaluate(selector => !!document.querySelector(selector + ' [data-web-reference-outlines]'), page), '用户确认候选后才描边')
    const expectedOutline = await at(a, '#copy')
    const actualOutline = await evaluate(selector => {
      const rect = document.querySelector(selector + ' [data-web-reference-outlines] polygon').getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }, page)
    check(Math.hypot(actualOutline.x - expectedOutline.x, actualOutline.y - expectedOutline.y) < 3,
      '候选关闭后高亮仍在实际按钮上', { actualOutline, expectedOutline })
    await wait(() => !a.debugger.isAttached(), '候选结束后释放调试连接')
    // 进程 ID 由主进程侧独立检查，坐标通过每层真实 DOM 换算。
    const inner = a.mainFrame.frames.find(frame => frame.url.endsWith('/inner'))
    const leaf = inner.frames.find(frame => frame.url.endsWith('/leaf'))
    check(inner.processId !== leaf.processId, '真实 webview 跨进程子框架')
    await startPicker()
    await a.executeJavaScript('document.querySelector("iframe").scrollIntoView({block:"center"})')
    const outer = await a.executeJavaScript('(() => {const r=document.querySelector("iframe").getBoundingClientRect();return {x:r.x+4,y:r.y+4,width:innerWidth,height:innerHeight}})()')
    const nested = await inner.executeJavaScript('(() => {const r=document.querySelector("iframe").getBoundingClientRect();return {x:r.x+4,y:r.y+4}})()')
    const button = await leaf.executeJavaScript('(() => {const r=document.querySelector("#save").getBoundingClientRect();return {x:r.x+30,y:r.y+r.height/2}})()')
    clickAt(await pointInPane({ x: (outer.x + nested.x + button.x) / outer.width, y: (outer.y + nested.y + button.y) / outer.height }))
    await expandPicker()
    await wait(async () => await choices() === 1, '跨进程子框架按钮引用')
    check((await composer()).includes('保存草稿'), '跨进程子框架命中具体按钮')
    check(rgb(await pictureAt(0)).has(0xff1aaf47), '跨进程子框架裁图取自叶页')
    await cancelPicker()
    await wait(() => !a.debugger.isAttached(), '退出后恢复调试状态')
    const baseline = a.listenerCount('before-mouse-event')
    const rounds = config.scale || config.zoom ? 4 : 100
    for (let index = 0; index < rounds; index++) {
      await startPicker()
      await cancelPicker()
      await wait(() => !a.debugger.isAttached(), '重复退出')
    }
    check(a.listenerCount('before-mouse-event') === baseline, '连续 ' + rounds + ' 次进出后监听回到基线')
    await zero(a)
    await startPicker()
    await a.loadURL(address + '/same')
    await wait(async () => (await picker()).includes('正在导航'), '导航取消在途会话')
    check(!a.debugger.isAttached(), '导航立即释放调试器')
    await cancelPicker()
    await click('[aria-label="关闭 同名验收页"]')
    await wait(() => a.isDestroyed(), '关闭原 A')
    if (!await evaluate(() => document.body.innerText.includes('高亮原处'))) await click(history)
    await wait(() => evaluate(() => Boolean(document.querySelector('[alt="引用配图"]'))), '关页后仍可查看历史配图')
    await revealHistory()
    check(true, '关页后历史图仍可读取')
    await wait(() => evaluate(() => document.body.innerText.includes('原网页实例已关闭')), '原实例失效时明确提示')
    check(!b.isDestroyed() && (await events(b)).length === 0, '回跳不会命中同名 B')
    report.passed = true
  } catch (error) {
    if (config.control) Object.assign(report, { controlSteps, approvals, tools: requests.map(r => r.tools?.map(t => t.function?.name)) })
    report.error = String(error.stack ?? error)
    if (window && !window.isDestroyed()) {
      report.dom = await evaluate(() => ({ picker: document.querySelector('[data-web-reference-tools]')?.innerText,
        fixtureToolEvents: window.fixtureToolEvents, panel: document.querySelector('[data-slot="interaction-panel"]')?.innerText,
        alert: Array.from(document.querySelectorAll('[role=alert]'), node => node.innerText).slice(0, 6),
        buttons: Array.from(document.querySelectorAll('button[aria-label]'), node => node.getAttribute('aria-label')).slice(0, 32) })).catch(() => null)
    }
  } finally {
    if (config.tabs && !config.realModel) Object.assign(report, { controlSteps, navigationHits, approvals, modelRequests: requests.filter(r => r.tools).length, toolCalls: controlSteps.length })
    if (config.forward) Object.assign(report, { model: config.liveModel.id, requests: requests.filter(value => value.tools).length,
      toolNames: [...new Set(requests.flatMap(body => body.messages.flatMap(message => message.tool_calls?.map(call => call.function?.name) ?? [])))],
      submissions: submissions.length, controlSteps })
    writeFileSync(config.result, JSON.stringify(report, null, 2))
    server.closeAllConnections()
    server.close()
    app.quit()
    setTimeout(() => app.exit(report.passed ? 0 : 1), 5000).unref()
  }
}

function fixture(scope, variant, main) {
  return '<!DOCTYPE html><meta charset="utf-8"><title>同名验收页</title><style>body{margin:8px;font:16px Arial;color:#18324e;background:#eee}' +
    '#save{background:' + (variant === 'blue' ? '#2563eb' : '#1aaf47') + ';color:white;font-size:16px;width:125px;height:40px} #form{background:#fa00eb}' +
    '#private-overflow{display:inline-block;width:48px;height:16px;background:#e75313;overflow:hidden}' +
    'iframe{width:260px;height:155px;border:4px solid blue}</style>' +
    '<script>window.fixtureEvents=[];for(const kind of ["pointerdown","pointerup","click","contextmenu","auxclick","touchstart","touchend","keydown","keyup","input","submit"])' +
    'document.addEventListener(kind,event=>fixtureEvents.push(event.type),true);</script>' +
    '<h1>' + scope + '</h1><section><h2>差旅报销 ' + scope + '</h2>' + (variant === 'moved' ? '<div style="height:72px"></div>' : '') +
    '<button id="save" onclick="fetch(' + "'/save',{method:'POST',body:'" + scope + "'" + '})"><span id="save-icon">✓</span> 保存草稿</button>' +
    (variant === 'duplicate' ? '<button id="copy">✓ 保存草稿</button>' : '') +
    '<p id="description">保留这行中文和 emoji 😀。<a href="#note">再检查第二行</a>。</p>' +
    '<p id="order">单号 ' + scope + '</p>' +
    '<div><input id="form" autocomplete="one-time-code" value="secret-A">' +
    '<span data-cogent-private style="display:contents"><span id="private-overflow">protected-fixture</span></span></div>' +
    (main ? '<iframe title="同进程框架" src="/inner"></iframe>' : '') + '</section>' +
    (main && scope === 'BX-105' ? '<div style="height:100vh"></div>' : '')
}

if (!process.versions.electron) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const evidence = resolve(repo, 'tmp/browser-reference-electron')
  const tempRoot = resolve(tmpdir())
  const working = mkdtempSync(join(tempRoot, 'cogent-browser-reference-'))
  assert.equal(dirname(working), tempRoot)
  const home = join(working, 'home')
  const scale = process.argv.find(arg => arg.startsWith('--scale='))?.slice(8)
  const zoom = process.argv.find(arg => arg.startsWith('--zoom='))?.slice(7)
  const mixedFiles = process.argv.includes('--files')
  const control = process.argv.includes('--control')
  const direct = process.argv.includes('--direct')
  const changed = process.argv.includes('--changed')
  const navigation = process.argv.includes('--navigation')
  const tabs = process.argv.find(arg => arg.startsWith('--tabs='))?.slice(7)
  const search = process.argv.find(arg => arg.startsWith('--search='))?.slice(9)
  const realModel = process.argv.find(arg => arg.startsWith('--real-model='))?.slice(13)
  const magpie = process.argv.includes('--magpie')
  const appRoot = resolve(process.argv.find(arg => arg.startsWith('--app-root='))?.slice(11) ?? repo)
  const label = process.argv.find(arg => arg.startsWith('--label='))?.slice(8)
  const transfer = process.argv.find(arg => arg.startsWith('--transfer='))?.slice(11)
  const cross = process.argv.includes('--cross')
  const source = process.argv.includes('--source')
  const popup = process.argv.includes('--popup')
  const take = process.argv.includes('--take')
  const restart = process.argv.includes('--restart')
  const kill = process.argv.includes('--kill')
  const settle = process.argv.includes('--settle')
  const form = process.argv.includes('--form')
  const rich = process.argv.includes('--rich')
  const lost = process.argv.includes('--lost')
  const scenario = [label, realModel && 'real-model', search && 'search-' + search, tabs && 'tabs-' + tabs, source && 'source', popup && 'popup', rich && 'rich', restart && 'restart', kill && 'kill', settle && 'settle', take && 'take', transfer, navigation && 'navigation', cross && 'cross', form && 'form', lost && 'lost', changed && 'changed', control && 'control', direct && 'direct', mixedFiles && 'mixed-files', scale && 'scale-' + Number(scale), zoom && 'zoom-' + Number(zoom)].filter(Boolean).join('-')
  const result = join(evidence, (scenario || 'report') + '.json')
  const file = mixedFiles ? join(working, 'policy.ts') : undefined
  const transferFile = transfer ? join(working, 'fixture.txt') : undefined
  const sourceCss = source ? join(working, 'fixture-theme.css') : undefined
  const config = { sourceCss, popup, control: control || Boolean(tabs || search), direct, search, tabs, changed, form, lost, navigation, cross, transfer, transferFile, take, restart, kill, settle, rich, realModel, magpie, modelRoot: process.env.COGENT_HOME ?? join(homedir(), '.cogent'), main: pathToFileURL(join(appRoot, 'out/main/index.js')).href, profile: join(working, 'profile'), home, result, scale, zoom, file }
  const entry = join(working, 'drive.mjs')
  const env = { ...process.env, COGENT_HOME: home, NODE_ENV: 'production' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  try {
    mkdirSync(home)
    if (sourceCss) writeFileSync(sourceCss, '#save{background:#1aaf47}')
    if (transfer === 'upload') writeFileSync(transferFile, 'Cogent P4 合成文件\n第二行')
    if (file) writeFileSync(file, 'export function requiresApproval(amount: number) {\r\n  return amount > 500 // 采购审批 😀\r\n}\r\n')
    mkdirSync(evidence, { recursive: true })
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false }))
    writeFileSync(entry, 'import { drive } from ' + JSON.stringify(import.meta.url) + '\nvoid drive(' + JSON.stringify(config) + ')\n')
    const code = await new Promise((resolve, reject) => {
      const child = spawn(electron, [entry], { cwd: appRoot, env, stdio: 'ignore', windowsHide: true })
      const timer = setTimeout(() => child.kill(), realModel && search ? 220000 : realModel ? 130000 : 125000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('close', code => { clearTimeout(timer); resolve(code) })
    })
    const report = JSON.parse(readFileSync(result, 'utf8'))
    console.log(JSON.stringify(report, null, 2))
    assert.equal(code, 0)
    assert.equal(report.passed, true)
  } finally {
    // Windows 的 Chromium 辅助进程可能在 Electron 退出后短暂持有缓存。
    rmSync(working, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  }
}
