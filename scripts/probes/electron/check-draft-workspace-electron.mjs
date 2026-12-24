/** 默认受管目录的真实产品验收：两次启动共用隔离 home/profile，不启动模型、不注入业务 store。 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electron from 'electron'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
process.chdir(repository)
for (const entry of ['out/main/index.js', 'out/main/host.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
  assert.ok(existsSync(resolve(entry)), `缺少产品构建：${entry}；本脚本不自动 build`)
}
const temporary = mkdtempSync(join(tmpdir(), 'cogent-draft-product-'))
const home = join(temporary, '.cogent'), profile = join(temporary, 'profile')
const evidence = resolve(process.env.DRAFT_WORKSPACE_EVIDENCE ?? 'tmp/draft-workspace-electron')
for (const path of [home, evidence]) mkdirSync(path, { recursive: true })
writeFileSync(join(home, 'settings.json'), JSON.stringify({ version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false }))

async function driver(config) {
  const { app, BrowserWindow, ipcMain, webContents } = await import('electron')
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs')
  const { basename, join } = await import('node:path')
  const checks = [], errors = [], requests = [], views = []
  const report = { phase: config.phase, passed: false, checks, errors, requests, views, modelRequests: 0 }
  const resultPath = join(config.evidence, `phase-${config.phase}.json`)
  app.setPath('userData', config.profile)
  BrowserWindow.prototype.show = function () {}
  const save = () => writeFileSync(resultPath, JSON.stringify(report, null, 2))
  const check = (condition, label, detail) => {
    if (!condition) throw new Error(`${label}：${JSON.stringify(detail)}`)
    checks.push(label)
  }
  const originalHandle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, handler) => originalHandle(channel, async (event, payload, ...rest) => {
    // 任何意外的 Agent 入口均阻止执行；本探针不配置 provider、凭据或 mock SSE。
    if (channel === 'engine:request') {
      const method = payload?.method
      requests.push(method)
      if (method === 'agent.submit' || method === 'session.continue') {
        report.modelRequests++
        throw new Error('默认目录探针禁止启动模型')
      }
    }
    const result = await handler(event, payload, ...rest)
    if (channel === 'fileViews:request' && payload?.method === 'fileViews.openContext' && !result.canceled) {
      views.push({ scopeId: payload.params.scopeId, draftId: payload.params.draftId, sessionId: payload.params.sessionId, roots: result.roots })
    }
    return result
  })
  let win
  const evaluate = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(',')})`, true)
  const wait = async (condition, label) => {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (await condition()) { checks.push(label); return }
      await new Promise(done => setTimeout(done, 40))
    }
    throw new Error('超时：' + label)
  }
  const openFiles = async () => {
    await evaluate(() => document.querySelector('[aria-label="展开标签页区"]')?.click())
    await wait(() => evaluate(() => !!document.querySelector('[aria-label="打开文件导航"]')), '真实工作区启动页就绪')
    await evaluate(() => document.querySelector('[aria-label="打开文件导航"]').click())
    await wait(() => evaluate(() => !!document.querySelector('[data-file-navigator] [data-file-root-label]')), '真实文件导航挂载')
  }
  const visibleFilePane = '[data-file-workspace]:not([hidden])'
  const visibleTree = `${visibleFilePane} [data-file-workspace-sidebar]:not([hidden])`
  const revealTree = () => evaluate(selector => {
    const expand = document.querySelector(`${selector} [aria-label="展开文件树"]`)
    expand?.click()
    return expand !== null
  }, visibleFilePane)
  const refreshTree = async () => {
    await revealTree()
    await wait(() => evaluate(selector => {
      const refresh = document.querySelector(`${selector} [aria-label="刷新文件"]`)
      refresh?.click()
      return refresh !== null
    }, visibleTree), '可见文件导航发起刷新')
  }
  const openTreeFile = async (name, label) => {
    const rows = `${visibleTree} [role="treeitem"]`
    await wait(() => evaluate((selector, value) => {
      const row = Array.from(document.querySelectorAll(selector)).find(item => item.textContent.includes(value))
      row?.click()
      return row !== undefined
    }, rows, name), label)
  }
  const previewContains = text => evaluate((selector, value) => {
    const pane = document.querySelector(selector)
    const panel = pane?.querySelector('[data-file-workspace-preview]:not([hidden]) [role="tabpanel"]:not([hidden]) [data-file-preview]')
    const lines = Array.from(panel?.querySelectorAll('diffs-container') ?? []).flatMap(node =>
      Array.from(node.shadowRoot?.querySelectorAll('[data-line]') ?? [], line => line.textContent ?? ''))
    return ((panel?.textContent ?? '') + lines.join('')).includes(value)
  }, visibleFilePane, text)
  const expectDenied = async (method, params, label) => {
    const result = await evaluate(async (name, value) => {
      try { await window.cogent.fileViewsRequest(name, value); return { denied: false } }
      catch (error) { return { denied: true, message: String(error) } }
    }, method, params)
    check(result.denied, label, result)
  }
  try {
    const created = new Promise(done => app.once('browser-window-created', (_event, value) => done(value)))
    await import(config.main)
    win = await created
    win.setSize(1450, 900)
    win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message) })
    if (win.webContents.isLoading() || win.webContents.getURL() === '') await new Promise(done => win.webContents.once('did-finish-load', done))
    await wait(() => evaluate(() => !!document.querySelector('[data-home-split]') && typeof window.cogent === 'object'), '产品 main/preload/renderer 启动')
    await wait(() => evaluate(async () => Array.isArray(await window.cogent.engineRequest('session.list', {}))), '真实 Host 握手完成')
    check(await evaluate(() => document.querySelectorAll('[aria-label="工作区标签页"] [role="tab"]').length === 0), '启动不恢复工作区标签')
    if (config.phase === 1) {
      check((await evaluate(() => window.cogent.engineRequest('session.list', {}))).length === 0, '隔离 Host 初始没有会话')
      const draftId = await evaluate(() => localStorage.getItem('cogent.new-draft'))
      check(typeof draftId === 'string' && draftId.length > 0, '使用产品已有稳定草稿身份', draftId)
      await openFiles()
      await wait(() => Promise.resolve(views.some(view => view.draftId === draftId)), '无项目草稿由真实 main 准备目录')
      const opening = views.find(view => view.draftId === draftId)
      const cwd = opening.roots[0]?.path
      check(cwd === join(config.home, 'workspace', 'draft-' + draftId), '导航根属于 Host 受管独立目录', cwd)
      check((await evaluate(() => window.cogent.engineRequest('session.list', {}))).length === 0, '准备与打开导航不创建假会话')
      const context = await evaluate((id, forged) => window.cogent.fileViewsRequest('fileViews.openContext', {
        scopeId: 'draft:' + id, draftId: id, roots: [{ id: 'forged', path: forged, name: '伪造根', kind: 'directory' }]
      }), draftId, config.home)
      check(context.roots.length === 1 && context.roots[0].path === cwd, 'main 忽略 renderer 自报路径并幂等复用草稿目录', context.roots)
      await expectDenied('fileViews.openContext', { scopeId: 'draft:other', draftId }, 'main 拒绝跨 scope 草稿身份')
      await expectDenied('fileViews.registerContext', { scopeId: 'forged', roots: [{ path: config.home }] }, 'main 拒绝 renderer 直调内部根登记')
      const marker = 'DRAFT_PRODUCT_PREVIEW_2026', fileName = '默认目录 产品验收.txt', file = join(cwd, fileName)
      writeFileSync(file, marker + '\n真实 main/preload/Host 文件预览。\n')
      const listing = await evaluate(id => window.cogent.fileViewsRequest('fileViews.listDirectory', {
        contextId: id.contextId, directoryId: id.rootId, operationId: crypto.randomUUID()
      }), { contextId: context.contextId, rootId: context.roots[0].id })
      check(listing.entries.some(entry => entry.path === file), '真实 Host listDirectory 返回默认目录内本地文件', listing)
      const search = await evaluate(id => window.cogent.fileViewsRequest('fileViews.search', {
        contextId: id, query: '产品验收', operationId: crypto.randomUUID()
      }), context.contextId)
      check(search.entries.some(entry => entry.path === file), '真实 Host 搜索默认目录内本地文件', search)
      await refreshTree()
      await openTreeFile(fileName, '真实 renderer 文件树显示默认目录产物')
      await wait(() => previewContains(marker), '树中文件经真实 lease 在 renderer 预览')
      // 隐藏 .cogent 祖先不能阻断受管 HTML，但例外只属于已授权的这份目录。
      const htmlName = '默认目录 网页验收.html', htmlTitle = '受管目录 HTML 产品验收'
      writeFileSync(join(cwd, htmlName), '<!doctype html><meta charset="utf-8"><title>' + htmlTitle + '</title><link rel="stylesheet" href="draft-preview.css"><h1 id="draft-html-ready">等待同目录资源</h1><script src="draft-preview.js"></script>')
      writeFileSync(join(cwd, 'draft-preview.js'), 'document.querySelector("#draft-html-ready").textContent="MANAGED_HTML_SCRIPT_READY";document.documentElement.dataset.managedScript="loaded";')
      writeFileSync(join(cwd, 'draft-preview.css'), '#draft-html-ready { color: rgb(12, 34, 56); }')
      await refreshTree()
      await openTreeFile(htmlName, '受管 HTML 出现在真实文件树')
      await wait(() => evaluate(() => !!document.querySelector('[data-file-toolbar] [aria-label="网页预览"]')), '真实 HTML 文件工具栏提供网页预览')
      await evaluate(() => document.querySelector('[data-file-toolbar] [aria-label="网页预览"]').click())
      let htmlGuest
      await wait(async () => {
        for (const guest of webContents.getAllWebContents().filter(value => value.getType() === 'webview' && !value.isDestroyed())) {
          const ready = await guest.executeJavaScript('document.documentElement.dataset.managedScript === "loaded" && document.querySelector("#draft-html-ready")?.textContent === "MANAGED_HTML_SCRIPT_READY" && getComputedStyle(document.querySelector("#draft-html-ready")).color === "rgb(12, 34, 56)"').catch(() => false)
          if (ready) { htmlGuest = guest; return true }
        }
        return false
      }, '隐藏 .cogent 内受管 HTML 经真实 main/Host 预览并加载同目录 JS/CSS')
      check(htmlGuest.getURL().startsWith('cogent-preview:'), 'HTML 使用受控本地预览协议，没有网络导航', htmlGuest.getURL())
      report.managedHtml = { url: htmlGuest.getURL(), htmlName, script: 'loaded', cssColor: 'rgb(12, 34, 56)' }
      writeFileSync(join(config.evidence, 'managed-html.png'), (await win.webContents.capturePage()).toPNG())
      await wait(() => evaluate(title => !!document.querySelector('[aria-label="关闭 ' + title + '"]'), htmlTitle), 'HTML 网页标签标题就绪')
      await evaluate(title => document.querySelector('[aria-label="关闭 ' + title + '"]').click(), htmlTitle)
      await wait(() => Promise.resolve(htmlGuest.isDestroyed()), '关闭受管 HTML 网页标签回收 guest')
      await wait(() => evaluate(selector => !!document.querySelector(`${selector} [data-file-toolbar]`), visibleFilePane), '关闭网页后回到原文件页')
      report.reopenedFileTree = await revealTree()
      await openTreeFile(fileName, '关闭网页后可从文件导航打开原文件')
      await wait(() => previewContains(marker), '关闭网页后原默认目录文件仍可预览')
      const index = join(config.home, 'drafts', draftId + '.json')
      check(existsSync(index), '准备记录与目录内容分开存储')
      await expectDenied('fileViews.acquire', { source: { kind: 'context', contextId: context.contextId, path: index }, operationId: 'private-index' }, '受管根例外不能读取 Host 草稿索引')
      const summary = await evaluate(id => window.cogent.engineRequest('session.create', { draftId: id, title: '默认目录产品验收' }), draftId)
      const retry = await evaluate(id => window.cogent.engineRequest('session.create', { draftId: id }), draftId)
      check(summary.id === retry.id && summary.cwd === cwd && summary.managedWorkspace === true, '同草稿首发接管及重试沿用同会话同目录', { summary, retry })
      await evaluate(id => window.cogent.fileViewsRequest('fileViews.closeContext', { contextId: id }), context.contextId)
      check(existsSync(file), '释放上下文保留真实文件')
      const disposableDraft = 'delete-default-product', disposable = await evaluate(id => window.cogent.fileViewsRequest('fileViews.openContext', { scopeId: 'draft:' + id, draftId: id }), disposableDraft)
      const disposableFile = join(disposable.roots[0].path, '保留.txt')
      writeFileSync(disposableFile, '删除聊天仍保留文件')
      const disposableSession = await evaluate(id => window.cogent.engineRequest('session.create', { draftId: id }), disposableDraft)
      await evaluate(id => window.cogent.engineRequest('session.delete', { sessionId: id }), disposableSession.id)
      check(existsSync(disposableFile), '删除正式会话保留受管目录内文件')
      await expectDenied('fileViews.acquire', { source: { kind: 'context', contextId: disposable.contextId, path: disposableFile }, operationId: 'deleted-context' }, '删会话同时撤销首发前草稿上下文')
      const state = { draftId, sessionId: summary.id, cwd, file, fileName, marker, disposableFile }
      writeFileSync(join(config.evidence, 'state.json'), JSON.stringify(state, null, 2))
      report.state = state
    } else {
      const state = JSON.parse(readFileSync(join(config.evidence, 'state.json'), 'utf8'))
      const sessions = await evaluate(() => window.cogent.engineRequest('session.list', {}))
      check(sessions.length === 1 && sessions[0].id === state.sessionId && sessions[0].cwd === state.cwd && sessions[0].managedWorkspace === true, '真实进程重启恢复会话与原受管目录关联', sessions)
      check(existsSync(state.file) && existsSync(state.disposableFile), '两次正常启动之间保留正式与已删除会话文件')
      const retry = await evaluate(id => window.cogent.engineRequest('session.create', { draftId: id }), state.draftId)
      check(retry.id === state.sessionId && retry.cwd === state.cwd, '重启后草稿创建回执仍幂等')
      await wait(() => evaluate(() => Array.from(document.querySelectorAll('button')).some(button => button.textContent === '默认目录产品验收')), '真实侧栏恢复正式会话')
      await evaluate(() => Array.from(document.querySelectorAll('button')).find(button => button.textContent === '默认目录产品验收').click())
      await wait(() => evaluate(id => document.querySelector('[data-chat-session]')?.dataset.chatSession === id, state.sessionId), '打开重启后的正式会话')
      check(await evaluate(() => document.querySelectorAll('[aria-label="工作区标签页"] [role="tab"]').length === 0), '正式会话目录恢复但旧标签仍为空')
      await openFiles()
      await openTreeFile(state.fileName, '重启后正式会话文件树读取原目录')
      await wait(() => previewContains(state.marker), '重启后原文件经真实链路再次预览')
      check(await evaluate(name => document.querySelector('[aria-label="文件位置"]')?.textContent.includes(name), basename(state.cwd)), '面包屑显示受管实际目录名')
    }
    check(report.modelRequests === 0, '全过程没有启动模型请求')
    writeFileSync(join(config.evidence, `phase-${config.phase}.png`), (await win.webContents.capturePage()).toPNG())
    report.passed = true
  } catch (error) {
    report.error = String(error.stack || error)
    if (win && !win.isDestroyed()) {
      report.dom = await evaluate(() => document.body.innerText.slice(0, 12000)).catch(() => '')
      writeFileSync(join(config.evidence, `phase-${config.phase}-failure.png`), (await win.webContents.capturePage()).toPNG())
    }
  } finally {
    save()
    app.once('will-quit', () => { report.normalQuit = true; save() })
    app.quit()
    setTimeout(() => { report.passed = false; report.error ??= '正常退出超时'; save(); app.exit(2) }, 10000).unref()
  }
}

let child
const phases = []
try {
  for (const phase of [1, 2]) {
    const name = `phase-${phase}`, driverPath = join(temporary, name + '.mjs'), resultPath = join(evidence, name + '.json'), logPath = join(evidence, name + '.log')
    const config = { phase, home, profile, evidence, main: pathToFileURL(resolve('out/main/index.js')).href }
    writeFileSync(driverPath, `(${driver.toString()})(${JSON.stringify(config)});`)
    rmSync(resultPath, { force: true }); writeFileSync(logPath, '')
    const env = { ...process.env, COGENT_HOME: home, HOME: home, USERPROFILE: home, NODE_ENV: 'production' }
    delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL
    child = spawn(electron, [driverPath], { cwd: repository, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', value => appendFileSync(logPath, value))
    child.stderr.on('data', value => appendFileSync(logPath, value))
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      else child.kill('SIGKILL')
    }, 90000)
    let code
    try { code = await new Promise((done, reject) => { child.once('close', done); child.once('error', reject) }) }
    finally { clearTimeout(timeout) }
    const report = existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, 'utf8')) : { phase, passed: false, error: 'Electron 未写入结果' }
    report.exitCode = code; report.timedOut = timedOut
    report.passed &&= code === 0 && !timedOut && report.normalQuit === true && report.modelRequests === 0
    writeFileSync(resultPath, JSON.stringify(report, null, 2)); phases.push(report)
    if (!report.passed) break
  }
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
    else child.kill('SIGKILL')
  }
  const delta = relative(resolve(tmpdir()), resolve(temporary))
  assert.ok(!isAbsolute(delta) && !delta.startsWith('..') && delta.startsWith('cogent-draft-product-'), '只删除本次创建的隔离临时资料')
  rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  const summary = { passed: phases.length === 2 && phases.every(phase => phase.passed), modelRequests: phases.reduce((sum, phase) => sum + (phase.modelRequests ?? 0), 0), checks: phases.reduce((sum, phase) => sum + (phase.checks?.length ?? 0), 0), phases: phases.map(phase => ({ phase: phase.phase, passed: phase.passed, error: phase.error })), sharedIsolatedProfile: true, evidence }
  writeFileSync(join(evidence, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary, null, 2))
  if (!summary.passed) process.exitCode = 1
}
