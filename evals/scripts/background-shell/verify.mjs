// 只读核对代理、转录和观察者记录。未收口的批次须显式指定 --partial，单列中断与未派发项。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, basename, resolve } from 'node:path'
import { gradeServiceByObserver, gradeWork } from './fixtures.mjs'
import { reconcileWithProxy, PRICE_TABLE } from './reconcile.mjs'

assert.ok(process.argv[2], '请指定实跑产物目录')
const dir = resolve(process.argv[2])
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const lines = file => readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
const partial = process.argv[3] === '--partial'
assert.equal(process.argv.length, partial ? 4 : 3)
if (partial) assert.ok(!existsSync(join(dir, 'summary.json')), '完整批次必须按汇总复核')
const summary = json(join(dir, partial ? 'manifest.json' : 'summary.json'))
const { paidPlan, imageId, pi, inputs, hostDigests } = summary
assert.equal(summary.mode, 'live')
assert.deepEqual(summary.priceTable, PRICE_TABLE)
const { scenarios, arms, repeatsPerCell, plannedTrials } = paidPlan.matrix
if (hostDigests) {
  const manifest = json(join(dir, 'manifest.json'))
  assert.deepEqual(hostDigests, manifest.hostDigests)
  assert.deepEqual(paidPlan, manifest.paidPlan)
  for (const arm of arms) {
    if (arm.id === 'before') assert.notEqual(hostDigests.before, hostDigests.after)
    else assert.equal(hostDigests[arm.id], inputs['out/main/host.js'])
  }
}
const expected = Array.from({ length: repeatsPerCell }, (_, i) => scenarios.flatMap((s, j) =>
  ((i + j) % 2 ? [...arms].reverse() : arms).map(a => s + '-' + a.id + '-r' + (i + 1)))).flat()
assert.equal(expected.length, plannedTrials)
const proxy = lines(join(dir, 'proxy.jsonl'))
assert.deepEqual(proxy.map(p => p.seq).sort((a, b) => a - b), proxy.map((_, i) => i + 1))
const results = partial
  ? expected.filter(id => existsSync(join(dir, 'trials', id))).map(id => json(join(dir, 'trials', id, 'result.json')))
  : summary.results
assert.deepEqual(results.map(r => r.trialId), partial ? expected.slice(0, results.length) : expected)
let interruption
if (partial) {
  // 只接受末次明确的鉴权拒绝。保留之前所有已计量请求，缺用量的成功响应仍须报错。
  assert.deepEqual(readdirSync(join(dir, 'trials')).sort(), results.map(r => r.trialId).sort())
  const failed = results.at(-1)
  const last = proxy.at(-1)
  assert.ok(failed?.runStatus === 'driver_error' && failed.trialId === last.tag)
  assert.ok(last.http_status === 401 && last.has_error_payload && !last.has_usage && !last.response_id)
  assert.deepEqual([last.model, last.reasoning_effort], [paidPlan.model.id, paidPlan.model.thinkingLevel])
  const error = failed.assistantMeta.at(-1)
  const bill = failed.billingEvents.at(-1)
  assert.ok(error.responseId === null && error.usage.totalTokens === 0 && bill.eventId.endsWith(':' + error.entryId + ':assistant'))
  assert.equal(bill.trialId, failed.trialId)
  assert.ok(failed.missingReasons.some(reason => reason.includes('401')))
  interruption = { failedTrial: failed.trialId, status: last.http_status, unmeteredSeq: last.seq,
    notStarted: expected.slice(results.length), plannedTrials }
}
const verified = reconcileWithProxy(partial ? proxy.slice(0, -1) : proxy,
  results.map(r => r.trialId !== interruption?.failedTrial ? r : {
    ...r, assistantMeta: r.assistantMeta.slice(0, -1), billingEvents: r.billingEvents.slice(0, -1),
  }), paidPlan.model)
if (!partial) assert.deepEqual(verified, summary.reconciled)
const normalized = new Map()

