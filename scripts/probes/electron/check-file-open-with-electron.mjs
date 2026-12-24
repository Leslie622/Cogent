/** 真实产品菜单的异步宽度回归：只固定原生文件选择与查询返回时机，预览仍走 main/Host。 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import electron from 'electron'

async function probe({ profile, entry, evidence, files }) {
  const { app, BrowserWindow, dialog, ipcMain } = await import('electron')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  app.setPath('userData', profile)
  BrowserWindow.prototype.show = function () {}
  const checks = [], cases = [], errors = []
  const created = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message) })
    win.webContents.on('did-fail-load', (_event, code, description) => errors.push(code + ': ' + description))
    resolve(win)
  }))
  let win, releaseQuery, querySeen = false, scenario
  let selectedFile = files[0]
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedFile] })
  // 真实查询先核窗口与租约；门闩确保每个场景都经历骨架。夹具只替换应用返回值，不点击外部应用。
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, listener) => handle(channel, async (event, payload, ...args) => {
    if (channel !== 'fileViews:request' || payload?.method !== 'fileViews.openWithApps') return listener(event, payload, ...args)
    querySeen = true
    const currentScenario = scenario
    const gate = new Promise(resolve => { releaseQuery = resolve })
    const result = await listener(event, payload, ...args)
    await gate
    if (currentScenario.failure) throw new Error('probe: association query failed')
    return currentScenario.apps === undefined ? result : { apps: currentScenario.apps }
  })
  const evaluate = (fn, ...args) => win.webContents.executeJavaScript('(' + fn.toString() + ')(' + args.map(value => JSON.stringify(value)).join(',') + ')', true)
  const wait = async (condition, label) => {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      if (await condition()) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('超时：' + label)
  }
  const click = async selector => {
    await wait(() => evaluate(selector => {
      const element = document.querySelector(selector)
      return !!element && !element.disabled && !element.closest('[inert]')
    }, selector), selector)
    await evaluate(selector => document.querySelector(selector).click(), selector)
  }
  const settleMenu = () => evaluate(async () => {
    const menu = document.querySelector('[role=menu]')
    await Promise.all(menu.getAnimations().map(animation => animation.finished.catch(() => {})))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const geometry = () => evaluate(() => {
    const menu = document.querySelector('[role=menu]'), rect = menu.getBoundingClientRect()
    return { width: rect.width, layoutWidth: menu.offsetWidth, left: rect.left, right: rect.right, viewport: innerWidth,
      overflow: menu.scrollWidth > menu.clientWidth,
      skeletons: menu.querySelectorAll('[data-slot=menu-skeleton]').length,
      items: [...menu.querySelectorAll('[role=menuitem]')].map(item => item.textContent),
      labels: [...menu.querySelectorAll('[role=menuitem] span[title]')].map(label => ({ name: label.title, clipped: label.scrollWidth > label.clientWidth, textOverflow: getComputedStyle(label).textOverflow })) }
  })
  try {
    await import(entry)
    win = await created
    win.setSize(1200, 900)
    await wait(() => evaluate(() => !!document.querySelector('[data-home-split]') && typeof window.cogent === 'object'), '产品首页与 preload 就绪')
    await click('[aria-label=展开标签页区]')
    await click('[aria-label=打开文件导航]')
    const appId = 'file-app:' + '1'.repeat(64)
    const longName = 'Long Application Name '.repeat(8)
    const scenarios = [
      { name: 'system', fontSize: 14 },
      { name: 'short', fontSize: 14, apps: [{ id: appId, name: 'VS Code', isDefault: true }] },
      { name: 'long', fontSize: 16, apps: [{ id: appId, name: longName, isDefault: true }] },
      { name: 'empty', fontSize: 14, apps: [] },
      { name: 'failure', fontSize: 14, failure: true }
    ]
    for (let index = 0; index < scenarios.length; index++) {
      scenario = scenarios[index]
      selectedFile = files[index]
      querySeen = false
      releaseQuery = undefined
      await evaluate(size => document.documentElement.style.setProperty('--ui-font-size', size + 'px'), scenario.fontSize)
      if (index > 0) {
        await evaluate(() => document.querySelector('[data-file-workspace] [aria-label=文件操作]').click())
        await wait(() => evaluate(() => !document.querySelector('[role=menu]')), '关闭上一个菜单')
        await click('[aria-label=新建标签页]')
        await click('[aria-label=打开文件导航]')
      }
      await click('[data-file-workspace] [aria-label=打开文件]')
      await wait(() => evaluate(name => document.querySelector('[data-file-toolbar] [aria-current=page]')?.textContent === name && !!document.querySelector('[data-file-preview] [data-markdown-mode]'), selectedFile.split(/[\\/]/).at(-1)), scenario.name + ': 真实文件预览')
      await click('[data-file-workspace] [aria-label=文件操作]')
      await wait(() => querySeen && evaluate(() => document.querySelectorAll('[data-slot=menu-skeleton]').length === 3), scenario.name + ': 三行骨架')
      await settleMenu()
      const before = await geometry()
      const samples = [before]
      releaseQuery()
      releaseQuery = undefined
      await wait(() => evaluate(() => document.querySelectorAll('[data-slot=menu-skeleton]').length === 0), scenario.name + ': 查询完成')
      for (let sample = 0; sample < 5; sample++) { samples.push(await geometry()); await new Promise(resolve => setTimeout(resolve, 40)) }
      const after = samples.at(-1)
      if (samples.some(sample => Math.abs(sample.width - before.width) > 0.5 || Math.abs(sample.right - before.right) > 0.5)) throw new Error(scenario.name + ': 菜单横向移动 ' + JSON.stringify(samples))
      if (samples.some(sample => sample.overflow || sample.left < -0.5 || sample.right > sample.viewport + 0.5)) throw new Error(scenario.name + ': 菜单超出可用宽度 ' + JSON.stringify(samples))
      if (Math.abs(after.width - 256) > 0.5) throw new Error(scenario.name + ': 菜单宽度应为 256px，实际 ' + after.width)
      const actions = ['在资源管理器中打开', '另存为…', '复制绝对路径', '复制相对路径']
      if (JSON.stringify(after.items.slice(-4)) !== JSON.stringify(actions)) throw new Error(scenario.name + ': 文件动作与 zcode 不一致 ' + JSON.stringify(after.items))
      const extra = ['编辑器打开', '编辑当前原文件', '配置编辑器…', '重新加载', '文件信息', '打开本地文件…', '预览当前原文件']
      if (after.items.some(item => extra.includes(item))) throw new Error(scenario.name + ': 出现额外菜单项 ' + JSON.stringify(after.items))
      if (scenario.name.includes('long') && !after.labels.some(label => label.name === longName && label.clipped && label.textOverflow === 'ellipsis')) throw new Error(scenario.name + ': 长名称没有省略或丢失完整提示')
      cases.push({ name: scenario.name, fontSize: scenario.fontSize, before, after, samples })
      checks.push(scenario.name + ': ' + before.width + 'px → ' + after.width + 'px')
    }
    if (errors.length > 0) throw new Error('Renderer 报错：' + errors.join('\n'))
    const result = { passed: true, electron: process.versions.electron, checks, cases, errors }
    writeFileSync(join(evidence, 'result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify({ passed: true, checks, errors }, null, 2))
  } catch (error) {
    const result = { passed: false, checks, cases, errors, error: String(error), stack: error.stack }
    writeFileSync(join(evidence, 'result.json'), JSON.stringify(result, null, 2))
    if (win) await win.webContents.capturePage().then(image => writeFileSync(join(evidence, 'failure.png'), image.toPNG())).catch(() => {})
    console.error(result.error)
  } finally { releaseQuery?.(); app.quit() }
}

const root = mkdtempSync(join(tmpdir(), 'cogent-open-with-electron-'))
const home = join(root, 'home'), workspace = join(root, 'workspace'), evidence = resolve('tmp/open-with-electron')
for (const directory of [home, workspace, evidence]) mkdirSync(directory, { recursive: true })
rmSync(join(evidence, 'result.json'), { force: true })
writeFileSync(join(home, 'settings.json'), JSON.stringify({ version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false }))
const files = Array.from({ length: 5 }, (_, index) => join(workspace, 'notes-' + index + '.md'))
for (const file of files) writeFileSync(file, '# 打开方式宽度验收\n\n正文。\n')
const driver = join(root, 'driver.mjs')
writeFileSync(driver, '(' + probe.toString() + ')(' + JSON.stringify({ profile: join(root, 'profile'), entry: pathToFileURL(resolve('out/main/index.js')).href, evidence, files }) + ')')
let child
try {
  const env = { ...process.env, COGENT_HOME: home }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  child = spawn(electron, [driver], { cwd: process.cwd(), stdio: 'inherit', windowsHide: true, env })
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  if (exitCode !== 0) throw new Error('驱动异常退出：' + exitCode)
  process.exitCode = JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8')).passed ? 0 : 1
} finally {
  if (child && child.exitCode === null) child.kill()
  const boundary = relative(tmpdir(), root)
  if (isAbsolute(boundary) || boundary.startsWith('..') || !boundary.startsWith('cogent-open-with-electron-')) throw new Error('临时目录边界错误：' + root)
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
