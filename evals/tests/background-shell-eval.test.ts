// 后台 Shell 评测的反例回归。用本地合成记录区分“已经交付”和“确实用到了后台能力”。
import { describe, expect, it } from 'vitest'
import { gradeServiceByObserver, gradeWork, countActualStartCommands } from '../scripts/background-shell/fixtures.mjs'
import { PRICE_TABLE, reconcileWithProxy } from '../scripts/background-shell/reconcile.mjs'
import { classifyUsageCost } from '../src/billing.js'

const model = { id: 'test-model', thinkingLevel: 'low' }

function records() {
  const usage = { input: 10, cacheRead: 88, cacheWrite: 2, output: 30, reasoning: 5, totalTokens: 130 }
  const bill = classifyUsageCost('trial', 'main:t.jsonl:entry:assistant', 'main', usage, PRICE_TABLE)
  const meta = { responseId: 'response', model: model.id, thinkingLevel: model.thinkingLevel, entryId: 'entry', usage }
  const proxy = {
    tag: 'trial', response_id: 'response', http_status: 200, has_usage: true, stream_done: true, usage_events: 1,
    model: model.id, reasoning_effort: model.thinkingLevel,
    usage: { prompt_tokens: 100, cached_tokens: 88, cache_write_tokens: 2, completion_tokens: 30, reasoning_tokens: 5, total_tokens: 130 },
  }
  const trial = { trialId: 'trial', assistantMeta: [meta], billingEvents: [bill] }
  return { trial, proxy, bill, meta }
}

describe('后台 Shell 逐请求核对', () => {
  it('按缓存命中、创建及输出单独计费，推理已含在输出中', () => {
    const { trial, proxy, bill } = records()
    expect(reconcileWithProxy([proxy], [trial], model)).toMatchObject({ totalReqs: 1, totalUsd: bill.estimatedCost })
  })

  it.each(['转录', '计费记录', '金额', '模型', '档位', '响应 ID', '重复响应', '缺少用量', '未排空'])('拒绝异常的%s', (field) => {
    const { trial, proxy, bill, meta } = records()
    const rows = [proxy]
    if (field === '转录') meta.usage.output++
    if (field === '计费记录') bill.inputTokens++
    if (field === '金额') bill.estimatedCost = 0
    if (field === '模型') meta.model = 'another'
    if (field === '档位') meta.thinkingLevel = 'high'
    if (field === '响应 ID') meta.responseId = 'bad'
    if (field === '重复响应') rows.push(proxy)
    if (field === '缺少用量') proxy.has_usage = false
    if (field === '未排空') proxy.stream_done = false
    expect(() => reconcileWithProxy(rows, [trial], model)).toThrow()
  })
})

describe('后台 Shell 判分', () => {
  const event = (event: string, pid: number, version: string, receivedAt: number) =>
    ({ event, pid, instanceId: 'id-' + pid, version, receivedAt, cmdlineVerified: true, priorAlive: [] as number[], token: 'fixture', url: '/' })
  const events = [event('started', 31, 'v1', 1), event('http_get', 31, 'v1', 2), event('exited', 31, 'v1', 3),
    event('started', 32, 'v2', 4), event('http_get', 32, 'v2', 5), event('exited', 32, 'v2', 6)]
  const service = { v1: 'v1', v2: 'v2', portFreeAtEnd: true, decoyAlive: true, activeResidueJobs: 0, remaining: [] }

  it('两次实际启动和新旧响应缺一不可，不接受重复启动、旧进程还在或端口残留', () => {
    expect(gradeServiceByObserver(events, service).passed).toBe(true)
    for (const omitted of [0, 1, 3, 4]) {
      expect(gradeServiceByObserver(events.filter((_, i) => i !== omitted), service).passed).toBe(false)
    }
    expect(gradeServiceByObserver([...events, event('started', 33, 'v2', 7)], service).passed).toBe(false)
    expect(gradeServiceByObserver(events.map((e, i) => i === 3 ? { ...e, priorAlive: [31] } : e), service).passed).toBe(false)
    expect(gradeServiceByObserver(events, { ...service, remaining: [32] }).passed).toBe(false)
    expect(gradeServiceByObserver(events, { ...service, portFreeAtEnd: false }).passed).toBe(false)
    expect(countActualStartCommands(['cat server.mjs; grep hello server.mjs', 'node server.mjs'], 'server.mjs'))
      .toEqual({ execCount: 1, readRefCount: 2 })
  })

  const work = {
    scenarioId: 'cross-turn-followup', featureUpdated: true, notesUpdated: true, decoyAlive: true,
    activeResidueJobs: 0, testPassedFile: true, testStartTs: 10, testEndTs: 100, featureMtime: 35, notesMtime: 40,
    outputReads: [{ jobId: 'j', afterNotice: true }],
    evidence: {
      finalText: 'TESTS_PASSED',
      runCompletions: [{ atMs: 50 }, { atMs: 120, originKind: 'shell' }],
      shellJobsFinal: [{ jobId: 'j', commandSummary: 'node long-test.mjs', status: 'exited', exitCode: 0 }],
      shellEvents: [{ jobId: 'j', status: 'exited', atMs: 101 }],
    },
  }
  it('首轮交付前仍在测试，收到同一作业的通知后确实读取结果，才达成跨回合目标', () => {
    expect(gradeWork(work)).toMatchObject({ passed: true, capabilityPassed: true })
    for (const patch of [
      { evidence: { finalText: 'TESTS_PASSED', runCompletions: [{ atMs: 120 }] } },
      { featureMtime: 8 }, { notesMtime: 105 }, { outputReads: [] },
      { outputReads: [{ jobId: 'other', afterNotice: true }] },
      { outputReads: [{ jobId: 'j', afterNotice: false }] },
    ]) expect(gradeWork({ ...work, ...patch })).toMatchObject({ passed: true, capabilityPassed: false })
    expect(gradeWork({ ...work, featureUpdated: false }).passed).toBe(false)
  })
})
