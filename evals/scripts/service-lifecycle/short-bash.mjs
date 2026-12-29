// 同一会话连续执行只读短命令。工具调用与下一次请求按 ID 配对。
import assert from 'node:assert/strict'
import { probe } from './loopback.mjs'

const observed = { requestBytes: [] }
const command = 'start=$EPOCHREALTIME; printf "SHORT_OK\\n"; status=$?; printf "CLOCK %s %s %s\\n" "$start" "$EPOCHREALTIME" "$status"; exit "$status"'

async function* shortBash(tools) {
  const shell = tools.find(t => t.name.toLowerCase() === 'bash')
  const args = { command }
  if ('description' in shell.parameters.properties) args.description = 'Check a short command'
  for (let i = 0; i < 13; i++) {
    const result = yield { name: shell.name, args }
    assert.equal(result.match(/SHORT_OK/g)?.length, 1)
    const times = result.match(/CLOCK (\d+\.\d{6}) (\d+\.\d{6}) 0\b/)
    assert.ok(times, result)
    assert.ok(Number(times[2]) >= Number(times[1]))
    const interval = observed.intervals[i]
    assert.ok(interval.received > interval.sent)
  }
  assert.equal(observed.requestBytes.length, 14)
}

await probe(shortBash, observed, {
  timing: true,
  inspect: (_, bytes) => observed.requestBytes.push(bytes),
})
