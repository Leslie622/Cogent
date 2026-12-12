/**
 * 对话内 HTML 可视化的产品完整链路（docs/计划/对话内HTML可视化实现.md §10「完整链路」的桌面一环）：
 * 真产品 main/preload/renderer/Host 与隐藏预览执行器，只有模型端点是替身（本地 SSE，由启动器提供）。
 *
 * 走用户的那条路：在新聊天里输入一句话并发送。
 * - 主会话：模型先预览，按截图改稿再预览，然后发布、收尾。核对工具调用的次序；块在真实对话里挂上 cogent-html://
 *   页面；页面里随包图表库已内联并真的画了出来、受控字体真的载入、文字与正文同源、页面根透明、帧高贴合；
 *   展示与落盘的都是改稿后的那一份。
 * - 子会话：另一段对话里模型派一个子智能体，由子会话自己发布。核对引用经过程直播到达、父对话没有因此多出块、
 *   过程页里能打开这一页、快照的生产会话是子会话而目录在父会话的树里。
 * - 重启（phase=reopen）：同一个 profile 与 COGENT_HOME 再起一次，从「最近」打开会话，历史里的块按引用重新打开
 *   （同一个引用，新文档换新授权），子会话的过程页同样重开。
 * 「预览截图进了模型的下一次请求」「向模型声明了这两个工具」由启动器在模型端点那一侧核对。
 *
 * 同一份驱动有两种启动方式，都不碰真实数据：
 * - 开发构建：check-html-render-product-electron.mjs 把它当 Electron 入口启动（配置经 argv 传 JSON），驱动自己装载 out/ 的产品 main；
 * - 实包：启动器给打包后的 exe 带 --inspect 起动，经主进程检查口把这个文件的源码整段送进去求值（配置先放在
 *   globalThis.__htmlRenderProductConfig 上）。检查口的求值上下文里 import() 不可用，所以这里不写 import，
 *   依赖一律经内建模块入口取；electron 不在 getBuiltinModule 的清单里，经 module.createRequire 取。
 *   产品 main 已经在跑，驱动只接管窗口、观察与操作页面；userData 由启动器的 --user-data-dir 给定。
 * 主窗口放到屏幕外（不激活、不上任务栏），页面的帧回调照常推进；隐藏预览执行器的窗口不受影响。
 */
const require = process.getBuiltinModule('module').createRequire(process.execPath)
const { app, BrowserWindow } = require('electron')
const { existsSync, readFileSync, readdirSync, statSync, writeFileSync } = require('node:fs')
const { join, relative, sep } = require('node:path')

const inline = process.argv.find((arg) => arg.startsWith('{'))
const injected = globalThis.__htmlRenderProductConfig
if (typeof inline !== 'string' && typeof injected !== 'string') throw new Error('缺配置：argv 里没有 JSON，globalThis.__htmlRenderProductConfig 上也没有')
/** 开发构建时配置在 argv；实包经检查口装载时在 globalThis.__htmlRenderProductConfig 上 */
const config = JSON.parse(inline ?? injected)
const packaged = config.packaged === true
const phase = config.phase ?? 'main'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const expect = (condition, message) => { if (!condition) throw new Error(message) }

const OFFSCREEN = { x: -32000, y: -32000, width: 1400, height: 960 }
if (!packaged) {
  app.setPath('userData', config.profile)
  // 屏幕外的窗口会被原生遮挡判定当成不可见而停掉帧回调，所以关掉遮挡判定（Windows）；实包由启动器放在命令行上
  if (process.platform === 'win32') app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
}

