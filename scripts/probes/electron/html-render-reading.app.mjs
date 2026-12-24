/**
 * Electron 40 真壳：对话内 HTML 可视化的阅读检查（docs/计划/对话内HTML可视化实现.md §10「真 Electron 阅读」）。
 *
 * 装配：vite 夹具（tests/browser-harness.config.ts）提供真实的渲染层页面（真实滚动壳、对话流与块组件，还原的外壳）；
 * Host 是替身（按 renderId 发放冻结页面），展示协议、专属 IPC 与 preload 都是真的。驱动经 window.htmlRenderReading
 * 驱动页面，用真实输入（滚轮、点击、按键）检查页内交互；截图与报告落 tmp/html-render-reading/。
 * 由 check-html-render-reading.mjs 打包并启动；不写真实会话。输入经 CDP 发出：可视化页面是独立来源（跨站 frame），
 * sendInputEvent 到不了它；按下、松开与按键还要发给那个页面自己的调试会话。
 * 性能验收（§10）在同一页里做，分两种窗口。默认离屏窗口 60fps 定帧：跑功能检查，另记首次可见耗时、内存、进程数与回收；
 * HTML_RENDER_READING_SURFACE=window（npm run test:html-render-perf）是真窗口，放到屏幕外，只跑滚动帧间隔的对照——
 * 离屏窗口的帧时钟是定时器给的，后台会被系统降速，掉帧数字不代表产品。两种模式都拿「去掉全部块」当无本功能的基线。
 */
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { HtmlRenderDisplay } from '../../../src/electron/main/html-render/display-protocol'
import { HtmlRenderFonts } from '../../../src/electron/main/html-render/fonts'
import { createHtmlRenderDisplay, registerHtmlRenderIpc } from '../../../src/electron/main/ipc/html-render'
import { registerTrustedContents } from '../../../src/electron/main/ipc/trusted'
import { loadHtmlRenderLibraryCatalog } from '../../../src/host/runtime/html-render/libraries'
import { prepareHtmlPage } from '../../../src/host/runtime/html-render/prepare'

const out = resolve('tmp/html-render-reading')
/** 夹具服务端口由启动器给定 */
const FIXTURE_URL = `http://127.0.0.1:${Number(process.argv[2]) || 5192}/tests/browser/home/html-render-reading.browser.html`
const PAGE_COUNT = 25
/** 默认离屏窗口；设 HTML_RENDER_READING_SURFACE=window 改用真窗口（产品的合成路径），放在屏幕外、不抢焦点、不上任务栏。
 * 用来对照：离屏窗口走软件合成，性能数字未必是产品的。 */
const WINDOWED = process.env.HTML_RENDER_READING_SURFACE === 'window'
/** HTML_RENDER_READING_TRACE=1：记下 Main 每一次摘除展示授权的来路（授权账目对不上时定位） */
const TRACE = process.env.HTML_RENDER_READING_TRACE === '1'
/** 帧高上限：超过转帧内滚动（协议 HTML_RENDER_LIMITS.maxFitHeight） */
const FRAME_CAP = 20_000
/** 读者在页面里操作过之后这段时间内页面长高，算作这次操作的结果（HtmlRenderBlock 的 INTERACTION_WINDOW_MS） */
const INTERACTION_WINDOW_MS = 4000
/** 与夹具共用的引用 ID 规则（tests/browser/home/html-render-reading.browser.tsx） */
const renderId = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const expect = (condition, message) => { if (!condition) throw new Error(message) }

// 页面里的回报脚本：装载次数、主题变化次数、此刻的主题与几何；并接受驱动的指令（只认父窗口）。
// 内联脚本写法：不含 </script、<!--、反引号与视口高度单位
const PROBE = (id) => `<script>(function(){
var ID=${JSON.stringify(id)},BOOT=Date.now(),LOADED=0,loads=0,changes=0,escapes=0,pointer=[];
// used 是取用明暗（light-dark() 实际解析到哪一边），prefersDark 是页内 prefers-color-scheme 媒体查询的结论
function theme(){var s=getComputedStyle(document.documentElement),e=document.createElement('i'),u;e.style.cssText='color:light-dark(rgb(250, 251, 249),rgb(18, 17, 17))';document.documentElement.appendChild(e);u=getComputedStyle(e).color;e.remove();return {color:s.color,bg:s.backgroundColor,font:s.fontFamily,size:s.fontSize,scheme:s.colorScheme,used:u==='rgb(18, 17, 17)'?'dark':u==='rgb(250, 251, 249)'?'light':u,prefersDark:matchMedia('(prefers-color-scheme: dark)').matches,chart1:window.cogentTheme?window.cogentTheme.get('--chart-1'):null,background:window.cogentTheme?window.cogentTheme.get('--background'):null}}
function facts(extra){var r=document.documentElement;parent.postMessage({htmlRenderProbe:Object.assign({id:ID,boot:BOOT,loaded:LOADED,innerWidth:innerWidth,innerHeight:innerHeight,scrollHeight:r.scrollHeight,content:r.scrollHeight>r.clientHeight?Math.ceil(r.scrollHeight):Math.ceil(r.getBoundingClientRect().height),scrollTop:r.scrollTop,loads:loads,changes:changes,escapes:escapes,pointer:pointer,theme:theme()},extra||{})},"*")}
addEventListener('load',function(){loads++;LOADED=Date.now();facts()});
addEventListener('cogent:themechange',function(){changes++;requestAnimationFrame(facts)});
addEventListener('keydown',function(e){if(e.isTrusted&&e.key==='Escape'){escapes++;facts()}},true);
['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(t){addEventListener(t,function(e){if(e.isTrusted)pointer.push(t+':'+e.target.tagName+'#'+e.target.id)},{capture:true})});
addEventListener('message',function(e){
var d=e.data,c,x=null;
if(e.source!==parent||!d||!d.htmlRenderProbeCommand)return;
c=d.htmlRenderProbeCommand;
if(c.name==='rect'){x=document.querySelector(c.arg);x=x?x.getBoundingClientRect():null;x={rect:x?{left:x.left,top:x.top,width:x.width,height:x.height}:null}}
else if(c.name==='huge'){window.__setMore(true,'auto');document.getElementById('space').style.height='25000px'}
else if(c.name==='collapse'){document.getElementById('space').style.height='0px';window.__setMore(false)}
else if(c.name==='scrollIntoView'){x=document.getElementById('target');x.scrollIntoView({block:'center'});x={scrolled:document.documentElement.scrollTop}}
else if(c.name==='flood'){for(var i=0;i<5000;i++)parent.postMessage({jsonrpc:'2.0',method:'cogent/size',params:{height:300+i}},'*');parent.postMessage({jsonrpc:'2.0',method:'cogent/size',params:{height:document.documentElement.scrollHeight}},'*')}
x=x||{};x.reply=c.name;setTimeout(function(){facts(x)},150);
});
facts();
})();</script>`

const ROWS = Array.from({ length: 6 }, (_, index) => `<div class="row"><span>明细 ${index + 1}</span><span>${120 + index * 17} 件</span></div>`).join('')

/** 带图表、可展开明细与（可选）登记图片的页面：检查主题、交互改高、图片放大与页内 scrollIntoView */
function richPage(index, title, image) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>
.card{border:1px solid var(--border);border-radius:var(--radius);padding:12px;margin:0 0 12px;background:var(--card);color:var(--card-foreground)}
h2{margin:0 0 8px;font-size:18px}
p{margin:0 0 8px}
.chart{height:240px}
.note{color:var(--muted-foreground);background:var(--muted);padding:6px 8px;border-radius:calc(var(--radius) / 2)}
#more{overflow:hidden;height:0px}
.row{display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border)}
img{display:block;margin-top:8px;border-radius:var(--radius)}
button{font:inherit;color:var(--primary);background:var(--accent);border:0;border-radius:var(--radius);padding:4px 10px;cursor:pointer}
</style>
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>
</head><body>
<h2>${title}</h2>
<p>示例页面：文字、卡片与图表跟随应用主题，切换明暗不重载。</p>
<div class="card"><div id="chart" class="chart"></div></div>
<div id="gap" style="height:6px"></div>
<div class="card"><span class="note">说明：数据为演示用。</span>${image ? '<img alt="示例图片" width="180" src="probe.png">' : ''}</div>
<div class="card"><p>明细（点按钮展开）。</p><button id="toggle" type="button">展开明细</button><div id="more">${ROWS}<div id="space"></div><div id="target" style="padding:24px;text-align:center">页内目标</div></div></div>
<script>
var chart=echarts.initCogent(document.getElementById('chart'),function(){return {animation:false,title:{text:'销量',left:'center'},xAxis:{type:'category',data:['一季度','二季度','三季度','四季度']},yAxis:{type:'value'},series:[{type:'bar',data:[120,200,150,80]},{type:'line',data:[30,50,40,20]}]}});
var more=document.getElementById('more'),open=false;
window.__setMore=function(v,h){open=v;more.style.height=v?(h||'500px'):'0px'};
document.getElementById('toggle').onclick=function(){window.__setMore(!open)};
</script>
${PROBE(renderId(index))}
</body></html>`
}

/** 历史页：只有标题、一段文字与一块占位 */
function simplePage(index) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>历史页面 ${index}</title></head><body>
<h3>历史页面 ${index}</h3><p>这是一张早先发布的页面，只在靠近视口时才装载。</p>
<div style="height:140px;border:1px dashed var(--border);border-radius:var(--radius)"></div>
${PROBE(renderId(index))}
</body></html>`
}

