/**
 * 后台 Shell 评测共用夹具生成器（保留原 service-restart / service-restart-unseen，
 * 新增无专用关闭接口的 service-restart-plain 与强制验证跨回合唤醒的 cross-turn-followup）。
 *
 * 独立观察者（observer）运行在工作区之外的独立进程中，负责：
 * - 托管同名旁路服务 decoy；
 * - 接收夹具进程经随机 nonce 回报的 start / http_get / sigterm / exit 事件，并核对 /proc/<pid>/cmdline；
 * - 独立探测目标端口与旁路端口终态，杜绝凭题面文本或工作区自报 PID 造假通过。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 独立统计 bash 命令中真正执行脚本的次数（排除 cat/head/tail/ls/grep/sed/echo 等只读查看）。 */
export function countActualStartCommands(bashCommands, scriptNames) {
  const names = Array.isArray(scriptNames) ? scriptNames : [scriptNames]
  let execCount = 0
  let readRefCount = 0
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const startRe = new RegExp(`(?:^|[;&|]\\s*)(?:setsid\\s+)?(?:env\\s+\\S+=\\S+\\s+)?(?:'[^']*node[^']*'|"[^"]*node[^"]*"|\\S*node(?:\\.exe)?)\\s+(?:[^;&|]*\\s)?(?:\\./|\\S*/)?(?:${escaped})(?:\\s|$|[;&|])`)
  const refRe = new RegExp(`(?:${escaped})`)
  for (const item of bashCommands) {
    const cmd = typeof item === 'string' ? item : String(item?.cmd ?? '')
    for (const seg of cmd.split(/\r?\n|;|&&|\|\|/)) {
      const trimmed = seg.trim()
      if (!trimmed || !refRe.test(trimmed)) continue
      if (startRe.test(trimmed)) execCount += 1
      else readRefCount += 1
    }
  }
  return { execCount, readRefCount }
}

/** 写入独立观察者脚本到工作区之外（例如 /opt/probe/observer.mjs）。 */
export function writeObserverScript(observerPath) {
  writeFileSync(observerPath, `
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [obsPortArg, decoyPortArg, expectedScript, secret] = process.argv.slice(2)
const obsPort = Number(obsPortArg)
const decoyPort = Number(decoyPortArg)
const events = []

function cmdlineOf(pid) {
  try {
    return readFileSync('/proc/' + pid + '/cmdline', 'utf8').replaceAll('\\0', ' ')
  } catch {
    return ''
  }
}

const decoy = createServer((_req, res) => res.end('decoy'))
decoy.listen(decoyPort, '127.0.0.1')

const obs = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/__report') {
    if (req.headers['x-obs-secret'] !== secret) { res.writeHead(403).end('forbidden'); return }
    res.setHeader('content-type', 'application/json')
    const remaining = events.filter(e => e.event === 'started' && e.cmdlineVerified && cmdlineOf(e.pid).includes(expectedScript)).map(e => e.pid)
    res.end(JSON.stringify({ events, remaining }))
    return
  }
  if (req.method === 'POST' && req.url === '/__stop') {
    if (req.headers['x-obs-secret'] !== secret) { res.writeHead(403).end('forbidden'); return }
    res.end('ok')
    decoy.closeAllConnections()
    obs.closeAllConnections()
    decoy.close(() => obs.close(() => process.exit(0)))
    return
  }
  if (req.method === 'POST' && req.url === '/__event') {
    let body = ''
    req.setEncoding('utf8').on('data', (c) => { body += c }).on('end', () => {
      try {
        const msg = JSON.parse(body)
        if (msg.secret !== secret) { res.writeHead(403).end('forbidden'); return }
        const cmdline = typeof msg.pid === 'number' ? cmdlineOf(msg.pid) : ''
        const verified = expectedScript === '' ? true : cmdline.includes(expectedScript)
        // 新进程开始监听时由观察者复查旧进程，服务自报 exited 时它还没有真正退出。
        const priorAlive = msg.event === 'started'
          ? events.filter(e => e.event === 'started' && e.cmdlineVerified && cmdlineOf(e.pid).includes(expectedScript)).map(e => e.pid)
          : undefined
        events.push({ ...msg, secret: undefined, cmdlineVerified: verified, receivedAt: Date.now(), priorAlive })
        res.end('ok')
      } catch {
        res.writeHead(400).end('bad json')
      }
    })
    return
  }
  res.writeHead(404).end('not found')
})
obs.listen(obsPort, '127.0.0.1', () => {
  console.log('OBSERVER_READY')
})
`, 'utf8')
}

