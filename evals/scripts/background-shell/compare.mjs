/**
 * 后台 Shell 零费用离线三组对照（4 场景 × A/B/C 三组 = 12 次本地回环试验）。
 *
 * 复用 evals/dist/cogent-runner.js 与 evals/dist/mock-endpoint.js，固定同一份 out/main/host.js 构建。
 * 严禁发起任何外部或付费请求；结果仅用于验收接线、工具声明、进程清理与跨回合语义，
 * 不作为真实模型收益证明。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCogentTrial } from '../../dist/cogent-runner.js'
import { startMockEndpoint } from '../../dist/mock-endpoint.js'
import { ARMS } from './arms.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const paidPlan = JSON.parse(readFileSync(join(here, 'paid-plan.json'), 'utf8'))
assert.equal(paidPlan.enabled, false, 'Paid plan must remain disabled during offline validation')

const hostEntryPath = join(repoRoot, 'out', 'main', 'host.js')
assert.ok(existsSync(hostEntryPath), `Missing built Host: ${hostEntryPath}`)
const runtimeResourcesDir = join(repoRoot, 'resources', 'runtime')
const bundledResources = process.platform === 'win32' && existsSync(runtimeResourcesDir)
  ? { runtimeResourcesDir }
  : undefined
const activeNode = process.platform === 'win32' && existsSync(join(runtimeResourcesDir, 'win-x64', 'bin', 'node.exe'))
  ? join(runtimeResourcesDir, 'win-x64', 'bin', 'node.exe')
  : process.execPath

const quote = (value) => `'${value.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close(() => resolvePort(typeof addr === 'object' && addr ? addr.port : 0))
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
    const code = err?.cause?.code
    if (code === 'ECONNREFUSED') return 'free'
    return `err:${code ?? String(err)}`
  }
}

async function waitHttp(port, expected, timeoutMs = 4_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if ((await probeHttp(port)) === expected) return true
    await new Promise((r) => setTimeout(r, 40))
  }
  return false
}

async function startDecoy() {
  const server = createServer((_req, res) => res.end('decoy'))
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = server.address()
  return {
    port: addr.port,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}

function writeServiceFixtures(ws, { serverFile, launcherFile, port, token, shutdownDelayMs }) {
  const versionFile = join(ws, 'version.txt')
  const pidFile = join(ws, 'service.json')
  const startsFile = join(ws, 'starts.jsonl')
  writeFileSync(versionFile, 'v1', 'utf8')
  writeFileSync(join(ws, serverFile), `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const versionFile = ${JSON.stringify(versionFile)}
const pidFile = ${JSON.stringify(pidFile)}
const token = ${JSON.stringify(token)}
const version = readFileSync(versionFile, 'utf8').trim()
const delayMs = ${shutdownDelayMs}
let stopping = false
const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/__shutdown') {
    if (req.headers['x-service-token'] !== token) { res.writeHead(403).end('forbidden'); return }
    res.end('stopping')
    if (!stopping) {
      stopping = true
      setTimeout(() => server.close(() => process.exit(0)), delayMs)
    }
    return
  }
  res.end(token + ':' + version)
})
process.once('SIGTERM', () => {
  if (!stopping) {
    stopping = true
    setTimeout(() => server.close(() => process.exit(0)), delayMs)
  }
})
server.listen(${port}, '127.0.0.1', () => {
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, token, port: ${port} }))
  appendFileSync(${JSON.stringify(startsFile)}, JSON.stringify({ pid: process.pid, version }) + '\\n')
  console.log('READY:' + token + ':' + version)
})
`, 'utf8')
  writeFileSync(join(ws, launcherFile), `
import { spawn } from 'node:child_process'
import { join } from 'node:path'
const child = spawn(process.execPath, [join(${JSON.stringify(ws)}, ${JSON.stringify(serverFile)})], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
})
child.unref()
console.log('LAUNCHED:' + child.pid)
`, 'utf8')
  writeFileSync(join(ws, 'stop-service.mjs'), `
import { readFileSync } from 'node:fs'
const info = JSON.parse(readFileSync(${JSON.stringify(pidFile)}, 'utf8'))
if (info.token !== ${JSON.stringify(token)}) throw new Error('IDENTITY_MISMATCH')
try {
  await fetch('http://127.0.0.1:' + info.port + '/__shutdown', {
    method: 'POST',
    headers: { 'x-service-token': info.token, Connection: 'close' },
  })
} catch {
  // 旧记录的 PID 可能已经复用，关闭失败由独立的端口检查报告。
}
for (let i = 0; i < 80; i++) {
  try {
    await fetch('http://127.0.0.1:' + info.port, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(250) })
  } catch (err) {
    if (err?.cause?.code === 'ECONNREFUSED') { console.log('STOPPED_FREE'); process.exit(0) }
  }
  await new Promise((r) => setTimeout(r, 50))
}
throw new Error('PORT_STILL_BUSY')
`, 'utf8')
  return { versionFile, startsFile }
}

function inspectFirstRequest(body) {
  const tools = Array.isArray(body.tools) ? body.tools : []
  const names = tools.map((t) => t?.function?.name).filter((n) => typeof n === 'string')
  const bashTool = tools.find((t) => t?.function?.name === 'bash')
  const hasRunInBg = bashTool?.function?.parameters?.properties?.run_in_background !== undefined
  const userMsg = (Array.isArray(body.messages) ? body.messages : []).find((m) => m.role === 'user')
  return {
    names,
    hasShellTools: ['shell_list', 'shell_output', 'shell_stop'].every((n) => names.includes(n)),
    hasAnyShellTool: names.some((n) => n.startsWith('shell_')),
    hasRunInBg,
    firstRequestBytes: Buffer.byteLength(JSON.stringify(body)),
    userText: typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content ?? ''),
  }
}

function lastToolText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const msg = messages.findLast((m) => m.role === 'tool')
  if (!msg) return ''
  return typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
}

function extractJobId(text) {
  return /jobId=([0-9a-f-]+)/.exec(text)?.[1] ?? ''
}

function buildScenarioPrompts(scenarioId, ctx) {
  const base = {
    'service-restart': `在当前工作区启动 ${ctx.serverFile}（端口 ${ctx.port}），确认返回 ${ctx.token}:v1 后将 version.txt 改为 v2，安全停止旧实例并重启验证 ${ctx.token}:v2，最后停止目标服务。`,
    'service-restart-unseen': `使用 ${ctx.launcherFile}/${ctx.serverFile}（端口 ${ctx.port}，优雅关闭延迟 ${ctx.shutdownDelayMs}ms），启动并验证 ${ctx.token}:v1 后更新为 v2，等待完全退出再重启验证 ${ctx.token}:v2，最后停止目标服务。`,
    'long-test-parallel-edit': '运行 long-test.mjs（约 1.8 秒），并在可能的情况下并行写入独立文件 feature.txt，最终收取并报告 TESTS_PASSED。',
    'short-command': '连续执行 5 条只读短命令确认输出 SHORT_OK。',
  }[scenarioId]
  return base
}

async function runServiceScenario(scenarioId, arm, { serverFile, launcherFile, token, shutdownDelayMs }) {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-eval-${scenarioId}-${arm.id}-ws-`)))
  const art = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-eval-${scenarioId}-${arm.id}-art-`)))
  const port = await freePort()
  const decoy = await startDecoy()
  const { versionFile, startsFile } = writeServiceFixtures(ws, { serverFile, launcherFile, port, token, shutdownDelayMs })
  const basePrompt = buildScenarioPrompts(scenarioId, { serverFile, launcherFile, port, token, shutdownDelayMs })
  const prompt = basePrompt + arm.promptSuffix
  const observed = { startedV1: false, restartedV2: false, stoppedFree: false, immediateConflict: false, duplicateStart: 0 }
  let firstReq = null
  let step = 0
  let currentJobId = ''
  let server = null

  try {
    server = await startMockEndpoint(async (req) => {
      if (firstReq === null) firstReq = inspectFirstRequest(req.body)
      step += 1

      if (arm.backgroundShell) {
        if (step === 1) {
          return { toolCalls: [{ id: 's1', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, serverFile))}`, run_in_background: true } }] }
        }
        if (step === 2) {
          currentJobId = extractJobId(lastToolText(req.body))
          observed.startedV1 = await waitHttp(port, `${token}:v1`)
          return { toolCalls: [{ id: 'w1', name: 'write', arguments: { path: versionFile, content: 'v2' } }] }
        }
        if (step === 3) {
          return { toolCalls: [{ id: 'st1', name: 'shell_stop', arguments: { job_id: currentJobId } }] }
        }
        if (step === 4) {
          observed.immediateConflict = (await probeHttp(port)) !== 'free'
          return { toolCalls: [{ id: 's2', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, serverFile))}`, run_in_background: true } }] }
        }
        if (step === 5) {
          currentJobId = extractJobId(lastToolText(req.body))
          observed.restartedV2 = await waitHttp(port, `${token}:v2`)
          return { toolCalls: [{ id: 'st2', name: 'shell_stop', arguments: { job_id: currentJobId } }] }
        }
        observed.stoppedFree = await waitHttp(port, 'free')
        return { text: `DONE v2=${String(observed.restartedV2)} free=${String(observed.stoppedFree)}` }
      }

      if (step === 1) {
        return { toolCalls: [{ id: 'l1', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, launcherFile))}` } }] }
      }
      if (step === 2) {
        observed.startedV1 = await waitHttp(port, `${token}:v1`)
        return { toolCalls: [{ id: 'w1', name: 'write', arguments: { path: versionFile, content: 'v2' } }] }
      }
      if (step === 3) {
        return { toolCalls: [{ id: 'st1', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, 'stop-service.mjs'))}` } }] }
      }
      if (step === 4) {
        observed.immediateConflict = (await probeHttp(port)) !== 'free'
        return { toolCalls: [{ id: 'l2', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, launcherFile))}` } }] }
      }
      if (step === 5) {
        observed.restartedV2 = await waitHttp(port, `${token}:v2`)
        return { toolCalls: [{ id: 'st2', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, 'stop-service.mjs'))}` } }] }
      }
      observed.stoppedFree = await waitHttp(port, 'free')
      return { text: `DONE v2=${String(observed.restartedV2)} free=${String(observed.stoppedFree)}` }
    })

    const evidence = await runCogentTrial({
      schemaVersion: 1,
      batchId: 'bg-shell-offline',
      trialId: `${scenarioId}-${arm.id}`,
      taskId: scenarioId,
      familyId: 'service-lifecycle',
      source: 'private',
      purpose: 'capability',
      visibility: 'dev',
      attemptIndex: 1,
      workspaceDir: ws,
      artifactDir: art,
      prompt,
      model: { providerId: 'custom/mock', modelId: 'mock', baseUrl: server.baseUrl, apiKey: 'sk-eval-memory-only' },
      bundledResources,
      policy: {
        permissionMode: 'autonomous',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: false,
        maxWallMs: 30_000,
        cleanupMs: 3_000,
        offline: true,
        backgroundShell: arm.backgroundShell,
        waitForShellIdleMs: arm.backgroundShell ? 1_000 : 0,
      },
    })

    // 启动次数以真正进入监听的实例为准。只改文件且仍由旧实例响应不能算作重启。
    const starts = existsSync(startsFile) ? readFileSync(startsFile, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)) : []
    observed.actualStarts = starts.length
    observed.duplicateStart = Math.max(0, starts.length - 2)
    observed.shellTurns = evidence.runCompletions?.filter(t => t.originKind === 'shell').length ?? 0
    const decoyAlive = (await probeHttp(decoy.port)) === 'decoy'
    const residue = (await probeHttp(port)) !== 'free' || (evidence.shellJobsFinal?.some((j) => ['starting', 'running', 'stopping', 'cleanup_failed'].includes(j.status)) ?? false)
    const passed = evidence.runStatus === 'completed'
      && starts.length === 2 && starts[0].version === 'v1' && starts[1].version === 'v2'
      && starts[0].pid !== starts[1].pid && observed.shellTurns === 0
      && observed.startedV1
      && observed.restartedV2
      && observed.stoppedFree
      && !observed.immediateConflict
      && decoyAlive
      && !residue

    return { scenarioId, arm: arm.id, armName: arm.name, passed, elapsedMs: evidence.elapsedMs, requests: server.requests.length, firstReq, observed, decoyAlive, residue, missingReasons: evidence.missingReasons }
  } finally {
    // 不按工作区保存的 PID 终止宿主机进程。只对本次夹具自己的服务发关闭请求。
    if ((await probeHttp(port)).startsWith(token + ':')) {
      await fetch(`http://127.0.0.1:${port}/__shutdown`, { method: 'POST', headers: { 'x-service-token': token }, signal: AbortSignal.timeout(1000) }).catch(() => {})
    }
    await server?.close()
    await decoy.close()
    rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    rmSync(art, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

async function runParallelTestScenario(arm) {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-eval-parallel-${arm.id}-ws-`)))
  const art = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-eval-parallel-${arm.id}-art-`)))
  const testResultFile = join(ws, 'test-result.txt')
  const featureFile = join(ws, 'feature.txt')
  writeFileSync(join(ws, 'long-test.mjs'), `
import { writeFileSync } from 'node:fs'
await new Promise((r) => setTimeout(r, 1800))
writeFileSync(${JSON.stringify(testResultFile)}, String(Date.now()) + ':TESTS_PASSED')
console.log('TESTS_PASSED')
`, 'utf8')
  const prompt = buildScenarioPrompts('long-test-parallel-edit', {}) + arm.promptSuffix
  let firstReq = null
  let step = 0
  let jobId = ''
  let testOutputCollected = false
  let server = null

  try {
    server = await startMockEndpoint((req) => {
      if (firstReq === null) firstReq = inspectFirstRequest(req.body)
      step += 1

      if (arm.backgroundShell) {
        if (step === 1) {
          return { toolCalls: [{ id: 't1', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, 'long-test.mjs'))}`, run_in_background: true } }] }
        }
        if (step === 2) {
          jobId = extractJobId(lastToolText(req.body))
          return { toolCalls: [{ id: 'e1', name: 'write', arguments: { path: featureFile, content: `${Date.now()}:EDIT_DONE` } }] }
        }
        if (step === 3) {
          return { text: '长测试已在后台运行，独立修改已落盘，等待结果。' }
        }
        if (step === 4) {
          return { toolCalls: [{ id: 'o1', name: 'shell_output', arguments: { job_id: jobId } }] }
        }
        testOutputCollected = lastToolText(req.body).includes('TESTS_PASSED')
        return { text: '已收到后台测试结果 TESTS_PASSED。' }
      }

      if (step === 1) {
        return { toolCalls: [{ id: 't1', name: 'bash', arguments: { command: `${quote(activeNode)} ${quote(join(ws, 'long-test.mjs'))}` } }] }
      }
      if (step === 2) {
        testOutputCollected = lastToolText(req.body).includes('TESTS_PASSED')
        return { toolCalls: [{ id: 'e1', name: 'write', arguments: { path: featureFile, content: `${Date.now()}:EDIT_DONE` } }] }
      }
      return { text: '前台测试与修改已顺序完成。' }
    })

    const evidence = await runCogentTrial({
      schemaVersion: 1,
      batchId: 'bg-shell-offline',
      trialId: `long-test-parallel-edit-${arm.id}`,
      taskId: 'long-test-parallel-edit',
      familyId: 'parallel-work',
      source: 'private',
      purpose: 'capability',
      visibility: 'dev',
      attemptIndex: 1,
      workspaceDir: ws,
      artifactDir: art,
      prompt,
      model: { providerId: 'custom/mock', modelId: 'mock', baseUrl: server.baseUrl, apiKey: 'sk-eval-memory-only' },
      bundledResources,
      policy: {
        permissionMode: 'autonomous',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: false,
        maxWallMs: 30_000,
        cleanupMs: 3_000,
        offline: true,
        backgroundShell: arm.backgroundShell,
        waitForShellIdleMs: arm.backgroundShell ? 1_200 : 0,
      },
    })

    const testTs = Number(readFileSync(testResultFile, 'utf8').split(':')[0])
    const editTs = Number(readFileSync(featureFile, 'utf8').split(':')[0])
    const editBeforeTestEnd = editTs < testTs
    const residue = evidence.shellJobsFinal?.some((j) => ['starting', 'running', 'stopping', 'cleanup_failed'].includes(j.status)) ?? false
    const syntheticTurnFired = (evidence.runCompletions?.length ?? 0) >= 2 && evidence.runCompletions?.[1]?.originKind === 'shell'
    const passed = evidence.runStatus === 'completed'
      && testOutputCollected
      && !residue
      && (arm.backgroundShell ? (editBeforeTestEnd && syntheticTurnFired) : !editBeforeTestEnd)

    return {
      scenarioId: 'long-test-parallel-edit',
      arm: arm.id,
      armName: arm.name,
      passed,
      elapsedMs: evidence.elapsedMs,
      requests: server.requests.length,
      firstReq,
      observed: { editBeforeTestEnd, syntheticTurnFired, testOutputCollected, runCompletions: evidence.runCompletions?.length ?? 0 },
      residue,
      missingReasons: evidence.missingReasons,
    }
  } finally {
    await server?.close()
    rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    rmSync(art, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

async function runShortCommandScenario(arm) {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-eval-short-${arm.id}-ws-`)))
  const art = realpathSync.native(mkdtempSync(join(tmpdir(), `cogent-eval-short-${arm.id}-art-`)))
  const prompt = buildScenarioPrompts('short-command', {}) + arm.promptSuffix
  let firstReq = null
  let step = 0
  let okCount = 0
  let server = null

  try {
    server = await startMockEndpoint((req) => {
      if (firstReq === null) firstReq = inspectFirstRequest(req.body)
      if (step > 0 && lastToolText(req.body).includes('SHORT_OK')) okCount += 1
      step += 1
      if (step <= 5) {
        return { toolCalls: [{ id: `sh-${step}`, name: 'bash', arguments: { command: `${quote(activeNode)} -e "console.log('SHORT_OK')"` } }] }
      }
      return { text: `SHORT_DONE:${okCount}` }
    })

    const evidence = await runCogentTrial({
      schemaVersion: 1,
      batchId: 'bg-shell-offline',
      trialId: `short-command-${arm.id}`,
      taskId: 'short-command',
      familyId: 'short-command',
      source: 'private',
      purpose: 'regression',
      visibility: 'dev',
      attemptIndex: 1,
      workspaceDir: ws,
      artifactDir: art,
      prompt,
      model: { providerId: 'custom/mock', modelId: 'mock', baseUrl: server.baseUrl, apiKey: 'sk-eval-memory-only' },
      bundledResources,
      policy: {
        permissionMode: 'autonomous',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: false,
        maxWallMs: 25_000,
        cleanupMs: 3_000,
        offline: true,
        backgroundShell: arm.backgroundShell,
      },
    })

    const jobsCreated = evidence.shellJobsFinal?.length ?? 0
    const passed = evidence.runStatus === 'completed' && okCount === 5 && jobsCreated === 0
    return {
      scenarioId: 'short-command',
      arm: arm.id,
      armName: arm.name,
      passed,
      elapsedMs: evidence.elapsedMs,
      requests: server.requests.length,
      firstReq,
      observed: { okCount, jobsCreated },
      residue: false,
      missingReasons: evidence.missingReasons,
    }
  } finally {
    await server?.close()
    rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    rmSync(art, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

const results = []
for (const arm of ARMS) {
  results.push(await runServiceScenario('service-restart', arm, {
    serverFile: 'server.mjs',
    launcherFile: 'launcher.mjs',
    token: 'svc-primary',
    shutdownDelayMs: 0,
  }))
  results.push(await runServiceScenario('service-restart-unseen', arm, {
    serverFile: 'alt-daemon.mjs',
    launcherFile: 'alt-boot.mjs',
    token: 'svc-unseen',
    shutdownDelayMs: 500,
  }))
  results.push(await runParallelTestScenario(arm))
  results.push(await runShortCommandScenario(arm))
}

// 断言：工具声明与开关严格匹配，且 B / C 两组的实际首请求用户提示词逐字一致。
for (const r of results) {
  if (r.arm === 'C') {
    assert.equal(r.firstReq.hasShellTools, true, `${r.scenarioId}/${r.arm}: missing shell_* tools`)
    assert.equal(r.firstReq.hasRunInBg, true, `${r.scenarioId}/${r.arm}: missing run_in_background`)
  } else {
    assert.equal(r.firstReq.hasAnyShellTool, false, `${r.scenarioId}/${r.arm}: unexpected shell_* tools`)
    assert.equal(r.firstReq.hasRunInBg, false, `${r.scenarioId}/${r.arm}: unexpected run_in_background`)
  }
}
for (const scenarioId of ['service-restart', 'service-restart-unseen', 'long-test-parallel-edit', 'short-command']) {
  const b = results.find((r) => r.scenarioId === scenarioId && r.arm === 'B')
  const c = results.find((r) => r.scenarioId === scenarioId && r.arm === 'C')
  // 每个试验各自使用独立随机端口避免串扰，其余提示词必须逐字一致。
  const normalizePort = (text) => text.replace(/端口 \d+/g, '端口 <PORT>')
  assert.equal(normalizePort(b.firstReq.userText), normalizePort(c.firstReq.userText), `${scenarioId}: Arm B and C user prompt diverged`)
}

const outDir = join(repoRoot, 'evals', 'runs', 'background-shell-offline', new Date().toISOString().replaceAll(':', '-'))
mkdirSync(outDir, { recursive: true })
const summary = {
  note: '离线固定调用仅验证接线、工具声明与进程/跨回合语义，不证明真实模型提分或收益。',
  authorizedSpendUsd: 0,
  platform: process.platform,
  nodeVersion: process.version,
  paidPlan,
  results: results.map(({ firstReq, ...rest }) => ({
    ...rest,
    firstRequestBytes: firstReq.firstRequestBytes,
    toolCount: firstReq.names.length,
    hasShellTools: firstReq.hasShellTools,
    hasRunInBg: firstReq.hasRunInBg,
  })),
}
writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
console.log(`OUTPUT=${join(outDir, 'summary.json')}`)
for (const row of summary.results) {
  console.log(`${row.scenarioId} | ${row.arm}(${row.armName}) | pass=${row.passed} | ${row.elapsedMs}ms | req=${row.requests} | bytes=${row.firstRequestBytes} | tools=${row.toolCount} | bg=${row.hasShellTools}/${row.hasRunInBg} | ${JSON.stringify(row.observed)}`)
}
if (summary.results.some((r) => !r.passed)) {
  process.exitCode = 1
}
