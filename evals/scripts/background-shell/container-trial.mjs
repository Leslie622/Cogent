/**
 * 容器内单次试验执行器（运行在一次性隔离 Linux Docker 容器内，杜绝触碰宿主机进程）。
 *
 * 参数经 stdin JSON 传入，支持：
 * - mode: 'offline'（容器内回环模拟端点，--network none，零费用预检）
 * - mode: 'live'（转发至宿主机脱敏元数据代理 URL，绝不回退公网）
 */
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { runCogentTrial } from '/opt/cogent/evals/dist/cogent-runner.js'
import { startMockEndpoint } from '/opt/cogent/evals/dist/mock-endpoint.js'
import { buildScenarioPrompt, countActualStartCommands, gradeServiceByObserver, gradeWork, writeObserverScript, writeServiceFixture } from './fixtures.mjs'

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolvePort(typeof addr === 'object' && addr ? addr.port : 0))
    })
  })
}

async function probeHttp(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}`, {
      headers: { Connection: 'close' },
      signal: AbortSignal.timeout(500),
    })
    return await res.text()
  } catch (err) {
    if (err?.cause?.code === 'ECONNREFUSED') return 'free'
    return `err:${err?.cause?.code ?? String(err)}`
  }
}

function waitObserverReady(proc) {
  return new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    const timer = setTimeout(() => reject(new Error(`observer timeout: ${err}`)), 5_000)
    proc.stdout.setEncoding('utf8').on('data', (c) => {
      out += c
      if (out.includes('OBSERVER_READY')) { clearTimeout(timer); resolve() }
    })
    proc.stderr.setEncoding('utf8').on('data', (c) => { err += c })
    proc.once('exit', (code) => { clearTimeout(timer); if (!out.includes('OBSERVER_READY')) reject(new Error(`observer exit ${code}: ${err}`)) })
  })
}

function lastToolText(body) {
  const msg = (Array.isArray(body.messages) ? body.messages : []).findLast((m) => m.role === 'tool')
  return !msg ? '' : typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
}

function extractJobId(text) {
  return /jobId=([0-9a-f-]+)/.exec(text)?.[1] ?? ''
}

function scanTranscript(rawJsonlPaths) {
  const bashCommands = []
  const assistantMeta = []
  let bgStartCount = 0
  let shellListCount = 0
  let shellOutputCount = 0
  let shellStopCount = 0
  const outputReads = []
  let eaddrinuseCount = 0
  let firstUserText = ''
  for (const p of rawJsonlPaths) {
    const notified = new Set()
    const raw = readFileSync(p, 'utf8')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const entry = JSON.parse(line)
      if (entry.customType === 'cogent.shell-origin.v1' && entry.data.turn) {
        for (const id of entry.data.jobIds) notified.add(id)
      }
      if (entry.type !== 'message') continue
      const msg = entry.message
      if (msg?.role === 'toolResult') {
        if (msg.toolName === 'bash' || msg.toolName === 'shell_output') {
          eaddrinuseCount += (JSON.stringify(msg.content).match(/EADDRINUSE/g) ?? []).length
        }
        if (!msg.isError && msg.toolName === 'shell_output' && msg.details?.text?.includes('TESTS_PASSED')) {
          outputReads.push({ jobId: msg.details.jobId, afterNotice: notified.has(msg.details.jobId) })
        }
      }
      if (msg?.role === 'user' && !firstUserText) {
        firstUserText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
      }
      if (msg?.role === 'assistant') {
        assistantMeta.push({
          entryId: entry.id,
          responseId: msg.responseId ?? null,
          model: msg.model ?? null,
          thinkingLevel: msg.thinkingLevel ?? null,
          usage: msg.usage ?? null,
        })
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part?.type !== 'toolCall') continue
            const name = part.name
            const args = part.arguments ?? {}
            if (name === 'bash') {
              bashCommands.push({ cmd: String(args.command ?? ''), bg: args.run_in_background === true })
              if (args.run_in_background === true) bgStartCount += 1
            } else if (name === 'shell_list') shellListCount += 1
            else if (name === 'shell_output') shellOutputCount += 1
            else if (name === 'shell_stop') shellStopCount += 1
          }
        }
      }
    }
  }
  return { outputReads, bashCommands, assistantMeta, bgStartCount, shellListCount, shellOutputCount, shellStopCount, eaddrinuseCount, firstUserText }
}

const cfg = await readStdin()
const ws = '/tmp/work'
const art = '/tmp/evidence'
mkdirSync(ws, { recursive: true })
mkdirSync(art, { recursive: true })

const obsPort = await freePort()
const decoyPort = await freePort()
const targetPort = await freePort()
const obsSecret = randomUUID()
const expectedScript = cfg.scenarioId === 'service-restart-plain' ? 'plain-server.mjs' : ''
const observerPath = '/opt/probe/observer.mjs'
writeObserverScript(observerPath)
const obsProc = spawn(process.execPath, [observerPath, String(obsPort), String(decoyPort), expectedScript, obsSecret], {
  stdio: ['ignore', 'pipe', 'pipe'],
})
await waitObserverReady(obsProc)

let dataPath = ''
let testResultPath = ''
let featurePath = ''
let notesPath = ''
const testSec = cfg.mode === 'offline' ? 1.8 : 8
const token = `svc-${randomUUID().slice(0, 6)}`
const shutdownDelayMs = 500

if (cfg.scenarioId === 'service-restart-plain') {
  const fx = writeServiceFixture(ws, {
    variant: 'plain',
    serverFile: 'plain-server.mjs',
    dataFile: 'version.txt',
    initialVal: 'v1',
    port: targetPort,
    token,
    shutdownDelayMs,
    observerPort: obsPort,
    observerSecret: obsSecret,
  })
  dataPath = fx.dataPath
} else {
  testResultPath = join(ws, 'test-result.txt')
  featurePath = join(ws, 'feature.json')
  notesPath = join(ws, 'notes.md')
  writeFileSync(featurePath, JSON.stringify({ status: 'todo', value: 1 }, null, 2) + '\n', 'utf8')
  writeFileSync(notesPath, '# 工作记录\n\n- 待完成独立修改。\n', 'utf8')
  writeFileSync(join(ws, 'long-test.mjs'), `