// 产品主窗口是启动时建的第一个窗口。它不出现在屏幕上、不抢焦点、不上任务栏：显示时挪到屏幕外，用不激活的方式显示。
const created = new Promise((resolve) => {
  const take = (win) => {
    win.show = () => {
      win.setBounds(OFFSCREEN)
      win.setSkipTaskbar(true)
      win.showInactive()
    }
    win.focus = () => {}
    win.moveTop = () => {}
    // 接手晚了、窗口已经显示过：当场改成不激活并挪到屏幕外
    if (win.isVisible()) {
      win.setFocusable(false)
      win.setBounds(OFFSCREEN)
      win.setSkipTaskbar(true)
    }
    resolve(win)
  }
  const [existing] = BrowserWindow.getAllWindows()
  if (existing !== undefined) take(existing)
  else app.once('browser-window-created', (_event, win) => take(win))
})

const checks = []
const errors = []
let win
let cdp
const started = Date.now()
/** 进度如实打到 stderr：卡在哪一步一眼看得出 */
const mark = (label) => console.error(`[product] +${Date.now() - started}ms ${label}`)
// 主进程里没接住的异常会弹系统对话框把进程挂住：这里改成记下来就退
process.on('uncaughtException', (error) => { mark(`未捕获异常 ${String(error && error.stack || error)}`); app.exit(1) })
const evaluate = (source) => win.webContents.executeJavaScript(source, true)
const wait = async (condition, label, ms = 30_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await condition()
    if (value) {
      checks.push(label)
      return value
    }
    await sleep(100)
  }
  throw new Error(`超时：${label}`)
}
/** 可视化页面的调试会话（跨站 frame 各是一个目标）：按块地址里的授权认页面 */
const frames = new Map()
const onPageSession = (_event, method, params) => {
  if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') frames.set(params.sessionId, { targetId: params.targetInfo.targetId, url: params.targetInfo.url })
  if (method === 'Target.targetInfoChanged') for (const entry of frames.values()) if (entry.targetId === params.targetInfo.targetId) entry.url = params.targetInfo.url
  if (method === 'Target.detachedFromTarget') frames.delete(params.sessionId)
}
const grantOf = (src) => /^cogent-html:\/\/[a-f0-9]{48}/.exec(src ?? '')?.[0]
const pageSession = (src) => [...frames.entries()].find(([, entry]) => grantOf(entry.url) !== undefined && grantOf(entry.url) === grantOf(src))?.[0]
/** 只等条件成立、不记检查项：给探针自己的中间步骤用 */
const until = async (condition, ms = 30_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await condition()
    if (value) return value
    await sleep(100)
  }
  return undefined
}
/** 同一句进度只打一次：轮询里反复出现的错误不刷屏 */
const noted = new Set()
const note = (label) => { if (!noted.has(label)) { noted.add(label); mark(label) } }
const inPage = async (expression, src) => {
  if (grantOf(src) === undefined) return undefined
  const session = await until(() => pageSession(src))
  if (session === undefined) return undefined
  const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session)
  // 页面里的求值抛了错多半是字体一类的资源没送到：照实打出来（同一句只打一次），别让它看上去只是「还没稳定」
  if (exceptionDetails !== undefined) note(`页面内求值出错：${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
  return result?.value
}
/** 宿主文档里关于某个容器中第一个块的事实；块在、页面还没挂上（占位）时回空 */
const hostFacts = (root) => `(() => {
  const body = document.querySelector('.chat-column .md-body')
  const blocks = document.querySelectorAll(${JSON.stringify(`${root} [data-html-render]`)})
  const block = blocks[0]
  if (block === undefined) return null
  const frame = block.querySelector('iframe')
  if (frame === null) return null
  return {
    renderId: block.dataset.htmlRender,
    label: block.getAttribute('aria-label'),
    src: frame.getAttribute('src'),
    sandbox: frame.getAttribute('sandbox'),
    height: Math.round(block.getBoundingClientRect().height),
    font: body === null ? null : getComputedStyle(body).fontFamily,
    blocks: blocks.length,
  }
})()`
/** 页面里面的事实：协议、稿件标记、图表库、画没画出来、根底色、文字外观、受控字体有没有真的载入 */
const PAGE_FACTS = `(async () => {
  await document.fonts.load('20px Inter', 'Quarter 2024')
  await document.fonts.load('20px "HarmonyOS Sans SC"', '季度销量')
  await document.fonts.ready
  const chart = document.getElementById('chart')
  const canvas = chart === null ? null : chart.querySelector('canvas')
  let painted = -1
  if (canvas !== null) {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
    painted = 0
    for (let index = 3; index < data.length; index += 4) if (data[index] > 0) painted++
  }
  // 同一句话分别用随包字体与系统字体量宽：随包字体没载入时两者落到同一处，宽度相等。样本用拉丁字符——汉字在任何字体里都是 1em 宽，量不出差别
  const context = document.createElement('canvas').getContext('2d')
  const width = (font) => { context.font = font; return Math.round(context.measureText('Quarter 2024').width * 100) / 100 }
  const fallback = width('20px sans-serif')
  const body = getComputedStyle(document.body)
  return {
    protocol: location.protocol,
    title: document.title,
    rev: document.body.dataset.rev,
    text: document.body.innerText.slice(0, 120),
    library: typeof echarts,
    canvas: canvas === null ? null : [canvas.width, canvas.height],
    painted,
    rootBackground: getComputedStyle(document.documentElement).backgroundColor,
    font: body.fontFamily,
    color: body.color,
    chartColor: window.cogentTheme === undefined ? null : window.cogentTheme.get('--chart-1'),
    height: Math.ceil(document.documentElement.getBoundingClientRect().height),
    faces: [...document.fonts].map((face) => face.family + ':' + face.status),
    widths: { inter: [width('20px Inter'), fallback], harmony: [width('20px "HarmonyOS Sans SC"'), fallback] },
  }
})()`
const MAIN = '[data-chat-session]'
const COMPOSER = '[contenteditable=true][aria-label=聊天输入框]'
const SEND = '[aria-label=发送]'
/** 探针自己打的一条报错，用来确认控制台报错确实被记下 */
const PROBE = '__product_probe_console__'
const GRANTED = /^cogent-html:\/\/[a-f0-9]{48}\/page\.html/

/** 等某个容器里的第一个块挂上页面、帧高贴合内容，返回宿主与页面两侧的事实 */
const settled = (root, ready, label, ms = 30_000) => wait(async () => {
  const host = await evaluate(hostFacts(root))
  if (host === null || !GRANTED.test(host.src ?? '') || !ready(host)) return false
  const page = await inPage(PAGE_FACTS, host.src)
  if (page === undefined || page === null) return false
  return Math.abs(Math.min(page.height, 20000) - host.height) <= 2 ? { host, page } : false
}, label, ms)
/** 这个会话树里的全部快照：元数据、目录与成品字节 */
const snapshots = (rootSessionId) => {
  const tree = join(config.home, 'html-renders', 'v1', 'sessions', rootSessionId)
  if (!existsSync(tree)) return []
  return readdirSync(tree, { recursive: true }).map(String).filter((name) => name.endsWith('metadata.json')).map((name) => {
    const directory = join(tree, name, '..')
    const documentPath = join(directory, 'document.html')
    return { metadata: JSON.parse(readFileSync(join(tree, name), 'utf8')), directory: relative(tree, directory), bytes: statSync(documentPath).size, document: readFileSync(documentPath, 'utf8') }
  })
}
const shot = (name) => win.webContents.capturePage().then((image) => writeFileSync(join(config.evidence, name), image.toPNG()))
const save = (name, value) => writeFileSync(join(config.evidence, name), JSON.stringify(value, null, 2))

const typedText = () => evaluate(`(document.querySelector(${JSON.stringify(COMPOSER)})?.textContent ?? '').trim()`)
/** 真实的鼠标点击把光标放进编辑器（编辑器刚挂上时 focus() 未必留得住），再输入；输入框收下了才算数 */
const typeAndSend = async (text) => {
  const attempt = async () => {
    if ((await typedText()) !== '') {
      // 上一次没打全：全选删掉再来
      for (const [key, code, windowsVirtualKeyCode, modifiers] of [['a', 'KeyA', 65, 2], ['Backspace', 'Backspace', 8, 0]]) {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, modifiers })
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers })
      }
      await sleep(100)
      if ((await typedText()) !== '') return ''
    }
    const point = await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(COMPOSER)})
      if (node === null) return null
      const rect = node.getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
    })()`)
    if (point === null) return ''
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
    await cdp('Input.insertText', { text })
    await sleep(300)
    return typedText()
  }
  await wait(async () => (await attempt()) === text.trim(), '输入框收下了这句话')
  await wait(() => evaluate(`document.querySelector(${JSON.stringify(SEND)})?.disabled === false`), '发送按钮就绪')
  await evaluate(`document.querySelector(${JSON.stringify(SEND)}).click()`)
  mark('已发送')
}
/** 在「最近」里点开标题恰为这个文字的会话：取文字恰好相等的最内层节点 */
const openSession = (title) => wait(() => evaluate(`(() => {
  const nodes = [...document.querySelectorAll('button, [role="button"], a, li, span, div')].filter((node) => node.textContent.trim() === ${JSON.stringify(title)})
  const target = nodes[nodes.length - 1]
  if (target === undefined) return false
  target.click()
  return true
})()`), `在「最近」里找到会话「${title}」`)
/** 对话里的子智能体行：点它打开过程页（工作区里的一个标签） */
const openProcessPage = () => wait(() => evaluate(`(() => {
  const rows = [...document.querySelectorAll('[aria-label^="打开子智能体"]')]
  const row = rows.find((node) => node.getBoundingClientRect().height > 0) ?? rows[0]
  if (row === undefined) return false
  row.click()
  return true
})()`), '点开子智能体的过程页')
/** 工具调用、引用、回合起止都从真实事件里读 */
const installRecorder = () => evaluate(`(() => {
  window.__htmlProduct = { steps: [], seen: [], runs: [], child: [], childRuns: [] }
  const brief = (value) => String(typeof value === 'string' ? value : JSON.stringify(value ?? null)).slice(0, 80)
  window.cogent.onEngineEvent((event) => {
    const record = window.__htmlProduct
    const params = event.params ?? {}
    // 子会话的过程直播：外层是父会话与子会话 id，内层才是子会话自己的事件
    if (event.method === 'subagents.stream') {
      const inner = params.event
      if (inner === undefined) return
      if (inner.method === 'tool.started' && (inner.params.name === 'html_preview' || inner.params.name === 'html_render')) record.steps.push({ sessionId: params.sessionId, own: false, name: inner.params.name })
      if (inner.method === 'tool.completed') {
        if (inner.params.htmlRender !== undefined) record.child.push({ subagentId: params.subagentId, reference: inner.params.htmlRender })
      }
      if (inner.method === 'run.completed' || inner.method === 'run.failed') record.childRuns.push(inner.method)
      return
    }
    if (event.method === 'run.started') record.runs.push({ sessionId: params.sessionId, method: 'run.started', origin: params.origin ?? null, input: params.input?.text ?? '' })
    if (event.method === 'run.completed' || event.method === 'run.failed') record.runs.push({ sessionId: params.sessionId, method: event.method, message: params.message ?? '' })
    // 工具名在 tool.started 上；tool.completed 带的是结果摘要，发布的那一次还带着引用
    if (event.method === 'tool.started' && (params.name === 'html_preview' || params.name === 'html_render' || params.name === 'subagent')) record.steps.push({ sessionId: params.sessionId, own: true, name: params.name })
    if (event.method === 'tool.completed') {
      record.seen.push(brief(params.summary))
      if (params.htmlRender !== undefined) record.steps.push({ sessionId: params.sessionId, own: true, name: '引用到达' })
    }
  })
  return true
})()`)
const state = async () => JSON.parse(await evaluate('JSON.stringify(window.__htmlProduct)'))
/** 过程直播的外层带的是父会话 id：按「是这个会话自己调的」分开数 */
const namesOf = (record, sessionId, own = true) => record.steps.filter((step) => step.sessionId === sessionId && step.own === own).map((step) => step.name)

