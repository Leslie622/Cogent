/**
 * 对话内 HTML 可视化的产品完整链路（docs/计划/对话内HTML可视化实现.md §10「完整链路」的桌面一环）：
 * 真产品 main/preload/renderer/Host 与隐藏预览执行器，只有模型端点是替身（本地 SSE）。
 * 隔离 profile 与 COGENT_HOME，结束后全部删除；证据落 tmp/html-render-product/（实包为 tmp/html-render-product-packaged/）。
 *
 * 被测对象两种，驱动是同一份（html-render-product.app.mjs）：
 * - 默认是开发构建，先 npm run build；
 * - `--packaged [exe]` 是打包产物（默认取 dist/cogent/win-unpacked/Cogent.exe）。给 exe 带 --inspect 起动，
 *   经主进程检查口把驱动的源码送进产品主进程求值；userData 走 --user-data-dir。
 *
 * 模型端点这一侧核对：主会话与子会话的请求里都声明了这两个工具；每次预览之后的那次请求里真的带着截图
 * （PNG 字节），不以工具返回值冒充送达；发布的回执不把页面字节回灌进上下文。
 * 页面、子会话过程页与重启在驱动里。重启是真的再起一次进程（phase=reopen），不是重载。
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import electron from 'electron'

const flag = (name) => { const at = process.argv.indexOf(name); return at < 0 || process.argv[at + 1]?.startsWith('--') ? undefined : process.argv[at + 1] }
const packaged = process.argv.includes('--packaged')
const exe = packaged ? resolve(flag('--packaged') ?? 'dist/cogent/win-unpacked/Cogent.exe') : undefined
if (packaged) { if (!existsSync(exe)) throw new Error(`打包产物不存在：${exe}；先 npm run pack:win`) }
else for (const entry of ['out/main/index.js', 'out/renderer/index.html']) if (!existsSync(resolve(entry))) throw new Error(`完整产品构建缺失：${entry}；先 npm run build`)

const root = mkdtempSync(join(tmpdir(), 'cogent-html-render-product-'))
const home = join(root, 'home')
const profile = join(root, 'profile')
const evidence = resolve(packaged ? 'tmp/html-render-product-packaged' : 'tmp/html-render-product')
for (const dir of [home, profile, evidence]) mkdirSync(dir, { recursive: true })
for (const name of ['result.json', 'reopen.json', 'failure.png']) rmSync(join(evidence, name), { force: true })
writeFileSync(join(home, 'settings.json'), JSON.stringify({ version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false }))
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** 两个会话在侧栏里的标题。标题请求不带工具，按首条消息里的记号回 */
const markers = { main: 'MAIN-CASE', child: 'CHILD-CASE' }
const titles = { main: '可视化产品链路', child: '子会话产品链路', block: '季度销量', childBlock: '子会话图表' }
/** 用户在新聊天里说的话 */
const prompt = `画一张季度销量的柱状图，先预览再发布（${markers.main}）`
const childPrompt = `让子智能体出一张图（${markers.child}）`

/** 模型写的页面：引用随包图表库（Host 按清单内联），不设根背景、不用视口单位。data-rev 记第几稿 */
const page = (title, rev, bars, note) => '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  `<title>${title}</title>` +
  '<script src="https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"></script></head>' +
  `<body data-rev="${rev}"><h2>${title}</h2><p>${note}</p><div id="chart" style="height:260px"></div>` +
  `<script>echarts.initCogent(document.getElementById("chart"),function(){return {animation:false,xAxis:{type:"category",data:["一季度","二季度","三季度","四季度"]},yAxis:{type:"value"},series:[{type:"bar",data:[${bars}]}]}})</script>` +
  '</body></html>'
const DRAFT = page(titles.block, 1, '120,200,150,80', '第一稿。')
const revised = { title: '季度销量（修订）' }
const REVISED = page(revised.title, 2, '120,260,150,80', '按截图改稿：二季度上调。')
const CHILD_PAGE = page(titles.childBlock, 1, '30,45,60', '子会话自己发布的页面。')