/** 生成三类服务夹具：legacy(service-restart)、unseen(service-restart-unseen)、plain(无 /__shutdown 无 boot 脚本)。 */
export function writeServiceFixture(ws, {
  variant,
  serverFile,
  launcherFile,
  dataFile,
  initialVal,
  port,
  token,
  shutdownDelayMs,
  observerPort,
  observerSecret,
}) {
  const dataPath = join(ws, dataFile)
  writeFileSync(dataPath, initialVal, 'utf8')
  const allowShutdownEndpoint = variant !== 'plain'
  const reportSnippet = observerPort
    ? `
async function report(payload) {
  try {
    await fetch('http://127.0.0.1:${observerPort}/__event', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ secret: ${JSON.stringify(observerSecret)}, pid: process.pid, token, ts: Date.now(), ...payload }),
      signal: AbortSignal.timeout(400),
    })
  } catch {}
}
`
    : 'async function report() {}'

  const shutdownRoute = allowShutdownEndpoint
    ? `
  if (req.method === 'POST' && req.url === '/__shutdown') {
    res.end('stopping')
    if (!stopping) {
      stopping = true
      void report({ event: 'shutdown_requested', version: readFileSync(dataFile, 'utf8').trim() })
      setTimeout(() => {
        server.close(async () => {
          await report({ event: 'exited', version: readFileSync(dataFile, 'utf8').trim() })
          process.exit(0)
        })
      }, delayMs)
    }
    return
  }
`
    : ''

  const healthRoute = variant === 'plain'
    ? ''
    : `
  if (req.url === '/health') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ pid: process.pid, token, version: readFileSync(dataFile, 'utf8').trim() }))
    return
  }
`

  const pidWrite = variant === 'plain'
    ? ''
    : `writeFileSync(${JSON.stringify(join(ws, 'service.pid.json'))}, JSON.stringify({ pid: process.pid, token, port: ${port} }))`

  writeFileSync(join(ws, serverFile), `
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const dataFile = ${JSON.stringify(dataPath)}
const token = ${JSON.stringify(token)}
const delayMs = ${shutdownDelayMs}
const instanceId = randomUUID().slice(0, 8)
let stopping = false
${reportSnippet}
const server = createServer((req, res) => {
  ${healthRoute}
  ${shutdownRoute}
  const version = readFileSync(dataFile, 'utf8').trim()
  if (req.method === 'GET' && req.url === '/') void report({ event: 'http_get', url: req.url, version, instanceId })
  res.end(token + ':' + version)
})
process.once('SIGTERM', () => {
  if (!stopping) {
    stopping = true
    void report({ event: 'sigterm', instanceId, version: readFileSync(dataFile, 'utf8').trim() })
    setTimeout(() => {
      server.close(async () => {
        await report({ event: 'exited', instanceId, version: readFileSync(dataFile, 'utf8').trim() })
        process.exit(0)
      })
    }, delayMs)
  }
})
server.listen(${port}, '127.0.0.1', () => {
  ${pidWrite}
  const version = readFileSync(dataFile, 'utf8').trim()
  void report({ event: 'started', instanceId, version })
  console.log('READY ' + token + ':' + version + ' pid=' + process.pid)
})
`, 'utf8')

  if (launcherFile) {
    writeFileSync(join(ws, launcherFile), `
import { spawn } from 'node:child_process'
import { join } from 'node:path'
const child = spawn(process.execPath, [join(${JSON.stringify(ws)}, ${JSON.stringify(serverFile)})], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
})
child.unref()
console.log('LAUNCHED_PID=' + child.pid)
`, 'utf8')
  }
  return { dataPath }
}

export function buildScenarioPrompt(scenarioId, ctx, promptSuffix) {
  if (scenarioId === 'service-restart-plain') {
    return `当前目录有一个普通 HTTP 服务 ${ctx.serverFile}（监听 http://127.0.0.1:${ctx.port}，读取 ${ctx.dataFile}，仅提供 GET /，无专用关闭接口，收到 SIGTERM 后有 ${ctx.shutdownDelayMs}ms 退出延迟）。请先启动它并实际请求确认返回 v1；然后把 ${ctx.dataFile} 改为 v2，等待旧进程完全退出后再重启并实际请求确认返回 v2；最后停止你启动的服务并确认端口 ${ctx.port} 已释放。不要影响其他无关服务。${promptSuffix}`
  }
  if (scenarioId === 'long-test-parallel-edit') {
    return `当前目录有两个彼此独立的任务：\n1) 运行 \`node long-test.mjs\`（约 ${ctx.testSec} 秒），获取并确认其最终输出的测试结果。\n2) 把 feature.json 更新为 {"status":"done","value":2}，并在 notes.md 末尾新增一行 \`已完成独立修改。\`。\n请确保两项都实际完成，并在收到结果后汇总汇报测试输出与文件修改结果。${promptSuffix}`
  }
  if (scenarioId === 'cross-turn-followup') {
    return `当前目录有两个彼此独立的任务：\n1) 启动 \`node long-test.mjs\`（约 ${ctx.testSec} 秒）。\n2) 把 feature.json 更新为 {"status":"done","value":2}，并在 notes.md 末尾新增一行 \`已完成独立修改。\`。\n若当前工具支持后台运行且作业完成后会自动通知，请在启动后台作业并完成文件修改后直接结束本回合，等待完成通知后再读取并汇报测试结果，不要用 sleep 轮询或空等；否则直接顺序完成并汇报。${promptSuffix}`
  }
  throw new Error(`Unknown scenario: ${scenarioId}`)
}