/** 交互长报告：十张图表纵向排列，悬停有提示；高约 4000px，装得进一帧（上限 20000） */
function reportPage(index) {
  const sections = Array.from({ length: 10 }, (_, chart) => `<h2>第 ${chart + 1} 部分</h2><p>这一节看第 ${chart + 1} 组数据，鼠标停在柱子上有提示。</p><div class="card"><div id="chart${chart}" class="chart"></div></div>`).join('')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>年度经营报告</title>
<style>
body{margin:0 4px}
.card{border:1px solid var(--border);border-radius:var(--radius);padding:12px;margin:0 0 12px;background:var(--card);color:var(--card-foreground)}
h1{font-size:22px;margin:0 0 12px}h2{font-size:18px;margin:0 0 8px}p{margin:0 0 8px}.chart{height:300px}
</style>
<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script>
</head><body><h1>年度经营报告</h2>${sections}
<script>
var months=['一月','二月','三月','四月','五月','六月','七月','八月','九月','十月','十一月','十二月'];
for(var i=0;i<10;i++)(function(i){echarts.initCogent(document.getElementById('chart'+i),function(){return {animation:false,title:{text:'指标 '+(i+1),left:'center'},xAxis:{type:'category',data:months},yAxis:{type:'value'},series:[{type:'bar',data:months.map(function(_m,n){return 40+((i+3)*(n+5)*7)%160})}]}})})(i);
</script>
${PROBE(renderId(index))}
</body></html>`
}

const RICH = new Set([1, 2, 3, PAGE_COUNT])
const titleOf = (index) => ({ 1: '季度销量', 2: '利润构成', 3: '区域对比', [PAGE_COUNT]: '最新页面' })[index] ?? `历史页面 ${index}`

HtmlRenderDisplay.registerScheme()
app.setPath('userData', join(out, 'user-data'))
// 与产品 main 的 Windows 绘制路径一致；显示缩放固定为 1，几何在各机器上同一口径
app.commandLine.appendSwitch('force-device-scale-factor', '1')
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-gpu-rasterization')
// 屏幕外的窗口会被原生遮挡判定当成不可见而停掉帧回调：真窗口模式下关掉遮挡判定
if (WINDOWED && process.platform === 'win32') app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
setTimeout(() => { console.error('可视化阅读检查超时'); app.exit(1) }, 420_000)

// 最后一个窗口销毁时 Electron 默认直接退出；这里的退出回收检查要在窗口之后写报告
app.on('window-all-closed', () => {})
const checks = []
let win
let cdp
let display
/** 驱动夹具的一步；等不到回话就点名是哪一步卡住了，不拖到总时限 */
const call = async (step, arg) => {
  let timer
  const overdue = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`步骤超时：${step}`)), 90_000) })
  try {
    return await Promise.race([win.webContents.executeJavaScript(`window.htmlRenderReading.run(${JSON.stringify(step)}, ${JSON.stringify(arg === undefined ? null : arg)})`), overdue])
  } finally {
    clearTimeout(timer)
  }
}
/** 取滚动指标；顺手记下同时挂载的页面数与渲染进程数的峰值 */
let mountedPeak = 0
let renderersPeak = 0
const metrics = async () => {
  const value = await call('metrics')
  mountedPeak = Math.max(mountedPeak, value.iframes)
  renderersPeak = Math.max(renderersPeak, renderers())
  return value
}
/** 等条件成立；返回让条件成立的那个值（条件可以回一份要用的探测结果，不成立回 false） */
async function until(condition, message, timeout = 10_000) {
  const started = Date.now()
  let result = await condition()
  while (!result) {
    if (Date.now() - started > timeout) throw new Error(`${message}（已等 ${Date.now() - started}ms）`)
    await sleep(100)
    result = await condition()
  }
  return result
}
/** 检查可以回 inconclusive（原因）：记为不下结论——不算失败，也不冒充通过 */
async function check(name, run) {
  try {
    const detail = await run()
    const inconclusive = typeof detail?.inconclusive === 'string' ? detail.inconclusive : undefined
    checks.push({ name, ok: true, ...(inconclusive === undefined ? {} : { inconclusive }), ...(detail ?? {}) })
    console.log(`${inconclusive === undefined ? '通过' : '不下结论'}  ${name}${detail === undefined ? '' : `  ${inconclusive === undefined ? JSON.stringify(detail) : inconclusive}`}`)
  } catch (error) {
    checks.push({ name, ok: false, error: String(error && error.message || error) })
    console.log(`失败  ${name}  ${String(error && error.message || error)}`)
  }
}
const shot = async (name) => {
  const image = await win.webContents.capturePage()
  writeFileSync(join(out, `shot-${process.pid}-${name}.png`), image.toPNG())
}
/** 一帧截图里几个点的 RGB：页面根透不透明只能看合成后的像素，页面自己读不到 */
const readPixels = (image, points) => {
  const { width } = image.getSize()
  const bytes = image.toBitmap()
  return points.map(([x, y]) => {
    const at = (Math.round(y) * width + Math.round(x)) * 4
    return [bytes[at + 2], bytes[at + 1], bytes[at]]
  })
}
/** 同一帧截图里几个点的 RGB。要比的点必须出自同一次截图——各截一次的话，切换前后的两帧会被拿来相比 */
const sample = async (points) => readPixels(await win.webContents.capturePage(), points)
const deltaOf = (inside, outside) => Math.max(...inside.map((channel, index) => Math.abs(channel - outside[index])))
/** 块内卡片之间的缝与紧贴块外同一行的颜色：页面根透明时两者只差渐变本身的横向变化 */
const blendOf = async (id) => {
  const point = await pointOf(id, '#gap')
  const [inside, outside] = await sample([[point.x, point.y], [point.x - 396, point.y]])
  return { inside, outside, delta: deltaOf(inside, outside) }
}
/** 同一帧截图里要拍的三点：缝、缝外同一行的宿主背景、页面里第一张卡片的左上角（页面自己画的部分） */
const TRIO = (point, content) => [[point.x, point.y], [point.x - 396, point.y], ...(content ? [[content.x, content.y]] : [])]
const trioOf = async (point, content) => {
  const [inside, outside, card] = readPixels(await win.webContents.capturePage(), TRIO(point, content))
  return { inside, outside, card }
}
/** 连拍若干帧的缝色差：主题切换的那几帧里，页面根不该露出不透明底。露了的帧存成图，留作证据。
 *  给了页面里卡片上的点就一并拍下：切换中页面自己画的部分与宿主各自到了哪一边，靠这三点归边（见 split） */
const blendBurst = async (point, frames, keep, content) => {
  const shots = []
  for (let frame = 0; frame < frames; frame++) {
    const image = await win.webContents.capturePage()
    const [inside, outside, card] = readPixels(image, TRIO(point, content))
    const delta = deltaOf(inside, outside)
    shots.push({ inside, outside, delta, ...(card === undefined ? {} : { card }) })
    if (keep !== undefined && delta > 12) writeFileSync(join(out, `shot-${process.pid}-${keep}-${frame}.png`), image.toPNG())
  }
  return shots
}
/** 逐帧归边：每一点离切换前还是切换后的稳态更近。宿主与页面不在同一边的帧，就是两边各画各的那一帧：
 *  page 先到新的一侧记 lead，宿主先到记 lag。两个文档各自提交，谁先被合成不由产品决定 */
const split = (shots, before, after) => {
  const side = (pixel, then, now) => (deltaOf(pixel, then) <= deltaOf(pixel, now) ? 'old' : 'new')
  const frames = shots.filter((shot) => shot.card).map((shot) => ({ host: side(shot.outside, before.outside, after.outside), page: side(shot.card, before.card, after.card) }))
  const run = (kind) => {
    let longest = 0
    let current = 0
    for (const frame of frames) {
      current = frame.host !== frame.page && (kind === 'lead' ? frame.page === 'new' : frame.host === 'new') ? current + 1 : 0
      longest = Math.max(longest, current)
    }
    return longest
  }
  return {
    straddle: frames.some((frame) => frame.host === 'old') && frames.some((frame) => frame.host === 'new'),
    lead: frames.filter((frame) => frame.host === 'old' && frame.page === 'new').length,
    lag: frames.filter((frame) => frame.host === 'new' && frame.page === 'old').length,
    longestLead: run('lead'),
    longestLag: run('lag')
  }
}

// 输入走 CDP（sendInputEvent 在离屏窗口里到不了跨站 frame）。滚轮与移动从主文档会话发：浏览器会把它们路由进页面；
// 按下、松开与按键只落到主文档的 iframe 元素上，要发给那个页面自己的调试会话（坐标相对页面视口）。
const mouse = (params, sessionId) => cdp('Input.dispatchMouseEvent', params, sessionId)
const move = (x, y) => mouse({ type: 'mouseMoved', x, y })
const wheel = async (x, y, deltaY) => {
  await move(x, y)
  await mouse({ type: 'mouseWheel', x, y, deltaX: 0, deltaY })
}
/** 主文档里的点击（工具栏按钮等） */
const click = async (x, y) => {
  await move(x, y)
  await mouse({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await mouse({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}
/** 可视化页面的调试会话：sessionId → 目标（地址随导航更新） */
const frames = new Map()
const onPageSession = (_event, method, params) => {
  if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
    frames.set(params.sessionId, { targetId: params.targetInfo.targetId, url: params.targetInfo.url })
    // 焦点模拟是按帧生效的：页面自己也按「有焦点、是活动页」处理，按键才进得去
    void cdp('Emulation.setFocusEmulationEnabled', { enabled: true }, params.sessionId).catch(() => {})
  }
  if (method === 'Target.targetInfoChanged') {
    for (const entry of frames.values()) if (entry.targetId === params.targetInfo.targetId) entry.url = params.targetInfo.url
  }
  if (method === 'Target.detachedFromTarget') frames.delete(params.sessionId)
}
const renderIdOf = (url) => {
  try { return display.grants.get(new URL(url).hostname)?.renderId } catch { return undefined }
}
const evaluateIn = async (sessionId, expression, awaitPromise = false) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionId))?.result?.value
/** 在可视化页面里跑的帧间隔采样：采满 150 帧后把间隔表序列化回来 */
const PAGE_FRAMES = 'new Promise(function(done){var d=[],l=0;function t(){var n=performance.now();if(l)d.push(n-l);l=n;if(d.length<150)requestAnimationFrame(t);else done(JSON.stringify(d))}requestAnimationFrame(t)})'
/** 某张页面的会话：同一地址可能有两个实例（对话内与全屏），按视口宽分辨 */
const pageSession = async (id, pick) => {
  const candidates = []
  for (const [sessionId, entry] of frames) if (renderIdOf(entry.url) === id) candidates.push({ sessionId, width: await evaluateIn(sessionId, 'innerWidth') })
  return (candidates.find((candidate) => pick(candidate)) ?? candidates[0])?.sessionId
}
/** 在页面里点击：先从主文档会话把鼠标移过去（悬停与坐标换算），再向页面会话发按下与松开 */
const clickInPage = async (id, point, pick = () => true, origin = null) => {
  await move(point.x, point.y)
  const box = origin ?? await blockOf(id)
  const sessionId = await pageSession(id, pick)
  expect(sessionId !== undefined, `没有这张页面的调试会话：${id}`)
  const local = { x: point.x - box.left, y: point.y - box.top }
  await mouse({ type: 'mousePressed', ...local, button: 'left', buttons: 1, clickCount: 1 }, sessionId)
  await mouse({ type: 'mouseReleased', ...local, button: 'left', buttons: 0, clickCount: 1 }, sessionId)
}
/** 在页面里按键（发给视口宽合乎条件的那个实例） */
const pressInPage = async (id, pick, key, code, keyCode) => {
  const sessionId = await pageSession(id, pick)
  expect(sessionId !== undefined, `没有这张页面的调试会话：${id}`)
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, sessionId)
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, sessionId)
}
const renderers = () => app.getAppMetrics().filter((metric) => metric.type === 'Tab').length
const blockOf = async (id) => (await call('blocks')).find((block) => block.id === id)
/** 页面里某个元素在窗口坐标里的中心（驱动往这里发真实输入）；给了 inset 取左上角往里那一点 */
const pointOf = async (id, selector, inset) => {
  const probe = await call('probe', { id, name: 'rect', arg: selector })
  expect(probe.reply === 'rect' && probe.rect !== null && probe.rect !== undefined, `页面里找不到 ${selector} ${JSON.stringify(probe).slice(0, 300)}`)
  const box = await blockOf(id)
  const at = inset === undefined ? { x: probe.rect.width / 2, y: probe.rect.height / 2 } : inset
  return { x: Math.round(box.left + probe.rect.left + at.x), y: Math.round(box.top + probe.rect.top + at.y) }
}

app.whenReady().then(async () => {
  const png = await readFile(join(out, 'probe.png'))
  const catalog = await loadHtmlRenderLibraryCatalog(resolve('resources/html-render'))
  const prepare = (source) => prepareHtmlPage({ source, base: out, libraries: catalog, mode: 'render', readImage: async () => png, signal: new AbortController().signal })
  const leases = new Map()
  for (let index = 1; index <= PAGE_COUNT; index++) {
    const page = await prepare(RICH.has(index) ? richPage(index, titleOf(index), index === 2) : simplePage(index))
    leases.set(renderId(index), { renderId: renderId(index), title: titleOf(index), sha256: page.sha256, height: 480, heights: [[320, 560], [728, 460]], html: page.html, images: page.images.map((image) => ({ mime: image.mime })) })
  }
  // 连续生成（26–28）与交互长报告（29）的页面，驱动在性能检查里发布
  for (let index = 26; index <= 28; index++) {
    const page = await prepare(simplePage(index))
    leases.set(renderId(index), { renderId: renderId(index), title: `连续生成 ${index}`, sha256: page.sha256, height: 480, heights: [[320, 560], [728, 460]], html: page.html, images: [] })
  }
  const report = await prepare(reportPage(29))
  leases.set(renderId(29), { renderId: renderId(29), title: '年度经营报告', sha256: report.sha256, height: 480, heights: [[320, 9000], [728, 4200]], html: report.html, images: [] })
  // Host 替身：只记次数，按 renderId 发放冻结页面
  const counts = { acquire: 0, release: 0, themes: [] }
  /** 还没释放的租约 → 页面序号：授权账目对不上时点名是哪一张 */
  const open = new Map()
  const releaseLease = (leaseId) => {
    if (TRACE) console.error(`[lease] 释放 ${leaseId.slice(0, 8)} ${open.get(leaseId) ?? '（账上没有）'}`)
    counts.release++
    open.delete(leaseId)
    return { ok: true }
  }
  const host = {
    getGeneration: () => 1,
    requestAtGeneration: async (method, params) => {
      if (method === 'htmlRenders.release') return releaseLease(params.leaseId)
      if (method !== 'htmlRenders.acquire') throw new Error(`意外的请求：${method}`)
      counts.acquire++
      const lease = leases.get(params.renderId)
      if (lease === undefined) throw new Error('可视化不存在')
      const leaseId = randomUUID()
      open.set(leaseId, `${Number(params.renderId.slice(-4))} 号`)
      if (TRACE) console.error(`[lease] 签发 ${leaseId.slice(0, 8)} ${open.get(leaseId)}  ${new Error().stack.split('\n').slice(2, 3).map((line) => line.trim()).join('')}`)
      return { ...lease, leaseId }
    },
    cleanupHtmlRenderLease: async (leaseId) => { releaseLease(leaseId) },
    request: async (method, params) => {
      if (method === 'htmlRenders.setTheme') { counts.themes.push(params); return { ok: true } }
      if (method === 'htmlRenders.releaseDocument') return { ok: true }
      throw new Error(`意外的请求：${method}`)
    }
  }
  display = createHtmlRenderDisplay(host, new HtmlRenderFonts([resolve('src/renderer/src/assets/fonts')]))
  if (TRACE) {
    // 授权账目的轨迹：Main 这边每一次摘除授权都记下是谁摘的
    const release = display.grants.release.bind(display.grants)
    display.grants.release = (leaseId) => {
      console.error(`[grant] 摘除 ${open.get(leaseId) ?? leaseId.slice(0, 8)}  ${String(new Error().stack).split('\n').slice(2, 4).map((line) => line.trim()).join(' ← ')}`)
      return release(leaseId)
    }
  }
  display.install()
  // 默认离屏窗口；真窗口对照模式放到屏幕外，走产品的合成路径
  win = new BrowserWindow(WINDOWED
    ? { show: false, x: -32000, y: -32000, width: 1400, height: 1000, useContentSize: true, skipTaskbar: true, focusable: false, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(out, 'preload.cjs') } }
    : { show: false, width: 1400, height: 1000, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(out, 'preload.cjs') } })
  if (WINDOWED) win.showInactive()
  else win.webContents.setFrameRate(60)
  win.webContents.on('did-fail-load', (_event, code, message) => console.error('阅读检查页加载失败', code, message))
  win.webContents.on('render-process-gone', (_event, details) => console.error('阅读检查渲染进程退出', JSON.stringify(details)))
  win.webContents.on('console-message', (details) => { if (details.level === 'error') console.error('[页面]', details.message) })
  win.webContents.debugger.attach('1.3')
  cdp = (method, params, sessionId) => sessionId === undefined ? win.webContents.debugger.sendCommand(method, params) : win.webContents.debugger.sendCommand(method, params, sessionId)
  registerTrustedContents(win.webContents, 'main', FIXTURE_URL)
  registerHtmlRenderIpc({ host, getWindow: () => win }, display)
  await win.loadURL(FIXTURE_URL)
  // 离屏窗口拿不到系统焦点：让页面按「有焦点、是活动页」处理，点击与按键才走真实路径
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
  // 每张页面（跨站 frame）各是一个调试目标：跟着挂上会话，输入才进得去
  win.webContents.debugger.on('message', onPageSession)
  await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
  await until(async () => Boolean(await win.webContents.executeJavaScript('Boolean(window.htmlRenderReading)')), '夹具没有就绪', 60_000)

  const facts = (id) => call('facts', { id })
  /** 某个块的帧高贴合页面此刻的内容高度 */
  const fits = async (block) => {
    const probe = await facts(block.id)
    expect(probe !== null, `页面没有回报：${block.id}`)
    expect(Math.abs(probe.innerWidth - block.width) <= 1, `页面视口宽 ${probe.innerWidth} ≠ 块宽 ${block.width}`)
    expect(Math.abs(Math.min(probe.content, FRAME_CAP) - block.height) <= 1, `帧高 ${block.height} 没贴合页面 ${probe.content}`)
  }

  // ── 性能对照用的量具（滚动帧间隔只在真窗口模式里量，见下面的性能对照）──
  const frameStats = (deltas) => {
    const sorted = [...deltas].sort((left, right) => left - right)
    const at = (quantile) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))] ?? 0)
    return { frames: deltas.length, p50: at(0.5), p95: at(0.95), max: Math.round(sorted[sorted.length - 1] ?? 0), janky: deltas.filter((delta) => delta > 50).length }
  }
  /** 一遍扫掠：夹具去一趟回一趟，带回帧间隔、装卸事件与长任务的归因；顺手记主文档主线程的工作量与新建的渲染进程数 */
  const sweepOnce = async (arg, label) => {
    await call('resetTasks')
    const before = await perfMetrics()
    const pids = new Set(tabPids())
    if (PROFILE) {
      await cdp('Profiler.enable')
      await cdp('Profiler.setSamplingInterval', { interval: 250 })
      await cdp('Profiler.start')
    }
    const run = await call('sweep', { steps: arg.steps, span: arg.span })
    if (PROFILE) {
      const { profile } = await cdp('Profiler.stop')
      writeFileSync(join(out, `profile-${process.pid}-${label}.txt`), profileTop(profile).join('\n'))
    }
    // 帧掉得多而主线程很闲，卡的就不是主线程；新建的渲染进程数对着挂载数看
    const measured = { ...run, main: diff(await perfMetrics(), before), spawns: tabPids().filter((pid) => !pids.has(pid)).length }
    console.log(`      ${label}  ${JSON.stringify(measured)}`)
    return measured
  }
  /** 一边的几遍扫掠归成一份：稳定滚动取较稳的一遍（装卸事件之外的帧 p95 小的），长任务按遍数记 */
  const side = (runs) => {
    const steadier = runs.reduce((best, run) => run.far.p95 < best.far.p95 ? run : best)
    return {
      /** 整遍（含装卸附近的帧）的摘要 */
      all: { frames: steadier.frames, p50: steadier.p50, p95: steadier.p95, max: steadier.max, janky: steadier.janky },
      far: steadier.far,
      near: steadier.near,
      events: steadier.events,
      mounts: steadier.mounts,
      spawns: runs.reduce((sum, run) => sum + run.spawns, 0),
      /** 稳定滚动里出现长任务的遍数：每遍都有才算确定性的 */
      farTaskPasses: runs.filter((run) => run.far.longTasks > 0).length,
      nearLongest: steadier.near.longestTask,
      nearJanky: steadier.near.janky,
      runs,
    }
  }
  /**
   * 有块与无块交替着扫，各 PASSES 遍。机器忙起来是成片的（后台进程被系统降速时整遍都慢），分开先后量会把机器的慢
   * 算到后量的那一边头上。原地扫掠每遍先热一遍，让视口附近的页面挂稳。
   */
  const compare = async (arg) => {
    const runs = { plain: [], blocks: [] }
    for (let pass = 0; pass < PASSES; pass++) {
      for (const which of ['plain', 'blocks']) {
        await call('corpus', { blocks: which === 'blocks' })
        if (arg.span !== undefined) {
          await call('scroll', { top: 6000 })
          await call('settle')
          await call('sweep', { steps: arg.steps, span: arg.span })
        } else if (which === 'blocks') {
          await call('scrollTop')
          await call('settle')
        }
        runs[which].push(await sweepOnce(arg, `${which === 'plain' ? '无块' : '有块'} ${arg.label} 第 ${pass + 1} 遍`))
      }
    }
    return { plain: side(runs.plain), blocks: side(runs.blocks) }
  }
  /** 主文档主线程在这段时间里的工作量（CDP Performance 的累计值） */
  const perfMetrics = async () => {
    const { metrics } = await cdp('Performance.getMetrics')
    const pick = (name) => Number(metrics.find((metric) => metric.name === name)?.value ?? 0)
    return { task: pick('TaskDuration'), script: pick('ScriptDuration'), layout: pick('LayoutDuration'), style: pick('RecalcStyleDuration'), layouts: pick('LayoutCount'), styles: pick('RecalcStyleCount') }
  }
  const diff = (after, before) => ({ taskMs: Math.round((after.task - before.task) * 1000), scriptMs: Math.round((after.script - before.script) * 1000), layoutMs: Math.round((after.layout - before.layout) * 1000), styleMs: Math.round((after.style - before.style) * 1000), layouts: after.layouts - before.layouts, styles: after.styles - before.styles })
  const tabPids = () => app.getAppMetrics().filter((metric) => metric.type === 'Tab').map((metric) => metric.pid)
  /** HTML_RENDER_READING_PROFILE=1：给每一遍扫掠录主文档的 CPU 剖面，按自耗时列出前 40 个函数（排查用） */
  const PROFILE = process.env.HTML_RENDER_READING_PROFILE === '1'
  const profileTop = (profile) => {
    const self = new Map()
    const byId = new Map(profile.nodes.map((node) => [node.id, node.callFrame]))
    for (let index = 0; index < profile.samples.length; index++) {
      const frame = byId.get(profile.samples[index])
      const key = `${frame.functionName || '(匿名)'} ${String(frame.url).split('/').slice(-2).join('/')}:${frame.lineNumber + 1}`
      self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[index] ?? 0))
    }
    return [...self].sort((left, right) => right[1] - left[1]).slice(0, 40).map(([key, us]) => `${String(Math.round(us / 1000)).padStart(6)} ms  ${key}`)
  }
  /** 两边交替各扫几遍：取较稳的一遍下结论 */
  const PASSES = 3
  /** 帧间隔与卡顿帧的容差：相对无块的基线 */
  const P95_SLACK_MS = 8
  const JANK_SLACK = 2
  /** 无块的基线自己也得稳：p95 过了线或卡顿帧占比过高，说明机器正忙，这次不下结论 */
  const CLEAN_P95_MS = 25
  const CLEAN_JANKY = 0.02
  const clean = (measured) => measured.all.p95 <= CLEAN_P95_MS && measured.all.janky <= measured.all.frames * CLEAN_JANKY
  /** 页面装卸附近主线程单次占用的上限：掉一两帧是装卸的已知代价，卡住不是 */
  const CHURN_TASK_MS = 200
  /** 全程滚动时卡顿帧（超过 50ms）的占比容差，相对无块的基线 */
  const CHURN_JANKY_SHARE = 0.03
  /** 新发布的块从追写到页面装载完的上限，以及到帧高贴合的上限；长报告（十张图表）另给 */
  const FIRST_VISIBLE_MS = 1000
  const SETTLE_MS = 1500
  const REPORT_SETTLE_MS = 4000
  /** 长报告里悬停时页面自己的帧间隔上限（两帧） */
  const PAGE_P95_MS = 34
  /** 进程工作集按类别合计（MB）：每张页面各占一个渲染进程，主窗口自己也算一个 */
  const memory = () => {
    const sum = { renderers: 0, browser: 0, gpu: 0 }
    for (const metric of app.getAppMetrics()) {
      const size = metric.memory?.workingSetSize ?? 0
      if (metric.type === 'Tab') sum.renderers += size
      else if (metric.type === 'Browser') sum.browser += size
      else if (metric.type === 'GPU') sum.gpu += size
    }
    return { renderersMb: Math.round(sum.renderers / 1024), browserMb: Math.round(sum.browser / 1024), gpuMb: Math.round(sum.gpu / 1024), processes: renderers() }
  }
  /** 主窗口文档的 JS 堆（MB） */
  const heapMb = async () => Math.round(Number((await cdp('Performance.getMetrics')).metrics.find((metric) => metric.name === 'JSHeapUsedSize')?.value ?? 0) / 1024 / 1024)


  // ── 功能检查：离屏窗口 60fps 定帧，逐帧检查才有确定的时间窗口；真窗口模式只跑性能对照，跳过这一段 ──
  if (!WINDOWED) {
    // ── 1. 装载、列宽、帧高与主题同源 ─────────────────────────────────────────
    await check('正文列 768（48rem）：块宽等于列宽，页面视口与帧高贴合内容，页面根透明、文字与正文同源', async () => {
      await call('scrollBlock', { id: renderId(1) })
      const blocks = await call('settle')
      expect(blocks.length === PAGE_COUNT, `块数不对：${blocks.length}`)
      const mounted = blocks.filter((block) => block.mounted)
      expect(mounted.length >= 1, `没有装载任何页面：${JSON.stringify(await call('diag'))}`)
      expect(new Set(mounted.map((block) => Math.round(block.width))).size === 1, '同一列的块宽度不一致')
      const width = Math.round(mounted[0].width)
      expect(width === 768, `块宽不是正文列宽（48rem）：${width}`)
      for (const block of mounted) await fits(block)
      const first = await facts(renderId(1))
      const prose = await call('prose')
      expect(first.theme.bg === 'rgba(0, 0, 0, 0)', `页面根铺了底色：${first.theme.bg}`)
      expect(first.theme.used === 'light', `明暗不对：取用 ${first.theme.used}，声明 ${first.theme.scheme}`)
      expect(first.theme.color === prose.color, `页面文字色 ${first.theme.color} ≠ 正文 ${prose.color}`)
      expect(first.theme.font === prose.font, `页面字体 ${first.theme.font} ≠ 正文 ${prose.font}`)
      expect(first.theme.size === prose.size, `页面字号 ${first.theme.size} ≠ 正文 ${prose.size}`)
      expect(/^rgb\(/.test(first.theme.chart1), `图表色没有解析成 rgb：${first.theme.chart1}`)
      const current = await metrics()
      // 像素层面再核一次：卡片之间的缝透出的是宿主背景（computed 的透明不等于合成后的透明）
      const blend = await blendOf(renderId(1))
      expect(blend.delta <= 12, `浅色下页面根没有透出宿主背景：${JSON.stringify(blend)}`)
      return { width, mounted: mounted.length, color: first.theme.color, size: prose.size, chart1: first.theme.chart1, background: first.theme.background, scheme: first.theme.scheme, prefersDark: first.theme.prefersDark, iframes: current.iframes, renderers: renderers(), surfaces: await call('surfaces', { id: renderId(1) }), blend }
    })
    await shot('light')

    /** 切一次明暗并连拍 20 帧（连拍先于切换就开始）。切换前后各拍一次稳态，连拍的每一帧按离哪一边近归边。
     *  判定的是不透明底：页面根的取用明暗与 iframe 元素对不上时，浏览器会在页面画布下铺一层（页面根写 light dark、
     *  随 iframe 元素取用之后不再有这种帧）。页面自己画的部分与宿主不在同一边的帧另记为 lead / lag：
     *  两个文档各自提交，那一帧谁先被合成不由产品决定。straddle 说明这串连拍确实跨过了切换 */
    const watchSwitch = async (dark, keep) => {
      const point = await pointOf(renderId(1), '#gap')
      const card = await pointOf(renderId(1), '.card', { x: 12, y: 6 })
      const before = await trioOf(point, card)
      const switched = call('appear', { dark })
      switched.catch(() => {})
      const shots = await blendBurst(point, 20, keep, card)
      await switched
      await until(async () => {
        const probe = await call('probe', { id: renderId(1), name: 'facts' })
        return probe.theme.used === (dark ? 'dark' : 'light') ? probe : false
      }, '页面没有换到新的明暗', 4000)
      await call('settle')
      await win.webContents.capturePage()
      const after = await trioOf(point, card)
      return { shots, worst: Math.max(...shots.map((frame) => frame.delta)), ...split(shots, before, after) }
    }

    await check('明暗切换：只更新变量，页面不重载；图表取到新配色；预览器登记了压平后的主题', async () => {
      const before = await facts(renderId(1))
      const acquired = counts.acquire
      const switching = await watchSwitch(true, 'to-dark')
      expect(switching.worst <= 12, `切到暗色的过程中页面根露出了不透明底：${JSON.stringify(switching.shots.map((frame) => [frame.inside.join('+'), frame.outside.join('+')]))}`)
      expect(switching.straddle, `连拍没有跨过这次切换：${JSON.stringify(switching.shots.map((frame) => frame.outside.join('+')))}`)
      // 稳态：页面只在装载、换主题和收到指令时回报，换主题那一次取在消息处理的中途，这里向它要此刻的
      const after = await until(async () => {
        const probe = await call('probe', { id: renderId(1), name: 'facts' })
        return probe.theme.used === 'dark' && probe.theme.bg === 'rgba(0, 0, 0, 0)' ? probe : false
      }, '页面没有换到暗色且页面根透明', 4000)
      await call('settle')
      const prose = await call('prose')
      expect(after.loads === before.loads, `页面重载了：${before.loads} → ${after.loads}`)
      expect(counts.acquire === acquired, '换主题重新申请了授权')
      expect(after.theme.bg === 'rgba(0, 0, 0, 0)', `页面根铺了底色：${after.theme.bg}`)
      expect(after.theme.color === prose.color, `页面文字色 ${after.theme.color} ≠ 正文 ${prose.color}`)
      expect(after.theme.chart1 !== before.theme.chart1, '图表色没有随明暗变化')
      const preview = counts.themes.at(-1)
      expect(preview !== undefined && preview.appearance === 'dark' && /^rgb\(/.test(preview.variables['--background']), '预览器没有登记压平后的暗色主题')
      const blend = await blendOf(renderId(1))
      expect(blend.delta <= 12, `暗色下页面根没有透出宿主背景：${JSON.stringify(blend)}`)
      const { shots, ...switchingFacts } = switching
      return { events: after.changes, color: after.theme.color, chart1: after.theme.chart1, background: after.theme.background, scheme: after.theme.scheme, prefersDark: after.theme.prefersDark, preview: preview.variables['--background'], surfaces: await call('surfaces', { id: renderId(1) }), blend, switching: switchingFacts }
    })
    await shot('dark')

    await check('用户字体：页面基础文字跟着换，不重载', async () => {
      const before = await facts(renderId(1))
      await call('font')
      const after = await until(async () => {
        const probe = await facts(renderId(1))
        return probe.theme.font.startsWith('system-ui') ? probe : false
      }, `页面字体没有换：${(await facts(renderId(1))).theme.font}`)
      await call('settle')
      const prose = await call('prose')
      expect(after.theme.font === prose.font, `页面字体 ${after.theme.font} ≠ 正文 ${prose.font}`)
      expect(after.loads === before.loads, '换字体重载了页面')
      await call('themeFont')
      await call('settle')
      return { font: after.theme.font.slice(0, 60) }
    })
    await check('切回浅色：切换过程逐帧看，页面根同样不露不透明底', async () => {
      const switchingBack = await watchSwitch(false, 'to-light')
      expect(switchingBack.worst <= 12, `切回浅色的过程中页面根露出了不透明底：${JSON.stringify(switchingBack.shots.map((frame) => [frame.inside.join('+'), frame.outside.join('+')]))}`)
      expect(switchingBack.straddle, `连拍没有跨过这次切换：${JSON.stringify(switchingBack.shots.map((frame) => frame.outside.join('+')))}`)
      const { shots, ...detail } = switchingBack
      return detail
    })

    // ── 2. 布局宽度 ─────────────────────────────────────────────────────────
    await check('布局宽度：400px 对话、窄窗口、宽屏下块宽与页面视口同步，帧高跟着重排', async () => {
      const sizes = []
      for (const [label, chat, window] of [['对话 400', 400, 1400], ['窄窗口', null, 420], ['宽屏', null, 1800]]) {
        await call('width', { px: chat })
        win.setContentSize(window, 1000)
        await sleep(400)
        const mounted = (await call('settle')).filter((block) => block.mounted)
        expect(mounted.length >= 1, `${label}：没有装载的页面`)
        for (const block of mounted) await fits(block)
        sizes.push({ label, width: Math.round(mounted[0].width), height: Math.round(mounted[0].height) })
      }
      expect(sizes[0].width < 400 && sizes[1].width < 420 && sizes[2].width === 768, `宽度不对：${JSON.stringify(sizes)}`)
      await call('width', { px: null })
      win.setContentSize(1400, 1000)
      await sleep(400)
      await call('settle')
      return { sizes }
    })
    await shot('narrow-restored')

    // ── 3. 滚动协调（跟随意图只有一个 owner）──────────────────────────────────
    await check('页内向上滚：聊天跟着滚并放开吸底；之后内容长高不再拉回', async () => {
      await call('scrollTop')
      await call('settle')
      const start = await metrics()
      expect(start.following, '起点没有跟随在末尾')
      const block = (await call('blocks')).filter((candidate) => candidate.mounted && candidate.visible).at(-1)
      // 取块与窗口相交部分的中点（夹具顶上有 48px 的壳，驱动往这里发真实的滚轮）
      const point = { x: Math.round(block.left + block.width / 2), y: Math.round((Math.max(block.top, 60) + Math.min(block.bottom, 990)) / 2) }
      await wheel(point.x, point.y, -240)
      await sleep(500)
      const scrolled = await metrics()
      expect(scrolled.scrollTop < start.scrollTop - 100, `页内向上滚没有带动聊天：${start.scrollTop} → ${scrolled.scrollTop}（${point.x},${point.y}）`)
      expect(!scrolled.following, '页内向上滚之后仍在吸底')
      const grown = await call('grow', { px: 600 })
      expect(grown.scrollTop === scrolled.scrollTop, `没跟随时内容长高却动了滚动位置：${scrolled.scrollTop} → ${grown.scrollTop}`)
      await call('grow', { px: 0 })
      return { from: start.scrollTop, to: scrolled.scrollTop, afterGrow: grown.scrollTop }
    })

    await check('超过 20000px 转帧内滚动；页内 scrollIntoView 只滚页内，不带动聊天', async () => {
      await call('scrollBlock', { id: renderId(3) })
      await call('settle')
      const before = await metrics()
      await call('command', { id: renderId(3), name: 'huge' })
      await sleep(500)
      await call('settle')
      const block = await blockOf(renderId(3))
      const probe = await facts(renderId(3))
      expect(block.height === FRAME_CAP, `超过上限没有转帧内滚动：${block.height}`)
      expect(probe.innerHeight === FRAME_CAP && probe.scrollHeight > 25_000, `页面几何不对：${probe.innerHeight} / ${probe.scrollHeight}`)
      const held = await metrics()
      expect(held.scrollTop === before.scrollTop, `没跟随时长高却动了滚动位置：${before.scrollTop} → ${held.scrollTop}`)
      await call('command', { id: renderId(3), name: 'scrollIntoView' })
      await sleep(400)
      const inner = await facts(renderId(3))
      expect(inner.scrolled > 1000, `页内没有滚动：${inner.scrolled}（此刻 ${inner.scrollTop}）`)
      const after = await metrics()
      expect(after.scrollTop === before.scrollTop, `页内 scrollIntoView 带动了聊天：${before.scrollTop} → ${after.scrollTop}`)
      await call('command', { id: renderId(3), name: 'collapse' })
      await call('settle')
      return { height: block.height, innerHeight: probe.innerHeight, innerScroll: inner.scrolled, scrollTop: after.scrollTop }
    })

    await check('读者在页面里操作使它长高：不把聊天拉回末尾，块的位置不动；非读者引起的长高照常吸底', async () => {
      await call('scrollTop')
      await call('settle')
      const start = await metrics()
      expect(start.following, '起点没有跟随在末尾')
      const top = (await blockOf(renderId(PAGE_COUNT))).top
      const height = (await blockOf(renderId(PAGE_COUNT))).height
      const point = await pointOf(renderId(PAGE_COUNT), '#toggle')
      expect(point.y < 990, `按钮不在窗口内：${point.y}`)
      await clickInPage(renderId(PAGE_COUNT), point)
      await sleep(600)
      await call('settle')
      const grown = await metrics()
      const block = await blockOf(renderId(PAGE_COUNT))
      expect(grown.scrollTop === start.scrollTop, `页内操作引起的长高把聊天拉走了：${start.scrollTop} → ${grown.scrollTop}`)
      expect(!grown.following, `页内操作后仍在吸底 ${JSON.stringify({ start: start.scrollTop, grown: grown.scrollTop, block: Math.round(block.height) })} 页面 ${JSON.stringify((await call('probe', { id: renderId(PAGE_COUNT), name: 'log' })).pointer)} 落点 ${JSON.stringify(point)}`)
      expect(Math.abs(block.top - top) <= 2, `块的位置动了：${top} → ${block.top}`)
      expect(Math.abs(block.height - height - 500) <= 2, `页面没有按展开长高：${height} → ${block.height}`)
      // 再点一次收起，回到末尾；随后由页面自己（没有读者输入）长高：仍在跟随就该贴底
      await clickInPage(renderId(PAGE_COUNT), point)
      await sleep(600)
      await call('scrollTop')
      await call('settle')
      const returned = await metrics()
      // 「读者操作过的窗口」过去之后再让页面自己长高：这次长高不算读者的操作
      await sleep(INTERACTION_WINDOW_MS + 400)
      await call('command', { id: renderId(PAGE_COUNT), name: 'huge' })
      await sleep(500)
      await call('settle')
      const pinned = await metrics()
      expect(returned.following && pinned.following, `跟随状态不对：${JSON.stringify({ returned: returned.following, pinned: pinned.following })}`)
      expect(pinned.scrollTop > returned.scrollTop + 19_000, `跟随时页面长高却没有贴底：${returned.scrollTop} → ${pinned.scrollTop}`)
      await call('command', { id: renderId(PAGE_COUNT), name: 'collapse' })
      await call('settle')
      return { keptTop: Math.round(top), scrollTop: grown.scrollTop, pinnedFrom: returned.scrollTop, pinnedTo: pinned.scrollTop }
    })

    await check('消息洪泛：5000 条假高度不拖住主线程，最终停在真实高度', async () => {
      await call('resetTasks')
      const started = Date.now()
      await call('command', { id: renderId(PAGE_COUNT), name: 'flood' })
      await sleep(1200)
      await call('settle')
      const current = await metrics()
      const probe = await facts(renderId(PAGE_COUNT))
      const block = await blockOf(renderId(PAGE_COUNT))
      expect(current.longestTask < 300, `洪泛期间主线程长任务过长：${current.longestTask}ms`)
      expect(Math.abs(Math.min(probe.content, FRAME_CAP) - block.height) <= 1, `帧高 ${block.height} 没有回到真实高度 ${probe.content}`)
      return { wallMs: Date.now() - started, longTasks: current.longTasks, longestTask: current.longestTask, height: block.height }
    })

    // ── 4. 全屏、图片放大、受信操作入口 ──────────────────────────────────────
    await check('全屏：同一授权的独立实例，可缩放；页内 Esc 关闭，焦点回到入口，聊天不动', async () => {
      await call('scrollBlock', { id: renderId(PAGE_COUNT) })
      const before = await metrics()
      const acquired = counts.acquire
      // 对话内那个实例的视口宽：全屏是同一地址的另一个实例，回报用同一个 ID，靠它分辨是谁报的
      const inlineWidth = (await facts(renderId(PAGE_COUNT))).innerWidth
      // 真实的鼠标点击：焦点落在入口按钮上（合成点击不移动焦点）
      const entry = await call('buttonRect', { id: renderId(PAGE_COUNT), label: '全屏查看' })
      await click(entry.x, entry.y)
      await sleep(600)
      const opened = await call('dialog')
      expect(opened.open && opened.iframes === 1, `全屏没有打开：${JSON.stringify(opened)} 落点 ${JSON.stringify(entry)} ${JSON.stringify(await call('hit', entry))} ${win.getContentSize()}`)
      expect(opened.text.includes('最新页面'), '全屏标题不对')
      const total = await metrics()
      // 全屏是同一授权的独立实例：对话内的页面都还在，多出一个
      expect(total.iframes === before.iframes + 1, `全屏实例数不对：${before.iframes} → ${total.iframes}`)
      const zoomIn = await call('buttonRect', { dialog: true, label: '放大' })
      await click(zoomIn.x, zoomIn.y)
      await sleep(400)
      const zoomed = await call('dialog')
      expect(zoomed.zoom === '缩放 125%，恢复 100%', `缩放没有生效：${zoomed.zoom}`)
      await shot('fullscreen')
      // 焦点在全屏页面里：Esc 由页面经桥转来才关闭（对话文档自己收不到帧内的按键）
      const fullscreen = (candidate) => candidate.width !== inlineWidth
      await until(async () => (await pageSession(renderId(PAGE_COUNT), fullscreen)) !== undefined, '没有全屏页面的调试会话', 4000)
      // 读者在全屏页面里点了一下（焦点进了页面）：此后 Esc 是按给页面的，对话文档自己收不到帧内的按键
      const page = await call('dialogPageRect')
      await clickInPage(renderId(PAGE_COUNT), { x: Math.round(page.left + 60), y: Math.round(page.top + 40) }, fullscreen, page)
      await until(async () => await evaluateIn(await pageSession(renderId(PAGE_COUNT), fullscreen), 'document.hasFocus()'), '全屏页面没有拿到焦点', 3000)
      await pressInPage(renderId(PAGE_COUNT), fullscreen, 'Escape', 'Escape', 27)
      await until(async () => !(await call('dialog')).open, '页内 Esc 没有关闭全屏', 4000)
      const closed = await call('dialog')
      const escaped = await facts(renderId(PAGE_COUNT))
      expect(escaped.escapes === 1 && escaped.innerWidth !== inlineWidth, `Esc 不是从全屏页面里转来的：${JSON.stringify({ escapes: escaped.escapes, innerWidth: escaped.innerWidth, inlineWidth })}`)
      expect(closed.focus === '全屏查看', `关闭后焦点没有回到入口：${closed.focus}`)
      const after = await metrics()
      expect(after.scrollTop === before.scrollTop && after.iframes === before.iframes, `关闭全屏后聊天动了或实例没回收：${JSON.stringify(after)}`)
      expect(counts.acquire === acquired, `全屏多申请了授权：${acquired} → ${counts.acquire}`)
      return { zoom: zoomed.zoom, focus: closed.focus, scrollTop: after.scrollTop }
    })

    await check('图片放大：点页面里登记过的图片，按原字节放大查看', async () => {
      await call('scrollBlock', { id: renderId(2) })
      await call('settle')
      const point = await pointOf(renderId(2), 'img')
      await clickInPage(renderId(2), point)
      const opened = await until(async () => {
        const dialog = await call('dialog')
        return dialog.open && dialog.image !== null && dialog.image.width > 0 ? dialog : false
      }, `图片放大没有打开 落点 ${JSON.stringify(point)} ${JSON.stringify(await call('hit', point))} 页面 ${JSON.stringify((await call('probe', { id: renderId(2), name: 'log' })).pointer)}`, 6000)
      expect(/^cogent-html:\/\/[a-f0-9]{48}\/image\/0$/.test(opened.image.src), `图片地址不对：${opened.image.src}`)
      await shot('image')
      await call('closeDialog')
      await sleep(300)
      return { src: opened.image.src.slice(0, 40) + '…', size: `${opened.image.width}×${opened.image.height}` }
    })

    await check('源码视图：普通页进只读编辑器；内嵌图表库的大页面只留复制与另存', async () => {
      const opened = async (message) => until(async () => {
        const dialog = await call('dialog')
        return dialog.open && dialog.text.includes('成品源码') ? dialog : false
      }, message)
      await call('scrollBlock', { id: renderId(4) })
      await call('settle')
      await call('click', { id: renderId(4), label: '查看源码' })
      const small = await opened('普通页的源码视图没有打开')
      expect(small.editor && small.lines > 3, `普通页没有进只读编辑器：${JSON.stringify(small)}`)
      await call('closeDialog')
      await sleep(300)
      await call('scrollBlock', { id: renderId(2) })
      await call('settle')
      await call('click', { id: renderId(2), label: '查看源码' })
      const large = await opened('大页面的源码视图没有打开')
      expect(!large.editor && large.text.includes('MB（内嵌了图表库或图片），不在这里展开'), `大页面没有收成提示：${JSON.stringify(large)}`)
      await call('closeDialog')
      await sleep(300)
      return { smallLines: small.lines, large: large.text.slice(large.text.indexOf('页面有'), large.text.indexOf('页面有') + 30) }
    })

    await check('受信操作的入口都在：全屏、源码、另存', async () => {
      const labels = await call('buttons', { id: renderId(2) })
      for (const label of ['全屏查看', '查看源码', '另存为 HTML']) expect(labels.includes(label), `缺少入口：${label}`)
      return { labels }
    })

    // ── 5. 按可见范围装载、占位稳定、进程数与首次可见耗时 ─────────────────────
    await check('长历史：只装载靠近视口的页面，占位稳定；首次可见耗时与渲染进程数如实记录', async () => {
      await call('scrollTop')
      await call('settle')
      const bottom = await metrics()
      const top = await call('scroll', { top: 0 })
      await call('settle')
      const upper = await metrics()
      expect(upper.iframes <= 8 && bottom.iframes <= 8, `同时挂载的页面过多：${upper.iframes} / ${bottom.iframes}`)
      const blocks = await call('blocks')
      expect(blocks.filter((block) => !block.mounted).length >= PAGE_COUNT - 8, '远离视口的页面没有卸载')
      expect(Math.abs(upper.scrollHeight - bottom.scrollHeight) <= 2, `滚动范围在装卸之间变了：${upper.scrollHeight} → ${bottom.scrollHeight}`)
      const latency = await call('scrollBlock', { id: renderId(13) })
      // 每张页面是独立来源，各占一个渲染进程。卸下的页面随 frame 销毁退出：进程数回到「还挂着的页面数」加主窗口与
      // 备用进程，不随历史长度涨。收不回来就是回收有问题。
      const recycleStarted = Date.now()
      const recycled = await until(async () => {
        const current = await metrics()
        const processes = renderers()
        return processes <= current.iframes + 3 ? { processes, iframes: current.iframes } : false
      }, `渲染进程没有随页面卸载回收：${renderers()} 个进程`, 12_000)
      expect(recycled.iframes <= 8, `同时挂载的页面过多：${recycled.iframes}`)
      // 授权跟着页面走：申请数减释放数正是此刻挂着的页面数（卸载即释放，全屏不另申请）
      expect(counts.acquire - counts.release === recycled.iframes, `授权没有随页面卸载释放：申请 ${counts.acquire}、释放 ${counts.release}、挂着 ${recycled.iframes} ${JSON.stringify((await call('diag')).lost)}`)
      return { iframesTop: upper.iframes, iframesBottom: bottom.iframes, mountedPeak, renderersPeak, scrollHeight: upper.scrollHeight, firstVisibleMs: latency, ...recycled, recycleMs: Date.now() - recycleStarted, acquire: counts.acquire, release: counts.release }
    })
    await shot('history')

    // 这一项只记录、不判失败。按每次切换记两种帧数：露不透明底的（页面根的取用明暗与 iframe 元素对不上，连续多帧是缺陷），
    // 以及页面自己画的部分与宿主不在同一边的（两个文档各自提交，谁先被合成不由产品决定）。straddle 是连拍确实跨过切换的次数
    await check('明暗切换压力：来回切 20 次，逐帧看页面根露不露不透明底、页面与宿主是否同帧换色', async () => {
      await call('scrollBlock', { id: renderId(1) })
      await call('settle')
      const point = await pointOf(renderId(1), '#gap')
      const card = await pointOf(renderId(1), '.card', { x: 12, y: 6 })
      let frames = 0
      let opaque = 0
      let worst = 0
      const perSwitch = []
      const across = []
      for (let round = 0; round < 20; round++) {
        const dark = round % 2 === 0
        const before = await trioOf(point, card)
        const switched = call('appear', { dark })
        const shots = await blendBurst(point, 6, undefined, card)
        await switched
        await until(async () => {
          const probe = await call('probe', { id: renderId(1), name: 'facts' })
          return probe.theme.used === (dark ? 'dark' : 'light') ? probe : false
        }, '页面没有换到新的明暗', 4000)
        await call('settle')
        await win.webContents.capturePage()
        across.push(split(shots, before, await trioOf(point, card)))
        let hit = 0
        for (const shot of shots) {
          frames++
          if (shot.delta > 12) { opaque++; hit++; worst = Math.max(worst, shot.delta) }
        }
        perSwitch.push(hit)
      }
      await call('appear', { dark: false })
      await call('settle')
      const count = (test) => perSwitch.filter(test).length
      const sum = (pick) => across.reduce((total, entry) => total + pick(entry), 0)
      return {
        frames, opaque, worst, switches: perSwitch.length,
        clean: count((hits) => hits === 0), oneFrame: count((hits) => hits === 1), longer: count((hits) => hits > 1), longest: Math.max(...perSwitch),
        straddle: across.filter((entry) => entry.straddle).length,
        lead: sum((entry) => entry.lead), lag: sum((entry) => entry.lag),
        leadSwitches: across.filter((entry) => entry.lead > 0).length, lagSwitches: across.filter((entry) => entry.lag > 0).length,
        longestLead: Math.max(...across.map((entry) => entry.longestLead)), longestLag: Math.max(...across.map((entry) => entry.longestLag))
      }
    })

    await check('连续生成：末尾连发三个带页面的回合，各自到贴合的耗时；与不带页面的同三个回合对照', async () => {
      const base = (await call('corpus', { blocks: true })).messages
      const generate = async (plain) => {
        const turns = []
        for (const index of [26, 27, 28]) {
          await call('scrollTop')
          turns.push(await call('publish', { index, title: `连续生成 ${index}`, plain }))
          await sleep(300)
        }
        await call('trim', { count: base })
        return turns
      }
      const plainTurns = await generate(true)
      await call('corpus', { blocks: true })
      const turns = await generate(false)
      const detail = JSON.stringify({ turns, plainTurns })
      for (const turn of turns) {
        expect(turn.following === true && turn.atEnd === true, `新块到来时没有跟在末尾：${detail}`)
        expect(turn.firstVisibleMs < FIRST_VISIBLE_MS, `新块到页面装载完用了 ${turn.firstVisibleMs}ms：${detail}`)
        expect(turn.settledMs < SETTLE_MS, `新块到贴合用了 ${turn.settledMs}ms：${detail}`)
      }
      return { turns, plainTurns }
    })

    await check('交互长报告：十张图表的页面装载与悬停；撤掉全部块后页面进程与授权回到基线', async () => {
      await call('scrollTop')
      const published = await call('publish', { index: 29, title: '年度经营报告' })
      await call('scrollBlock', { id: renderId(29) })
      await call('settle')
      const box = await blockOf(renderId(29))
      const sessionId = await pageSession(renderId(29), () => true)
      expect(sessionId !== undefined, '没有长报告页面的调试会话')
      // 页面自己那边的帧间隔：采满 150 帧的 promise 先挂起，这段时间里驱动把鼠标在图表上来回扫
      const pageFrames = evaluateIn(sessionId, PAGE_FRAMES, true)
      await call('framesStart')
      const visibleTop = Math.max(box.top, 120)
      const visibleBottom = Math.min(box.bottom, 980)
      for (let step = 0; step < 60; step++) {
        await move(Math.round(box.left + 40 + ((box.width - 80) * ((step * 7) % 60)) / 60), Math.round(visibleTop + (visibleBottom - visibleTop) * (0.12 + 0.76 * ((step % 10) / 9))))
        await sleep(25)
      }
      const page = frameStats(JSON.parse(await pageFrames))
      const host = await call('framesStop')
      await shot('report')
      const reportFacts = await call('facts', { id: renderId(29) })
      const shown = { settledMs: published.settledMs, mountMs: published.mountMs, loadMs: published.loadMs, longTasks: published.longTasks, longestTask: published.longestTask, content: reportFacts?.content, page, host }
      expect(shown.settledMs < REPORT_SETTLE_MS, `长报告到贴合用了 ${shown.settledMs}ms：${JSON.stringify(shown)}`)
      expect(page.p95 <= PAGE_P95_MS, `悬停时页面掉帧：p95 ${page.p95}ms  ${JSON.stringify(shown)}`)
      await call('corpus', { blocks: false })
      // 释放跟着卸载异步发出：等账目收敛，不拿着刚卸完那一刻的数下结论
      const recycled = await until(async () => ((await call('metrics')).iframes === 0 && renderers() <= 3 && counts.acquire === counts.release ? { ...memory(), acquire: counts.acquire } : false), `撤掉全部块后没有回到基线：页面进程 ${renderers()} 个，授权 申请 ${counts.acquire} / 释放 ${counts.release}，没释放的是 ${[...open.values()].join('、') || '无'}`, 12_000)
      return { ...shown, recycled }
    })

  }

  // ── 性能对照（实施方案 §10 性能验收）：只在真窗口模式里跑。离屏窗口的帧时钟是定时器给的，
  // 后台会被系统降速、又是软件合成，量出来的掉帧不代表产品。同一段对话去掉全部块，就是无本功能的基线 ──
  if (WINDOWED) {
  await check('性能对照：同一段对话有无可视化块交替各扫三遍；稳定滚动不比无块时差，装卸附近的帧与长任务另记', async () => {
    await cdp('Performance.enable')
    const full = await compare({ steps: 160, label: '全程' })
    const near = await compare({ steps: 60, span: 300, label: '原地' })
    const plain = { full: full.plain, near: near.plain }
    const blocks = { full: full.blocks, near: near.blocks }
    await call('scroll', { top: 6000 })
    await call('settle')
    const blockMemory = { ...memory(), heapMb: await heapMb() }
    await call('corpus', { blocks: false })
    const plainMemory = { ...memory(), heapMb: await heapMb() }
    await call('corpus', { blocks: true })
    const result = { plain, blocks, plainMemory, blockMemory }
    // 无块的基线自己在抖，说明机器正忙：有块那边的数字说明不了这个功能，不下结论，也不算通过
    const noisy = ['full', 'near'].filter((kind) => !clean(plain[kind]))
    if (noisy.length > 0) {
      return { ...result, inconclusive: `无块的基线自己在抖（${noisy.map((kind) => `${kind === 'full' ? '全程' : '原地'} p95 ${plain[kind].all.p95}ms、卡顿帧 ${plain[kind].all.janky}/${plain[kind].all.frames}`).join('；')}），这次不下结论` }
    }
    // 失败时把两组数据都带上：结论要对着数字下
    const detail = JSON.stringify({
      plain: { full: plain.full.all, near: plain.near.far },
      blocks: { full: { all: blocks.full.all, near: blocks.full.near, events: blocks.full.events }, near: { far: blocks.near.far, near: blocks.near.near, events: blocks.near.events } },
    })
    // 稳定滚动（装卸之外的帧）：有块不比无块差
    expect(blocks.near.far.p95 <= plain.near.far.p95 + P95_SLACK_MS, `稳定滚动时掉帧：有块 p95 ${blocks.near.far.p95}ms，无块 ${plain.near.far.p95}ms  ${detail}`)
    expect(blocks.near.far.janky <= plain.near.far.janky + JANK_SLACK, `稳定滚动时明显卡顿（超过 50ms 的帧）更多：有块 ${blocks.near.far.janky}，无块 ${plain.near.far.janky}  ${detail}`)
    // 稳定滚动里的长任务每遍都出现、无块时没有，才算这个功能带来的
    expect(!(blocks.near.farTaskPasses === PASSES && plain.near.farTaskPasses === 0), `有块时稳定滚动每遍都有长任务、无块时没有：${detail}`)
    // 全程（途中装卸）：帧率会掉——每张页面是独立来源、各占一个渲染进程——如实记录；不许的是成片卡住
    const share = (measured) => measured.all.janky / measured.all.frames
    expect(share(blocks.full) <= share(plain.full) + CHURN_JANKY_SHARE, `全程滚动时卡顿帧（超过 50ms）占比 ${(share(blocks.full) * 100).toFixed(1)}%，无块 ${(share(plain.full) * 100).toFixed(1)}%（容差 ${(CHURN_JANKY_SHARE * 100).toFixed(0)} 个百分点）  ${detail}`)
    expect(blocks.full.nearLongest <= CHURN_TASK_MS, `页面装卸附近的主线程单次占用到了 ${blocks.full.nearLongest}ms（上限 ${CHURN_TASK_MS}ms）`)
    return result
  })
  }

  // 退出后的回收：窗口销毁后，页面进程与主窗口的渲染进程一个不剩
  const beforeExit = renderers()
  win.destroy()
  const afterExit = await until(() => { const left = renderers(); return left === 0 ? { left } : false }, `窗口销毁后仍有渲染进程：${JSON.stringify(app.getAppMetrics().map((metric) => metric.type))}`, 10_000).catch((error) => ({ left: `未回收：${error.message}` }))
  checks.push({ name: '退出后的回收：窗口销毁后没有残留的渲染进程', ok: afterExit.left === 0, beforeExit, afterExit })
  console.log(`${afterExit.left === 0 ? '通过' : '失败'}  退出后的回收  ${JSON.stringify({ beforeExit, afterExit })}`)

  const failed = checks.filter((entry) => !entry.ok)
  writeFileSync(join(out, `report-${process.pid}.json`), JSON.stringify({ checks, counts, electron: process.versions.electron, chromium: process.versions.chrome }, null, 2))
  console.log(JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, acquire: counts.acquire, release: counts.release, renderers: renderers(), surface: WINDOWED ? 'window' : 'offscreen', inconclusive: checks.filter((entry) => entry.inconclusive !== undefined).length }))
  if (failed.length === 0) console.log('HTML_RENDER_READING_OK')
  app.exit(failed.length === 0 ? 0 : 1)
}).catch((error) => { console.error(error); app.exit(1) })