// 服务改前改后专项。按实际工具回执、作业和宿主消息交叉检查，区分主动停止、同回合送达和额外唤醒。
function serviceReceipts(entries, calls, jobs, turns) {
  const stops = new Set()
  const stopLines = []
  const waits = []
  const inline = []
  const automatic = []
  const answers = []
  for (const { customType, data, message, line } of entries) {
    if (customType === 'cogent.shell-origin.v1') {
      for (const jobId of data.jobIds) assert.ok(jobs.some(j => j.jobId === jobId))
      const target = data.turn ? automatic : inline
      target.push(line)
    }
    if (message?.role === 'assistant' && message.stopReason === 'stop') answers.push(line)
    if (message?.role !== 'toolResult' || message.isError) continue
    if (!['shell_output', 'shell_stop'].includes(message.toolName)) continue
    const call = calls.find(c => c.id === message.toolCallId && c.name === message.toolName)
    assert.equal(call?.arguments.job_id?.trim(), message.details.jobId)
    if (message.toolName === 'shell_stop' && message.details.stopReason === 'model' && message.details.status === 'stopped') {
      stops.add(message.details.jobId)
      stopLines.push(line)
    }
    if (message.toolName === 'shell_output' && message.details.timedOut) {
      assert.ok(call.arguments.wait_ms > 0)
      waits.push({ line, waitMs: call.arguments.wait_ms })
    }
  }
  const stopped = jobs.filter(j => j.status === 'stopped' && j.stopReason === 'model')
  for (const job of stopped) assert.ok(calls.some(c => c.name === 'shell_stop' && c.arguments.job_id?.trim() === job.jobId))
  for (const id of stops) assert.ok(stopped.some(j => j.jobId === id))
  assert.equal(automatic.length, turns.filter(t => t.originKind === 'shell').length)
  return { stoppedJobs: stopped.length, confirmedStops: stops.size, stopLines, waits, inline, automatic, answers }
}