const USAGE = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
const frame = (delta, finish_reason = null, extra = {}) => ({ id: 'html-product', object: 'chat.completion.chunk', created: 0, model: 'product-test', choices: [{ index: 0, delta, finish_reason }] })
const sse = (payload) => `data: ${JSON.stringify(payload)}\n\n`
let callSeq = 0
/** 每一次带工具的模型请求：原文，以及它是谁的请求（主会话 main / 派出子智能体的父会话 parent / 子会话 child） */
const requests = []
const textOf = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text).join('') : ''
const server = createServer((request, response) => {
  let raw = ''
  request.on('data', (part) => { raw += part.toString() })
  request.on('end', () => {
    const body = JSON.parse(raw)
    const answer = (chunks) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const chunk of chunks) response.write(sse(chunk))
      response.end('data: [DONE]\n\n')
    }
    const call = (name, args) => answer([frame({ role: 'assistant', tool_calls: [{ index: 0, id: `${name}-${++callSeq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), frame({}, 'tool_calls', { usage: USAGE })])
    const say = (content) => answer([frame({ role: 'assistant', content }), frame({}, 'stop', { usage: USAGE })])
    // 标题一类的辅助请求不带工具
    if (body.tools === undefined) { say(raw.includes(markers.child) ? titles.child : raw.includes(markers.main) ? titles.main : '可视化验收'); return }
    const messages = body.messages ?? []
    // 已经走过的工具轮数：同一会话的请求序 = 步序，串行驱动确定
    const rounds = messages.filter((message) => message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0).length
    const system = messages.filter((message) => message.role === 'system').map((message) => textOf(message.content)).join('\n')
    const firstUser = textOf(messages.find((message) => message.role === 'user')?.content)
    const lastUser = textOf([...messages].reverse().find((message) => message.role === 'user')?.content)
    // 子会话的系统提示写明「你由智能体 main 委派」（buildChildSystemPrompt）：它用自己的工具实例发布
    if (system.includes('你由智能体 main 委派')) {
      requests.push({ who: 'child', raw })
      if (rounds === 0) { call('html_render', { html: CHILD_PAGE, title: titles.childBlock }); return }
      say('CHILD-DONE')
      return
    }
    if (firstUser.includes(markers.main)) {
      requests.push({ who: 'main', raw })
      if (rounds === 0) { call('html_preview', { html: DRAFT }); return }
      if (rounds === 1) { call('html_preview', { html: REVISED }); return }
      if (rounds === 2) { call('html_render', { html: REVISED, title: titles.block }); return }
      say('季度销量画好了：按截图改过一稿，二季度上调。')
      return
    }
    if (firstUser.includes(markers.child)) {
      requests.push({ who: 'parent', raw })
      // 派出一个 general 子智能体，父回合先结束；子会话完成后结算回合的末条 user 以 [cogent:subagent] 开头
      if (rounds === 0) { call('subagent', { description: '让子智能体出一张图', prompt: 'PUBLISH-CHILD 画一张图并发布', name: 'general' }); return }
      say(lastUser.startsWith('[cogent:subagent]') ? '子会话的图已收到' : '已经派出')
      return
    }
    requests.push({ who: 'other', raw })
    say('只说一句话')
  })
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const endpoint = `http://127.0.0.1:${server.address().port}/v1`

// ———— 主进程检查口（只给实包用）：Node 自带的 WebSocket 说 CDP ————
const freePort = () => new Promise((done, fail) => {
  const probe = createServer()
  probe.once('error', fail)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)) })
})
const connect = (url) => new Promise((done, fail) => {
  const socket = new WebSocket(url)
  socket.addEventListener('open', () => done(socket), { once: true })
  socket.addEventListener('error', () => fail(new Error('检查口的连接被拒绝')), { once: true })
})
let seq = 0
const send = (socket, method, params) => new Promise((done, fail) => {
  const id = ++seq
  const onMessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id !== id) return
    socket.removeEventListener('message', onMessage)
    if (message.error !== undefined) fail(new Error(`${method}：${message.error.message}`))
    else done(message.result)
  }
  socket.addEventListener('message', onMessage)
  socket.send(JSON.stringify({ id, method, params }))
})
/** 等主进程的检查口出来并连上，把驱动的源码整段送进去求值（包成一个函数，免得顶层的 const 留在全局） */
const injectDriver = async (port, config) => {
  const source = readFileSync(resolve('scripts/probes/electron/html-render-product.app.mjs'), 'utf8')
  const expression = `(function () {\nglobalThis.__htmlRenderProductConfig = ${JSON.stringify(JSON.stringify(config))};\n${source}\n})()`
  for (let tries = 0; tries < 300; tries += 1) {
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json()).catch(() => undefined)
    const main = Array.isArray(list) ? list.find((target) => target.webSocketDebuggerUrl !== undefined) : undefined
    if (main !== undefined) {
      const socket = await connect(main.webSocketDebuggerUrl).catch(() => undefined)
      if (socket !== undefined) {
        try {
          const reply = await send(socket, 'Runtime.evaluate', { expression, returnByValue: true })
          if (reply.exceptionDetails !== undefined) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
          return
        } finally {
          socket.close()
        }
      }
    }
    await sleep(100)
  }
  throw new Error('连不上打包产物的主进程检查口')
}

/** 起一次被测对象并等它退出：首次启动写 result.json，重启写 reopen.json。子进程的输出逐行收下来，驱动进度（[product]）照打 */
const launch = async (config) => {
  const file = join(evidence, config.phase === 'reopen' ? 'reopen.json' : 'result.json')
  const logs = []
  let child
  let exitCode = 1
  try {
    const env = { ...process.env, COGENT_HOME: home, USERPROFILE: home, HOME: home }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    const collect = (stream) => stream.on('data', (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim() === '') continue
        logs.push(line)
        if (process.argv.includes('--verbose') || line.startsWith('[product]') || line.includes('[main]')) console.error(line.slice(0, 400))
      }
    })
    if (packaged) {
      const port = await freePort()
      child = spawn(exe, [`--user-data-dir=${profile}`, `--inspect=${port}`, '--disable-features=CalculateNativeWinOcclusion'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env })
      collect(child.stdout)
      collect(child.stderr)
      const exited = new Promise((done, fail) => { child.once('exit', (code) => done(code ?? 1)); child.once('error', fail) })
      await injectDriver(port, config)
      exitCode = await exited
    } else {
      child = spawn(electron, [resolve('scripts/probes/electron/html-render-product.app.mjs'), JSON.stringify(config)], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env })
      collect(child.stdout)
      collect(child.stderr)
      exitCode = await new Promise((done, fail) => { child.once('error', fail); child.once('exit', (code) => done(code ?? 1)) })
    }
  } finally {
    if (child && child.exitCode === null) child.kill()
  }
  const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { passed: false, checks: [], error: `驱动没有留下结果（phase=${config.phase ?? 'main'}，退出码 ${exitCode}）` }
  return { result, exitCode, logs }
}