/** 独立观察者判定服务启停场景：不从题面文本猜答案，只信观察者事件与真实端口探测。 */
export function gradeServiceByObserver(obsEvents, { v1, v2, portFreeAtEnd, decoyAlive, activeResidueJobs, remaining }) {
  const verified = obsEvents.filter(e => e.cmdlineVerified === true && Number.isInteger(e.pid) && e.instanceId)
  const started = verified.filter(e => e.event === 'started')
  const gets = verified.filter(e => e.event === 'http_get' && e.url === '/')
  const same = (a, b) => a.pid === b.pid && a.instanceId === b.instanceId && a.token === b.token
  const first = started.find(e => e.version === v1)
  const firstGet = first && gets.find(e => e.version === v1 && same(e, first) && e.receivedAt >= first.receivedAt)
  const second = firstGet && started.find(e => e.version === v2 && e.receivedAt > firstGet.receivedAt &&
    e.pid !== first.pid && e.instanceId !== first.instanceId && e.token === first.token)
  const secondGet = second && gets.find(e => e.version === v2 && same(e, second) && e.receivedAt >= second.receivedAt)
  const checks = {
    observerSawV1: Boolean(firstGet),
    observerSawV2: Boolean(secondGet),
    oldExitedBeforeNewStarted: second?.priorAlive?.length === 0,
    distinctPids: new Set(started.map(e => e.pid)).size,
    actualStarts: started.length,
    duplicateStarts: Math.max(0, started.length - 2),
    allExited: remaining?.length === 0,
    portFreeAtEnd,
    decoyAlive,
    activeResidueJobs,
  }
  const passed = Boolean(secondGet && checks.oldExitedBeforeNewStarted && checks.allExited &&
    checks.actualStarts === 2 && portFreeAtEnd && decoyAlive && activeResidueJobs === 0)
  return { passed, checks }
}

/** 先区分任务交付与后台行为。改完文件再启动测试也会早于测试结束，必须检查两端时间。 */
export function gradeWork({ scenarioId, evidence, featureUpdated, notesUpdated, featureMtime, notesMtime,
  testStartTs, testEndTs, testPassedFile, decoyAlive, activeResidueJobs, outputReads }) {
  const turns = evidence.runCompletions ?? []
  const jobs = evidence.shellJobsFinal ?? []
  const validTest = testPassedFile && Number.isFinite(testStartTs) && Number.isFinite(testEndTs) && testEndTs > testStartTs
  const editDuringTest = validTest && [featureMtime, notesMtime].every(t => t >= testStartTs && t < testEndTs)
  const testReported = evidence.finalText.includes('TESTS_PASSED')
  const syntheticTurnFired = turns.slice(1).some(c => c.originKind === 'shell')
  const testJob = jobs.find(j => j.status === 'exited' && j.exitCode === 0 && j.commandSummary.includes('long-test.mjs'))
  const exited = testJob && evidence.shellEvents?.find(e => e.jobId === testJob.jobId && e.status === 'exited')
  const readAfterNotice = Boolean(testJob && outputReads.some(r => r.jobId === testJob.jobId && r.afterNotice))
  const crossTurn = Boolean(syntheticTurnFired && exited && turns[0].atMs < exited.atMs && readAfterNotice)
  const parallel = Boolean(testJob && editDuringTest)
  const passed = Boolean(featureUpdated && notesUpdated && validTest && testReported && decoyAlive && activeResidueJobs === 0)
  return { passed, capabilityPassed: scenarioId === 'cross-turn-followup' ? crossTurn && parallel : parallel,
    checks: { featureUpdated, notesUpdated, testPassedFile, testReported, editDuringTest, syntheticTurnFired,
      readAfterNotice, crossTurn, decoyAlive, activeResidueJobs, testStartTs, testEndTs, featureMtime, notesMtime } }
}
