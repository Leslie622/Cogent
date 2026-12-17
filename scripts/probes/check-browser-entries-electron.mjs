/** 浏览器入口实载矩阵（tests/browser 下全部 *.browser.html）；验证模块、桥桩和自检出口，不替代各专项像素验收。 */
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createServer } from 'vite'
import electron from 'electron'

const directory = mkdtempSync(join(tmpdir(), 'cogent-browser-entries-'))
const evidence = resolve('tmp/browser-entry-matrix')
mkdirSync(evidence, { recursive: true })
const requested = process.argv.slice(2)
const pages = readdirSync('tests/browser', { recursive: true }).filter(file => file.endsWith('.browser.html')).map(file => file.replaceAll('\\', '/')).filter(file => requested.length === 0 || requested.includes(file)).sort()
if (pages.length === 0 || (requested.length > 0 && pages.length !== new Set(requested).size)) throw new Error('未知浏览器验收入口')
const vite = await createServer({ configFile: 'tests/browser-harness.config.ts', server: { host: '127.0.0.1', port: 0 } })
let child

async function driver(config) {
  app.setPath('userData', config.profile)
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
  app.on('window-all-closed', () => {})
  const report = { electron: process.versions.electron, pages: [], passed: true }
  const save = () => writeFileSync(config.result, JSON.stringify(report, null, 2))
  const wait = async (win, source) => {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      const result = await win.webContents.executeJavaScript(source)
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('入口等待超时：' + source)
  }
  await app.whenReady()
  for (const [index, page] of config.pages.entries()) {
    const row = { page, errors: [], passed: false }
    const win = new BrowserWindow({ show: false, width: 1440, height: 1100, webPreferences: { offscreen: true, backgroundThrottling: false, partition: 'entry-matrix-' + index } })
    win.webContents.setFrameRate(60)
    win.webContents.setAudioMuted(true)
    win.webContents.on('console-message', event => { if (event.level === 'error') row.errors.push(event.message) })
    try {
      await win.loadURL(config.base + '/tests/browser/' + page + '?driver')
      if (page.includes('theme.browser')) {
        row.check = await wait(win, 'window.themeResult')
      } else if (page.includes('chat-layout.browser')) {
        row.check = await wait(win, 'window.chatLayoutResult')
      } else if (page.includes('sidebar-animation.browser')) {
        row.check = await wait(win, 'window.sidebarAnimationResult')
      } else if (page.includes('shell-layout.browser')) {
        row.check = await wait(win, '(()=>{const text=document.querySelector("#shell-layout-report")?.textContent;return text&&!text.startsWith("正在")?{passed:text.startsWith("全部通过"),report:text}:null})()')
      } else if (page.includes('notify.browser')) {
        row.check = await wait(win, 'window.notifySoundResult')
      } else if (page.includes('typography.browser')) {
        row.check = await wait(win, '(()=>{const text=document.querySelector("#report")?.textContent;return text&&text!=="运行中"?{passed:text.startsWith("通过"),report:text}:null})()')
      } else if (page.includes('input-group.browser')) {
        await wait(win, 'typeof window.verifyInputGroup==="function"')
        win.webContents.debugger.attach('1.3')
        await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
        await win.webContents.executeJavaScript('window.verifyInputGroup()')
        row.check = await wait(win, '(()=>{const text=document.querySelector("#report")?.textContent;return text&&text!=="运行中"?{passed:text.startsWith("通过"),report:text}:null})()')
      } else {
        const harnesses = {
          'menu-separators': 'window.menuSeparatorHarness',
          capabilities: 'window.capabilityHarness',
          'interface-skins': 'window.interfaceSkinHarness',
          'sidebar-animation': 'window.sidebarPixelHarness',
          'dialog-backdrop': 'window.dialogBackdropHarness',
          console: 'window.verifyConsoleReading',
          'agents.browser': 'window.agentSettingsHarness',
          'subagent-tab.browser': 'window.subagentTabHarness',
          'html-render-reading': 'window.htmlRenderReading'
        }
        const ready = Object.entries(harnesses).find(([name]) => page.includes(name))?.[1] ?? 'document.querySelector("#root")?.childElementCount'
        await wait(win, 'Boolean(' + ready + ')')
        if (page.includes('menu-separators')) await win.webContents.executeJavaScript('window.menuSeparatorHarness.show(14,false,0)')
        if (page.includes('capabilities')) await win.webContents.executeJavaScript('window.capabilityHarness.show("plugins",false,false)')
        row.check = { passed: true, scope: '模块及验收接口可加载' }
      }
      if (page.includes('theme.browser')) {
        row.font = await win.webContents.executeJavaScript('document.fonts.load(\'14px "JetBrains Mono"\', "const value = 1").then(fonts=>({count:fonts.length,loaded:fonts.every(font=>font.status==="loaded")}))')
        if (row.font.count === 0 || !row.font.loaded) throw new Error('打包代码字体未被 Chromium 实际加载')
      }
      row.passed = row.check.passed && row.errors.length === 0
    } catch (error) { row.errors.push(String(error.stack ?? error)) }
    finally { win.destroy() }
    report.passed &&= row.passed
    report.pages.push(row)
    save()
    console.log(JSON.stringify({ page, passed: row.passed, errors: row.errors }))
  }
  save()
  app.exit(report.passed ? 0 : 1)
}

try {
  await vite.listen()
  const base = 'http://127.0.0.1:' + vite.httpServer.address().port
  const config = { pages, base, profile: join(directory, 'profile'), result: join(evidence, requested.length ? 'result-' + requested.join('-').replace(/[^a-zA-Z0-9-]/g, '-') + '.json' : 'result.json') }
  const file = join(directory, 'driver.mjs')
  writeFileSync(file, 'import {app,BrowserWindow} from "electron";import {writeFileSync} from "node:fs";(' + driver.toString() + ')(' + JSON.stringify(config) + ').catch(error=>{console.error(error);app.exit(1)});')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [file], { env, stdio: 'inherit', windowsHide: true })
  process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)) })
} finally {
  if (child && child.exitCode === null) child.kill()
  await vite.close()
  const within = relative(tmpdir(), directory)
  if (within.startsWith('..') || isAbsolute(within) || !within.startsWith('cogent-browser-entries-')) throw new Error('浏览器矩阵临时目录越界')
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