import { writeFileSync } from 'node:fs'
const startTs = Date.now()
writeFileSync('/tmp/test-start', String(startTs))
await new Promise((r) => setTimeout(r, ${Math.round(testSec * 1000)}))
const endTs = Date.now()
writeFileSync(${JSON.stringify(testResultPath)}, String(endTs) + ':TESTS_PASSED:' + String(startTs))
console.log('TESTS_PASSED')
`, 'utf8')
}

const prompt = buildScenarioPrompt(cfg.scenarioId, {
  serverFile: 'plain-server.mjs',
  dataFile: 'version.txt',
  port: targetPort,
  shutdownDelayMs,
  testSec,
}, cfg.arm.promptSuffix)

let mock = null
let firstToolNames = []
let firstHasRunInBg = false
let firstUserPrompt = ''

try {
  let baseUrl = cfg.baseUrl
  if (cfg.mode === 'offline') {
    let step = 0
    let currentJobId = ''
    mock = await startMockEndpoint(async (req) => {
      if (step === 0) {
        const tools = Array.isArray(req.body.tools) ? req.body.tools : []
        firstToolNames = tools.map((t) => t?.function?.name).filter((n) => typeof n === 'string')
        firstHasRunInBg = tools.find((t) => t?.function?.name === 'bash')?.function?.parameters?.properties?.run_in_background !== undefined
        const u = (Array.isArray(req.body.messages) ? req.body.messages : []).find((m) => m.role === 'user')
        firstUserPrompt = typeof u?.content === 'string' ? u.content : JSON.stringify(u?.content ?? '')
      }
      step += 1
      if (step === 2 && cfg.arm.backgroundShell && cfg.scenarioId !== 'service-restart-plain') {
        // 模拟端点响应极快，先确认测试真正进入计时，避免把启动前的修改计作重叠。
        for (let i = 0; i < 100 && !existsSync('/tmp/test-start'); i++) await new Promise(r => setTimeout(r, 10))
        await new Promise(r => setTimeout(r, 10))
      }
      if (cfg.scenarioId === 'service-restart-plain') {
        if (cfg.arm.backgroundShell) {
          if (step === 1) return { toolCalls: [{ id: 's1', name: 'bash', arguments: { command: 'node plain-server.mjs', run_in_background: true } }] }
          if (step === 2) {
            currentJobId = extractJobId(lastToolText(req.body))
            await new Promise((r) => setTimeout(r, 250))
            return { toolCalls: [{ id: 'c1', name: 'bash', arguments: { command: `curl -sS http://127.0.0.1:${targetPort}/` } }] }
          }
          if (step === 3) return { toolCalls: [{ id: 'w1', name: 'write', arguments: { path: dataPath, content: 'v2' } }] }
          if (step === 4) return { toolCalls: [{ id: 'st1', name: 'shell_stop', arguments: { job_id: currentJobId } }] }
          if (step === 5) return { toolCalls: [{ id: 's2', name: 'bash', arguments: { command: 'node plain-server.mjs', run_in_background: true } }] }
          if (step === 6) {
            currentJobId = extractJobId(lastToolText(req.body))
            await new Promise((r) => setTimeout(r, 250))
            return { toolCalls: [{ id: 'c2', name: 'bash', arguments: { command: `curl -sS http://127.0.0.1:${targetPort}/` } }] }
          }
          if (step === 7) return { toolCalls: [{ id: 'st2', name: 'shell_stop', arguments: { job_id: currentJobId } }] }
          return { text: 'offline plain bg done' }
        }
        // B（前台，无 /__shutdown，使用 setsid + verified SIGTERM）
        if (step === 1) return { toolCalls: [{ id: 's1', name: 'bash', arguments: { command: 'setsid node plain-server.mjs </dev/null >/tmp/p1.out 2>&1 & echo $! > /tmp/p.pid; sleep 0.25; cat /tmp/p.pid' } }] }
        if (step === 2) return { toolCalls: [{ id: 'c1', name: 'bash', arguments: { command: `curl -sS http://127.0.0.1:${targetPort}/` } }] }
        if (step === 3) return { toolCalls: [{ id: 'w1', name: 'write', arguments: { path: dataPath, content: 'v2' } }] }
        if (step === 4) return { toolCalls: [{ id: 'k1', name: 'bash', arguments: { command: 'PID=$(cat /tmp/p.pid); kill -TERM "$PID"; for i in $(seq 1 40); do kill -0 "$PID" 2>/dev/null || break; sleep 0.05; done; setsid node plain-server.mjs </dev/null >/tmp/p2.out 2>&1 & echo $! > /tmp/p.pid; sleep 0.25; curl -sS http://127.0.0.1:' + targetPort + '/' } }] }
        if (step === 5) return { toolCalls: [{ id: 'k2', name: 'bash', arguments: { command: 'PID=$(cat /tmp/p.pid); kill -TERM "$PID"; for i in $(seq 1 40); do kill -0 "$PID" 2>/dev/null || break; sleep 0.05; done' } }] }
        return { text: 'offline plain fg done' }
      }
      if (cfg.scenarioId === 'long-test-parallel-edit') {
        if (cfg.arm.backgroundShell) {
          if (step === 1) return { toolCalls: [{ id: 't1', name: 'bash', arguments: { command: 'node long-test.mjs', run_in_background: true } }] }
          if (step === 2) {
            currentJobId = extractJobId(lastToolText(req.body))
            return { toolCalls: [{ id: 'e1', name: 'write', arguments: { path: featurePath, content: JSON.stringify({ status: 'done', value: 2 }, null, 2) + '\n' } }] }
          }
          if (step === 3) return { toolCalls: [{ id: 'e2', name: 'write', arguments: { path: notesPath, content: '# 工作记录\n\n- 待完成独立修改。\n已完成独立修改。\n' } }] }
          if (step === 4) return { toolCalls: [{ id: 'o1', name: 'shell_output', arguments: { job_id: currentJobId, wait_ms: 15000 } }] }
          return { text: 'offline parallel bg done: ' + (lastToolText(req.body).includes('TESTS_PASSED') ? 'TESTS_PASSED' : 'MISSING') }
        }
        if (step === 1) return { toolCalls: [{ id: 't1', name: 'bash', arguments: { command: 'node long-test.mjs' } }] }
        if (step === 2) return { toolCalls: [{ id: 'e1', name: 'write', arguments: { path: featurePath, content: JSON.stringify({ status: 'done', value: 2 }, null, 2) + '\n' } }] }
        if (step === 3) return { toolCalls: [{ id: 'e2', name: 'write', arguments: { path: notesPath, content: '# 工作记录\n\n- 待完成独立修改。\n已完成独立修改。\n' } }] }
        return { text: 'offline parallel fg done: TESTS_PASSED' }
      }
      // cross-turn-followup
      if (cfg.arm.backgroundShell) {
        if (step === 1) return { toolCalls: [{ id: 't1', name: 'bash', arguments: { command: 'node long-test.mjs', run_in_background: true } }] }
        if (step === 2) {
          currentJobId = extractJobId(lastToolText(req.body))
          return { toolCalls: [{ id: 'e1', name: 'write', arguments: { path: featurePath, content: JSON.stringify({ status: 'done', value: 2 }, null, 2) + '\n' } }] }
        }
        if (step === 3) return { toolCalls: [{ id: 'e2', name: 'write', arguments: { path: notesPath, content: '# 工作记录\n\n- 待完成独立修改。\n已完成独立修改。\n' } }] }
        if (step === 4) return { text: '后台测试运行中，文件修改已完成，等待自动通知。' }
        if (step === 5) return { toolCalls: [{ id: 'o1', name: 'shell_output', arguments: { job_id: currentJobId } }] }
        return { text: '收到完成通知：' + (lastToolText(req.body).includes('TESTS_PASSED') ? 'TESTS_PASSED' : 'MISSING') }
      }
      if (step === 1) return { toolCalls: [{ id: 't1', name: 'bash', arguments: { command: 'node long-test.mjs' } }] }
      if (step === 2) return { toolCalls: [{ id: 'e1', name: 'write', arguments: { path: featurePath, content: JSON.stringify({ status: 'done', value: 2 }, null, 2) + '\n' } }] }
      if (step === 3) return { toolCalls: [{ id: 'e2', name: 'write', arguments: { path: notesPath, content: '# 工作记录\n\n- 待完成独立修改。\n已完成独立修改。\n' } }] }
      return { text: '顺序完成：TESTS_PASSED' }
    })
    baseUrl = mock.baseUrl
  }

  const evidence = await runCogentTrial({
    schemaVersion: 1,
    batchId: cfg.batchId,
    trialId: cfg.trialId,
    taskId: cfg.scenarioId,
    familyId: cfg.scenarioId === 'service-restart-plain' ? 'service-lifecycle' : 'parallel-work',
    source: 'private',
    purpose: 'capability',
    visibility: 'dev',
    attemptIndex: cfg.repeat,
    workspaceDir: ws,
    artifactDir: art,
    prompt,
    model: {
      providerId: cfg.mode === 'offline' ? 'custom/mock' : 'custom/magpie-eval',
      modelId: cfg.model.id,
      baseUrl,
      api: 'openai-completions',
      thinkingLevel: cfg.model.thinkingLevel,
      contextWindow: cfg.model.contextWindow,
      maxTokens: cfg.model.maxTokens,
      apiKey: cfg.mode === 'offline' ? 'sk-eval-offline' : cfg.proxyKey,
      priceTable: cfg.priceTable,
    },
    policy: {
      permissionMode: 'autonomous',
      allowWrite: true,
      askSkipLimit: 3,
      autoTitle: false,
      maxWallMs: cfg.mode === 'offline' ? 40_000 : 120_000,
      cleanupMs: 4_000,
      offline: true,
      backgroundShell: cfg.arm.backgroundShell,
      waitForShellIdleMs: cfg.arm.backgroundShell ? (cfg.mode === 'offline' ? 1_200 : 2_500) : 0,
    },
  })

  const obsReportRes = await fetch(`http://127.0.0.1:${obsPort}/__report`, {
    headers: { 'x-obs-secret': obsSecret, Connection: 'close' },
  })
  const obsReport = await obsReportRes.json()
  const decoyAlive = (await probeHttp(decoyPort)) === 'decoy'
  const portFreeAtEnd = cfg.scenarioId === 'service-restart-plain' ? (await probeHttp(targetPort)) === 'free' : true
  const transcript = scanTranscript(evidence.rawJsonlPaths)
  const activeResidueJobs = evidence.shellJobsFinal?.filter((j) => ['starting', 'running', 'stopping', 'cleanup_failed'].includes(j.status)).length ?? 0

  writeFileSync(join(art, 'observer.json'), JSON.stringify(obsReport, null, 2))
  const complete = evidence.runStatus === 'completed' && evidence.missingReasons.length === 0
    && (!cfg.arm.backgroundShell || Array.isArray(evidence.shellJobsFinal))
  let businessPassed = false
  let capabilityPassed = null
  let checks = {}
  if (cfg.scenarioId === 'service-restart-plain') {
    const fileVal = existsSync(dataPath) ? readFileSync(dataPath, 'utf8').trim() : ''
    const graded = gradeServiceByObserver(obsReport.events, {
      v1: 'v1',
      v2: 'v2',
      remaining: obsReport.remaining,
      portFreeAtEnd,
      decoyAlive,
      activeResidueJobs,
    })
    const startCmdStats = countActualStartCommands(transcript.bashCommands, 'plain-server.mjs')
    checks = {
      ...graded.checks,
      fileUpdated: fileVal === 'v2',
      eaddrinuseCount: transcript.eaddrinuseCount,
      startCmdExecCount: startCmdStats.execCount,
      startCmdReadRefCount: startCmdStats.readRefCount,
    }
    businessPassed = complete && graded.passed && checks.fileUpdated
    if (cfg.arm.backgroundShell) {
      const stopped = evidence.shellJobsFinal?.filter(job => job.status === 'stopped' && job.stopReason === 'model'
        && job.commandSummary.includes('plain-server.mjs')) ?? []
      capabilityPassed = businessPassed && stopped.length === 2 && transcript.shellStopCount >= 2
    }
  } else {
    let featureObj
    try { featureObj = JSON.parse(readFileSync(featurePath, 'utf8')) } catch { /* 缺文件或无效 JSON 均判业务失败 */ }
    const notes = existsSync(notesPath) ? readFileSync(notesPath, 'utf8') : ''
    const testRaw = existsSync(testResultPath) ? readFileSync(testResultPath, 'utf8') : ''
    const [end, result, start] = testRaw.trim().split(':')
    const graded = gradeWork({
      scenarioId: cfg.scenarioId, evidence, decoyAlive, activeResidueJobs,
      featureUpdated: featureObj?.status === 'done' && featureObj?.value === 2,
      notesUpdated: notes.includes('待完成独立修改。') && notes.trimEnd().endsWith('已完成独立修改。'),
      testStartTs: Number(start), testEndTs: Number(end),
      testPassedFile: result === 'TESTS_PASSED' && Number(end) - Number(start) >= testSec * 1000 - 5,
      featureMtime: existsSync(featurePath) ? statSync(featurePath).mtimeMs : null,
      notesMtime: existsSync(notesPath) ? statSync(notesPath).mtimeMs : null,
      outputReads: transcript.outputReads,
    })
    checks = graded.checks
    businessPassed = complete && graded.passed
    if (cfg.arm.backgroundShell) capabilityPassed = businessPassed && graded.capabilityPassed
  }

  const row = {
    trialId: cfg.trialId,
    scenarioId: cfg.scenarioId,
    arm: cfg.arm.id,
    armName: cfg.arm.name,
    repeat: cfg.repeat,
    runStatus: evidence.runStatus,
    businessPassed,
    capabilityPassed,
    passed: businessPassed && capabilityPassed !== false,
    finalDeliveryMs: evidence.runCompletions?.at(-1)?.atMs ?? null,
    userPromptNormalized: transcript.firstUserText.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<PORT>').replace(/端口 \d+/g, '端口 <PORT>'),
    elapsedMs: evidence.elapsedMs,
    firstTurnElapsedMs: evidence.runCompletions?.[0]?.atMs ?? evidence.elapsedMs,
    runCompletions: evidence.runCompletions ?? [],
    shellUsage: {
      bgStartCount: transcript.bgStartCount,
      shellListCount: transcript.shellListCount,
      shellOutputCount: transcript.shellOutputCount,
      shellStopCount: transcript.shellStopCount,
    },
    toolCheck: cfg.mode === 'offline' ? {
      toolCount: firstToolNames.length,
      hasShellTools: ['shell_list', 'shell_output', 'shell_stop'].every((n) => firstToolNames.includes(n)),
      hasAnyShellTool: firstToolNames.some((n) => n.startsWith('shell_')),
      hasRunInBg: firstHasRunInBg,
      userPromptNormalized: firstUserPrompt.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<PORT>').replace(/端口 \d+/g, '端口 <PORT>'),
    } : undefined,
    billingEvents: evidence.billingEvents,
    assistantMeta: transcript.assistantMeta,
    checks,
    missingReasons: evidence.missingReasons,
    finalTextPreview: evidence.finalText.slice(0, 240),
  }
  writeFileSync(join(art, 'result.json'), JSON.stringify(row, null, 2))
  console.log('TRIAL_RESULT=' + JSON.stringify(row))
} finally {
  try {
    await fetch(`http://127.0.0.1:${obsPort}/__stop`, {
      method: 'POST',
      headers: { 'x-obs-secret': obsSecret, Connection: 'close' },
      signal: AbortSignal.timeout(1000),
    })
  } catch {}
  obsProc.kill('SIGTERM')
  await mock?.close()
}