/** 首次启动：模型端点是替身，先把它配成当前模型，重载让设置水合 */
const configureProvider = async () => {
  await evaluate(`(async () => {
    await window.cogent.setCustomProviders([{ id: 'custom/product-test', name: '可视化验收模型', baseUrl: ${JSON.stringify(config.endpoint)}, models: [], modelDefs: [{ id: 'product-test', reasoning: false, input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096 }] }], [])
    await window.cogent.setApiKey('custom/product-test', 'isolated-product-test')
    await window.cogent.saveSettings({ activeProviderId: 'custom/product-test', activeModelId: 'product-test', thinkingLevel: 'off' })
    return true
  })()`)
  const loaded = new Promise((done) => win.webContents.once('did-finish-load', done))
  win.reload()
  await loaded
  mark('重载完（设置已水合）')
  await wait(() => evaluate(`document.querySelector(${JSON.stringify(COMPOSER)}) !== null`), '新聊天的输入框就绪')
}

/** 实包里与本功能相关的落点：图表库清单在 resources 下，受控字体的构建产物在 app.asar 里 */
const packageFacts = () => {
  if (!packaged) return undefined
  const library = join(process.resourcesPath, 'html-render')
  const assets = join(app.getAppPath(), 'out', 'renderer', 'assets')
  return {
    isPackaged: app.isPackaged,
    version: app.getVersion(),
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    library: existsSync(join(library, 'manifest.json')) ? readdirSync(library).sort() : null,
    fonts: existsSync(assets) ? readdirSync(assets).filter((name) => /^(?:InterVariable|HarmonyOS_Sans_SC_(?:Regular|Medium|Bold)|JetBrainsMonoVariable)-/.test(name)).sort() : null,
  }
}

