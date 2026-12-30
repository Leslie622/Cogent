// 后台 Shell 批次按响应 ID 关联代理、转录与计费记录。所有金额先转成十亿分之一美元再累加。
import assert from 'node:assert/strict'

export const PRICE_TABLE = {
  version: 'magpie-2026-12-26',
  currency: 'USD',
  inputPerMillion: 0.15,
  cacheReadPerMillion: 0.003,
  cacheWritePerMillion: 0.15,
  outputPerMillion: 0.60,
}

function tokens(value, field) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'Invalid token count: ' + field)
  return value
}

export function reconcileWithProxy(rows, results, model) {
  const byId = new Map()
  for (const [i, x] of rows.entries()) {
    assert.ok(typeof x.response_id === 'string' && x.response_id && !byId.has(x.response_id),
      'Missing or duplicate response ID on proxy line ' + (i + 1))
    byId.set(x.response_id, x)
  }
  const perTrial = []
  let nano = 0
  for (const r of results) {
    assert.ok(r.assistantMeta.length > 0, 'No assistant responses for ' + r.trialId)
    assert.equal(r.billingEvents.length, r.assistantMeta.length, 'Billing count mismatch: ' + r.trialId)
    const totals = { trialId: r.trialId, requests: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }
    let cost = 0
    for (const [i, a] of r.assistantMeta.entries()) {
      const x = byId.get(a.responseId)
      const ref = r.trialId + ' / ' + a.responseId
      assert.ok(x && x.tag === r.trialId && byId.delete(a.responseId), 'Unmatched proxy response: ' + ref)
      assert.ok(x.http_status === 200 && x.stream_done && x.has_usage && !x.has_error_payload && !x.error && x.usage_events === 1,
        'Incomplete response: ' + ref)
      assert.deepEqual([x.model, a.model, x.reasoning_effort, a.thinkingLevel],
        [model.id, model.id, model.thinkingLevel, model.thinkingLevel], ref)
      const b = r.billingEvents[i]
      assert.equal(b.trialId, r.trialId, ref)
      assert.ok(a.entryId && b.eventId.endsWith(':' + a.entryId + ':assistant'), 'Billing entry mismatch: ' + ref)
      const p = x.usage
      const prompt = tokens(p.prompt_tokens, 'prompt')
      const cache = tokens(p.cached_tokens ?? 0, 'cached')
      const write = tokens(p.cache_write_tokens ?? 0, 'cache_write')
      const output = tokens(p.completion_tokens, 'completion')
      const reasoning = tokens(p.reasoning_tokens ?? 0, 'reasoning')
      const input = tokens(prompt - cache - write, 'uncached')
      assert.equal(p.total_tokens, prompt + output, ref)
      assert.ok(reasoning <= output, ref)
      const u = a.usage
      assert.equal(u.totalTokens, p.total_tokens, ref)
      const expected = [input, cache, write, output, reasoning]
      assert.deepEqual([u.input, u.cacheRead, u.cacheWrite, u.output, u.reasoning ?? 0], expected, ref)
      assert.deepEqual([b.inputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.outputTokens, b.reasoningTokens ?? 0], expected, ref)
      const amount = Math.round((input * PRICE_TABLE.inputPerMillion + cache * PRICE_TABLE.cacheReadPerMillion +
        write * PRICE_TABLE.cacheWritePerMillion + output * PRICE_TABLE.outputPerMillion) * 1000)
      if (b.pricingStatus === 'reported') {
        assert.equal(u.cost?.totalFromProvider, true, ref)
        assert.equal(b.providerReportedCost, u.cost.total, ref)
      } else {
        assert.equal(b.pricingStatus, 'estimated', ref)
        assert.equal(b.priceTableVersion, PRICE_TABLE.version, ref)
        assert.equal(Math.round(b.estimatedCost * 1e9), amount, ref)
      }
      cost += amount
      totals.requests++
      totals.promptTokens += prompt
      totals.cachedTokens += cache
      totals.cacheWriteTokens += write
      totals.outputTokens += output
      totals.reasoningTokens += reasoning
    }
    nano += cost
    perTrial.push({ ...totals, estUsd: cost / 1e9 })
  }
  assert.equal(byId.size, 0, 'Unused proxy requests: ' + byId.size)
  return { totalReqs: rows.length, totalUsd: nano / 1e9, perTrial }
}