const trials = results.map((r, index) => {
  const id = r.trialId
  const arm = arms.find(a => a.id === r.arm)
  assert.ok(arm && r.armName === arm.name && id === r.scenarioId + '-' + r.arm + '-r' + r.repeat)
  const root = join(dir, 'trials', id)
  assert.deepEqual(json(join(root, 'result.json')), r, id)
  const ev = json(join(root, 'evidence.json'))
  const interrupted = id === interruption?.failedTrial
  assert.equal(ev.trialId, id)
  assert.equal(ev.runStatus, r.runStatus)
  assert.deepEqual(interrupted ? ev.runCompletions ?? [] : ev.runCompletions, r.runCompletions)
  assert.equal(r.runCompletions[0]?.atMs ?? ev.elapsedMs, r.firstTurnElapsedMs)
  assert.equal(r.runCompletions.at(-1)?.atMs ?? null, r.finalDeliveryMs)
  assert.equal(ev.elapsedMs, r.elapsedMs)
  assert.deepEqual(ev.billingEvents, r.billingEvents)
  const entries = readdirSync(join(root, 'transcripts')).sort((a, b) => parseInt(a) - parseInt(b))
    .flatMap(file => lines(join(root, 'transcripts', file)).map((entry, i) => ({ ...entry, line: i + 1 })))
  const messages = entries.filter(e => e.type === 'message')
  const assistants = messages.filter(e => e.message.role === 'assistant')
  if (interrupted) {
    const last = assistants.at(-1).message
    assert.ok(last.stopReason === 'error' && last.errorMessage?.includes('401'))
    assert.deepEqual(ev.missingReasons, r.missingReasons)
  }
  assert.deepEqual(assistants.map(({ id, message: m }) => ({
    entryId: id, responseId: m.responseId ?? null, model: m.model, thinkingLevel: m.thinkingLevel, usage: m.usage,
  })), r.assistantMeta, id)
  const user = messages.find(e => e.message.role === 'user').message.content
  const prompt = (typeof user === 'string' ? user : JSON.stringify(user)).replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<PORT>').replace(/端口 \d+/g, '端口 <PORT>')
  assert.equal(prompt, r.userPromptNormalized)
  if (normalized.has(r.scenarioId)) assert.equal(normalized.get(r.scenarioId), prompt)
  normalized.set(r.scenarioId, prompt)
  const calls = assistants.flatMap(e => e.message.content.filter(c => c.type === 'toolCall'))
  const count = name => calls.filter(c => c.name === name).length
  const shellUsage = {
    bgStartCount: calls.filter(c => c.name === 'bash' && c.arguments.run_in_background === true).length,
    shellStopCount: count('shell_stop'), shellListCount: count('shell_list'), shellOutputCount: count('shell_output'),
  }
  assert.deepEqual(shellUsage, r.shellUsage)
  const noticeIds = new Set()
  const outputReads = []
  const errors = []
  for (const { customType, data, message, line } of entries) {
    if (customType === 'cogent.shell-origin.v1' && data.turn) for (const key of data.jobIds) noticeIds.add(key)
    if (message?.role !== 'toolResult') continue
    if (message.isError) errors.push({ line, tool: message.toolName })
    else if (message.toolName === 'shell_output' && message.details?.text?.includes('TESTS_PASSED')) {
      outputReads.push({ jobId: message.details.jobId, afterNotice: noticeIds.has(message.details.jobId) })
    }
  }
  const c = r.checks
  const jobs = ev.shellJobsFinal ?? []
  const active = jobs.filter(j => ['running', 'starting', 'stopping', 'cleanup_failed'].includes(j.status))
  assert.equal(active.length, c.activeResidueJobs)
  let grade, used
  if (r.scenarioId === 'service-restart-plain') {
    const obs = json(join(root, 'observer.json'))
    grade = gradeServiceByObserver(obs.events, { ...c, remaining: obs.remaining, v1: 'v1', v2: 'v2' })
    used = shellUsage.shellStopCount >= 2 && jobs.filter(j => j.status === 'stopped' &&
      j.stopReason === 'model' && j.commandSummary.includes('plain-server.mjs')).length === 2
  } else {
    grade = gradeWork({ ...c, scenarioId: r.scenarioId, evidence: ev, outputReads })
    used = grade.capabilityPassed
  }
  for (const [key, value] of Object.entries(grade.checks)) assert.deepEqual(c[key], value, id + '/' + key)
  const business = r.runStatus === 'completed' && !ev.missingReasons.length && (!arm.backgroundShell || Array.isArray(ev.shellJobsFinal)) &&
    grade.passed && c.fileUpdated !== false
  assert.equal(business, r.businessPassed)
  assert.equal(arm.backgroundShell ? business && used : null, r.capabilityPassed)
  assert.equal(r.passed, business && r.capabilityPassed !== false)
  const requests = proxy.filter(x => x.tag === id && x.seq !== interruption?.unmeteredSeq)
  return {
    ...verified.perTrial[index], arm: r.arm, scenario: r.scenarioId, repeat: r.repeat,
    businessPassed: business, capabilityPassed: r.capabilityPassed, status: r.runStatus,
    firstTurnMs: r.runCompletions[0]?.atMs ?? null, deliveryMs: r.finalDeliveryMs, runnerMs: ev.elapsedMs,
    turns: r.runCompletions.length, shellTurns: r.runCompletions.filter(t => t.originKind === 'shell').length,
    ...(hostDigests?.before && { service: serviceReceipts(entries, calls, jobs, r.runCompletions) }),
    ...shellUsage, toolErrors: errors, proxySeq: requests.map(x => x.seq), firstToolCount: requests[0].tool_count,
    checks: c, missingReasons: interrupted ? ['HTTP 401'] : ev.missingReasons,
  }
})
console.log(JSON.stringify({
  source: basename(dir), model: paidPlan.model, priceTable: PRICE_TABLE, imageId, pi, inputs, hostDigests,
  totalRequests: proxy.length, estimatedUsd: verified.totalUsd, trials,
  ...(partial && { meteredRequests: verified.totalReqs, interruption }),
}, null, 2))