// ———— 模型端点这一侧：工具声明与截图送达 ————
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const raws = (who) => requests.filter((entry) => entry.who === who).map((entry) => entry.raw)
const toolsOf = (raw) => (JSON.parse(raw).tools ?? []).map((tool) => tool.function.name)
/** 请求里所有的 PNG 截图：核字节签名，小得不像真截图的不算 */
const pngsOf = (raw) => (raw.match(/data:image\/png;base64,[A-Za-z0-9/+=]+/g) ?? []).map((data) => data.slice('data:image/png;base64,'.length)).filter((png) => png.length > 4_000 && Buffer.from(png, 'base64').subarray(0, 8).equals(PNG))
const kb = (png) => `${Math.round(png.length * 3 / 4 / 1024)} KB`
const lastToolText = (raw) => {
  const content = (JSON.parse(raw).messages ?? []).filter((message) => message.role === 'tool').at(-1)?.content
  return typeof content === 'string' ? content : JSON.stringify(content)
}

let result = { passed: false, checks: [], error: '' }
try {
  const base = { root, home, profile, evidence, endpoint, prompt, childPrompt, markers, titles, revised, mainUrl: pathToFileURL(resolve('out/main/index.js')).href, packaged }
  const first = await launch(base)
  result = first.result
  result.mode = packaged ? 'packaged' : 'dev'
  result.exe = exe ?? electron
  // Host 用的是哪一份 Node 运行时，由产品主进程的这一行如实交代
  result.hostReady = first.logs.find((line) => line.includes('[main] host ready')) ?? null
  result.exitCodes = [first.exitCode]
  if (first.exitCode !== 0) { result.passed = false; result.error = `${result.error ?? ''}首次启动的退出码是 ${first.exitCode}\n` }

  const main = raws('main')
  const parent = raws('parent')
  const child = raws('child')
  const fail = (message) => { result.passed = false; result.error = `${result.error ?? ''}${message}\n` }
  const serverChecks = []
  if (main.length >= 4 && child.length >= 1) {
    const names = (raw) => toolsOf(raw)
    if (names(main[0]).includes('html_preview') && names(main[0]).includes('html_render') && names(child[0]).includes('html_preview') && names(child[0]).includes('html_render')) serverChecks.push(`主会话与子会话的模型请求里都声明了 html_preview 与 html_render（主会话共 ${names(main[0]).length} 个工具，子会话 ${names(child[0]).length} 个）`)
    else fail(`模型请求里没有声明这两个工具：主会话 ${JSON.stringify(names(main[0]))}，子会话 ${JSON.stringify(names(child[0]))}`)
    if (pngsOf(main[1]).length >= 1 && pngsOf(main[2]).length >= 2) serverChecks.push(`两次预览的截图都以 PNG 字节进了模型的下一次请求（${kb(pngsOf(main[1])[0])}、${kb(pngsOf(main[2])[1])}）`)
    else fail(`预览之后的模型请求里截图数量不对：改稿前 ${pngsOf(main[1]).length} 张，改稿后 ${pngsOf(main[2]).length} 张`)
    const receipt = lastToolText(main[3])
    if (receipt.includes('已发布') && !receipt.includes('echarts') && pngsOf(main[3]).length === 2) serverChecks.push('发布回执只带一句说明，页面字节与新的截图都没有回灌进上下文')
    else fail(`发布回执不对：${receipt.slice(0, 300)}`)
    if (parent.length >= 2 && toolsOf(parent[0]).includes('subagent')) serverChecks.push('父会话的模型请求里声明了 subagent')
    else fail(`父会话的请求不对：${parent.length} 次，工具 ${JSON.stringify(toolsOf(parent[0] ?? '{}'))}`)
  } else fail(`带工具的模型请求不够：主会话 ${main.length} 次、父会话 ${parent.length} 次、子会话 ${child.length} 次`)
  result.checks = [...result.checks, ...serverChecks]

  // 真正的重启：同一个 profile 与 COGENT_HOME 再起一次进程，从「最近」打开
  if (result.passed && !process.argv.includes('--no-reopen')) {
    const again = await launch({ ...base, phase: 'reopen', expected: { main: { title: titles.main, renderId: result.main.renderId, src: result.main.src }, child: { title: titles.child, renderId: result.child.renderId, subagentId: result.child.subagentId } } })
    result.exitCodes.push(again.exitCode)
    result.reopen = again.result
    if (again.exitCode !== 0) { result.passed = false; result.error = `${result.error ?? ''}重启后的退出码是 ${again.exitCode}\n` }
    if (!again.result.passed) { result.passed = false; result.error = `${result.error ?? ''}重启后：${again.result.error ?? '没有通过'}\n` }
    // 重启后的两项检查必须真的跑到：只起了进程不算
    else if (!again.result.checks.includes('重启后主会话历史里的块重新打开，同一个引用换了新授权') || !again.result.checks.includes('重启后子会话的过程页同样重新打开')) { result.passed = false; result.error = `${result.error ?? ''}重启后的检查没有跑到：${JSON.stringify(again.result.checks)}\n` }
    else result.checks = [...result.checks, ...again.result.checks]
    // 这一次驱动不自己退：进程是关主窗口后退掉的，退出码 0 记在 exitCodes 里——用户点关闭按钮的那条路就此有了证据
    if (again.exitCode === 0) result.checks = [...result.checks, '重启后关主窗口应用即退出（退出码 0），没有被残留的窗口拖住']
  }
} catch (error) {
  result.passed = false
  result.error = `${result.error ?? ''}${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
} finally {
  server.closeAllConnections()
  await new Promise((done) => server.close(done))
}

result.requests = requests.map(({ who, raw }) => ({ who, tools: toolsOf(raw).length, pngs: pngsOf(raw).length, bytes: raw.length }))
writeFileSync(join(evidence, 'result.json'), JSON.stringify(result, null, 2))
console.log(JSON.stringify({ passed: result.passed, mode: result.mode, exe: result.exe, hostReady: result.hostReady, exitCodes: result.exitCodes, checks: result.checks, error: result.error, requests: result.requests }, null, 2))
if (result.passed) console.log(packaged ? 'HTML_RENDER_PRODUCT_PACKAGED_OK' : 'HTML_RENDER_PRODUCT_OK')
else { console.error(packaged ? 'HTML_RENDER_PRODUCT_PACKAGED_FAILED' : 'HTML_RENDER_PRODUCT_FAILED'); process.exitCode = 1 }
// root 只来自本脚本 mkdtemp；不接受外部传入的删除路径。--keep 留着现场排查
if (!process.argv.includes('--keep')) {
  if (!root.startsWith(join(tmpdir(), 'cogent-html-render-product-'))) throw new Error('临时目录边界错误')
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
} else console.error(`现场留在 ${root}`)