/** 首次启动走完的一条链：主会话（预览 → 改稿再预览 → 发布）与子会话（子智能体自己发布） */
const mainFlow = async () => {
  await configureProvider()
  await installRecorder()

  // —— 主会话 ——
  await typeAndSend(config.prompt)
  const flow = await wait(async () => {
    const current = await state()
    const first = current.steps[0]
    const ended = first === undefined ? undefined : current.runs.find((run) => run.sessionId === first.sessionId && (run.method === 'run.completed' || run.method === 'run.failed'))
    return ended === undefined ? false : current
  }, '主会话回合结束', 120_000)
  mark(`看到的工具结果：${JSON.stringify(flow.seen)}`)
  const sessionId = flow.steps[0].sessionId
  const ended = flow.runs.find((run) => run.sessionId === sessionId && (run.method === 'run.completed' || run.method === 'run.failed'))
  expect(JSON.stringify(namesOf(flow, sessionId)) === JSON.stringify(['html_preview', 'html_preview', 'html_render', '引用到达']), `工具调用次序或引用不对：${JSON.stringify(flow.steps)}`)
  expect(ended.method === 'run.completed', `主会话的回合没有正常结束：${JSON.stringify(ended)}`)
  checks.push('主会话先预览、按截图改稿再预览，然后发布，发布的结果带着引用到达，回合正常结束')
  const { host, page } = await settled(MAIN, () => true, '主会话的帧高贴合页面内容')
  mark('主会话的块已稳定')
  expect(GRANTED.test(host.src) && host.sandbox === 'allow-scripts' && host.blocks === 1, `页面地址、sandbox 或块数不对：${host.src}，${host.sandbox}，${host.blocks} 块`)
  checks.push('对话里一个块，装的是 cogent-html:// 的授权页面，sandbox 只给脚本')
  expect(host.label === `可视化：${config.titles.block}`, `块的标题不对：${host.label}`)
  expect(page.library === 'object' && page.canvas !== null && page.painted > 2000, `随包图表库没有内联或没有画出来：${JSON.stringify(page)}`)
  checks.push('随包图表库内联进页面，图表真的画了出来')
  expect(page.rev === '2' && page.title === config.revised.title, `展示的不是改稿后的那一份：${JSON.stringify({ rev: page.rev, title: page.title })}`)
  expect(page.rootBackground === 'rgba(0, 0, 0, 0)' && page.font === host.font, `页面根铺了底色或文字与正文不同源：${page.rootBackground}，${page.font} ≠ ${host.font}`)
  checks.push('展示的是改稿后的那一份；页面根透明，文字与正文同源')
  const fontsLoaded = page.faces.some((face) => face.endsWith(':loaded')) && !page.faces.some((face) => face.endsWith(':error'))
  expect(fontsLoaded && page.widths.inter[0] !== page.widths.inter[1] && page.widths.harmony[0] !== page.widths.harmony[1], `受控字体没有真的载入：${JSON.stringify({ faces: page.faces, widths: page.widths })}`)
  checks.push('受控字体真的载入：同一句话用随包字体与系统字体量出来不一样宽')
  await shot('shot-product.png')

  const own = snapshots(sessionId)
  expect(own.length === 1 && own[0].metadata.producerSessionId === sessionId && own[0].metadata.renderId === host.renderId, `主会话的快照不对：${JSON.stringify(own.map((entry) => entry.metadata))}`)
  const published = own[0]
  expect(published.document.includes('data-rev="2"') && !published.document.includes('data-rev="1"'), '落盘的不是改稿后的那一份')
  expect(published.document.length > 500_000 && published.document.includes('id="cogent-theme"') && !published.document.includes('cdn.jsdelivr.net'), '成品页面没有内联图表库或主题样式')
  checks.push('快照落盘：元数据与块一致，落盘的是改稿后的那一份，图表库与主题样式都在成品里')

  // —— 子会话：另一段对话里派一个子智能体 ——
  await evaluate("document.querySelector('[aria-label=\"新建聊天\"]').click()")
  await wait(() => evaluate(`document.querySelector(${JSON.stringify(COMPOSER)}) !== null && document.querySelector('[data-chat-session]') === null`), '回到新聊天')
  await typeAndSend(config.childPrompt)
  const childFlow = await wait(async () => {
    const current = await state()
    const start = current.runs.find((run) => run.method === 'run.started' && run.input.includes(config.markers.child))
    if (start === undefined) return false
    // 派出后的回合先结束；子会话完成后父会话再起一个结算回合，等它也结束
    const runs = current.runs.filter((run) => run.sessionId === start.sessionId)
    const settle = runs.findIndex((run) => run.method === 'run.started' && run.origin?.kind === 'subagent')
    return settle < 0 ? false : runs.slice(settle + 1).some((run) => run.method === 'run.completed' || run.method === 'run.failed') ? current : false
  }, '子会话完成、父会话的结算回合结束', 120_000)
  mark('子会话的过程走完')
  const parent = childFlow.runs.find((run) => run.method === 'run.started' && run.input.includes(config.markers.child)).sessionId
  expect(JSON.stringify(namesOf(childFlow, parent)) === JSON.stringify(['subagent']) && JSON.stringify(namesOf(childFlow, parent, false)) === JSON.stringify(['html_render']), `父会话与子会话的工具调用不对：${JSON.stringify(childFlow.steps)}`)
  expect(childFlow.child.length === 1 && childFlow.child[0].reference.title === config.titles.childBlock && childFlow.childRuns.includes('run.completed'), `子会话没有自己发布或没有正常结束：${JSON.stringify({ child: childFlow.child, runs: childFlow.childRuns })}`)
  const childId = childFlow.child[0].subagentId
  expect(childId !== parent, `子会话的 id 不对：${childId}`)
  checks.push('子会话用自己的工具发布：引用经过程直播到达，父会话只派出子智能体、没有自己发布')
  expect(await evaluate("document.querySelectorAll('[data-chat-session] [data-html-render]').length") === 0, '子会话发布的页面出现在了父对话里')
  checks.push('子会话的成果不进父对话：父对话里没有多出块')
  await openProcessPage()
  const CHILD = `[data-subagent-tab="${childId}"]`
  const publishedByChild = childFlow.child[0].reference
  const childPage = await settled(CHILD, (facts) => facts.renderId === publishedByChild.renderId, '过程页里子会话发布的页面打开，帧高贴合内容', 60_000)
  mark('过程页里的页面已稳定')
  expect(GRANTED.test(childPage.host.src) && childPage.host.sandbox === 'allow-scripts', `过程页里的页面地址或 sandbox 不对：${childPage.host.src}，${childPage.host.sandbox}`)
  expect(childPage.host.label === `可视化：${config.titles.childBlock}` && childPage.page.text.includes(config.titles.childBlock) && childPage.page.library === 'object' && childPage.page.painted > 2000, `过程页里的页面不对：${JSON.stringify({ label: childPage.host.label, text: childPage.page.text, painted: childPage.page.painted })}`)
  checks.push('过程页里能打开子会话发布的页面（按会话树的根拿到授权）')
  await shot('shot-product-child.png')
  const inTree = snapshots(parent).filter((entry) => entry.metadata.producerSessionId === childId)
  expect(inTree.length === 1 && inTree[0].metadata.rootSessionId === parent && inTree[0].metadata.renderId === publishedByChild.renderId && inTree[0].directory.split(sep)[0] === childId, `子会话的快照不对：${JSON.stringify(inTree.map((entry) => ({ metadata: entry.metadata, directory: entry.directory })))}`)
  checks.push('子会话的快照落在父会话的树里，生产会话记的是子会话')
  const related = errors.filter((message) => /cogent-html|可视化|html-render/i.test(message))
  expect(related.length === 0, `主窗口控制台有与本功能相关的报错：${JSON.stringify(related)}`)
  checks.push('主窗口控制台没有与本功能相关的报错')

  return {
    main: { sessionId, renderId: host.renderId, src: host.src, host, page, toolResults: flow.seen, snapshot: { metadata: published.metadata, bytes: published.bytes } },
    child: { sessionId: parent, subagentId: childId, renderId: publishedByChild.renderId, src: childPage.host.src, host: childPage.host, page: childPage.page, snapshot: { metadata: inTree[0].metadata, directory: inTree[0].directory, bytes: inTree[0].bytes } },
  }
}

/** 重启后（同一个 profile 与 COGENT_HOME）：历史里的块按引用重新打开 */
const reopenFlow = async () => {
  const { expected } = config
  await wait(() => evaluate("document.querySelector('[aria-label=\"新建聊天\"]') !== null"), '应用界面就绪')
  await openSession(expected.main.title)
  const main = await settled(MAIN, (facts) => facts.renderId === expected.main.renderId && facts.src !== expected.main.src, '重启后主会话历史里的块重新打开，同一个引用换了新授权', 60_000)
  expect(main.page.rev === '2' && main.page.library === 'object' && main.page.painted > 2000, `重启后打开的页面不对：${JSON.stringify({ rev: main.page.rev, painted: main.page.painted })}`)
  checks.push('重启后打开的仍是改稿后的那一份，图表照常画出来')
  await shot('shot-reopen.png')
  await openSession(expected.child.title)
  await openProcessPage()
  await settled(`[data-subagent-tab="${expected.child.subagentId}"]`, (facts) => facts.renderId === expected.child.renderId, '重启后子会话的过程页同样重新打开', 60_000)
}

// 入口模块的顶层 await 不结束，Electron 就不发 ready，产品 main 的启动链也就永远等不到：主体放进一个不等待的异步函数
mark(`${packaged ? `实包 ${app.isPackaged ? '' : '（app.isPackaged 为假）'}${app.getVersion()}，` : '开发构建，'}phase=${phase}，COGENT_HOME ${process.env.COGENT_HOME}，userData ${app.getPath('userData')}`)
void (async () => {
  try {
    // 开发构建：产品 main 由这里装载；实包：产品 main 已经在跑
    if (!packaged) await import(config.mainUrl)
    win = await created
    if (win.webContents.isLoadingMainFrame()) await new Promise((done) => win.webContents.once('did-finish-load', done))
    // 这个事件 Electron 同时发新旧两种签名：旧的第二个参数是数字（0–3），新的第二个参数是带 level 的对象
    win.webContents.on('console-message', (_event, level, message) => {
      const isError = typeof level === 'number' ? level >= 3 : level?.level === 'error'
      if (isError) errors.push(String(typeof level === 'number' ? message : level.message))
    })
    win.webContents.debugger.attach('1.3')
    cdp = (method, params, sessionId) => sessionId === undefined ? win.webContents.debugger.sendCommand(method, params) : win.webContents.debugger.sendCommand(method, params, sessionId)
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    win.webContents.debugger.on('message', onPageSession)
    await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
    await wait(() => evaluate('typeof window.cogent === "object"'), '产品 preload 就绪')
    mark('preload 就绪')
    // 先确认这条通道真的在记：打一条探针自己的报错，记到了再划掉，否则后面的「没有相关报错」说明不了问题
    for (let tries = 0; tries < 100 && !errors.includes(PROBE); tries += 1) {
      await evaluate(`console.error(${JSON.stringify(PROBE)})`)
      await sleep(50)
    }
    expect(errors.includes(PROBE), '主窗口控制台的报错没有被记到')
    errors.splice(errors.indexOf(PROBE), 1)

    let result
    if (phase === 'reopen') {
      await reopenFlow()
      result = { passed: true, electron: process.versions.electron, chromium: process.versions.chrome, checks, errors }
      save('reopen.json', result)
      console.log(JSON.stringify(result, null, 2))
      // 用户点关闭按钮的那条路：关主窗口应用就该退出（隔离设置是 quit 档）。被残留的隐藏窗口拖住不退算失败。
      // 结果先落盘再关窗：正常情况下进程随关门退出，来不及回头写文件；退出码由启动器核对。
      const quit = new Promise((done) => {
        const timer = setTimeout(() => done(false), 8_000)
        app.once('will-quit', () => { clearTimeout(timer); done(true) })
      })
      mark('关主窗口')
      win.close()
      if (await quit) return
      const left = BrowserWindow.getAllWindows().map((window) => `${window.isVisible() ? '可见' : '隐藏'} ${window.webContents.getURL().slice(0, 60)}`)
      const stuck = { ...result, passed: false, error: `关主窗口后 8 秒内应用没有退出，剩下的窗口：${JSON.stringify(left)}` }
      save('reopen.json', stuck)
      console.error(JSON.stringify(stuck, null, 2))
      app.exit(1)
      return
    } else {
      const flow = await mainFlow()
      result = { passed: true, electron: process.versions.electron, chromium: process.versions.chrome, packaged: packageFacts(), checks, ...flow, errors }
    }
    save(phase === 'reopen' ? 'reopen.json' : 'result.json', result)
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    const result = { passed: false, checks, errors, error: String(error && error.message || error), stack: String(error && error.stack || '') }
    if (win !== undefined && !win.isDestroyed()) await win.webContents.capturePage().then((image) => writeFileSync(join(config.evidence, 'failure.png'), image.toPNG())).catch(() => {})
    save(phase === 'reopen' ? 'reopen.json' : 'result.json', result)
    console.error(JSON.stringify(result, null, 2))
  } finally {
    app.quit()
  }
})()
