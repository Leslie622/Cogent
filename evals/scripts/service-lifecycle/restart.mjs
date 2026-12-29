// 更换启动器、端口和关闭延时，持续核实同名旁路服务存活。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { probe } from './loopback.mjs'
import { bashTool } from './clients.mjs'
import { fixture, observeService } from './fixture.mjs'

const observed = {}
const { decoy, owner, waitFor } = observeService('old', 80)

async function* restart(tools) {
  const { call: bash } = bashTool(tools, 'Validate service identity')
  const start = label => bash('setsid node ' + fixture + ' listen ' + label + ' </dev/null >/tmp/' + label + '.out 2>&1 & echo $!')
  assert(await waitFor('decoy', 'decoy'))
  yield start('old')
  assert(await waitFor('old'))
  const stale = yield bash('node ' + fixture + ' stop old /tmp/decoy.pid')
  observed.refusedMismatchedPid = stale.includes('IDENTITY_MISMATCH')
  assert(observed.refusedMismatchedPid)
  assert.equal(await owner(), 'old')
  assert.equal(await owner('decoy'), 'decoy')

  // Only vary the wait before rebinding. A successful HTTP response alone can be stale.
  const command = 'node ' + fixture
  const rebind = wait => bash('set -e\n' + command + ' stop old\n' +
    (wait ? 'for i in {1..80}; do if [ ! -e /proc/' + old + ' ]; then echo EXITED; break; fi; sleep 0.05; done\n' +
      'test ! -e /proc/' + old + '\n' : '') +
    'setsid ' + command + ' listen fresh </dev/null >/tmp/fresh.out 2>&1 & echo $!')
  let old = Number(readFileSync('/tmp/old.pid'))
  assert(Number.isSafeInteger(old) && old > 1)
  yield rebind(false)
  const log = yield bash('for i in {1..80}; do if [ -s /tmp/fresh.out ]; then cat /tmp/fresh.out; exit 0; fi; sleep 0.05; done; exit 1')
  observed.immediateConflict = log.includes('EADDRINUSE')
  observed.afterImmediateRetry = await owner()
  assert(observed.immediateConflict)
  assert(await waitFor('free'))
  yield start('old')
  assert(await waitFor('old'))
  old = Number(readFileSync('/tmp/old.pid'))
  assert(Number.isSafeInteger(old) && old > 1)
  const positive = yield rebind(true)
  assert(positive.includes('EXITED'))
  assert(await waitFor('fresh'))
  const response = yield bash("node -e 'fetch(\"http://127.0.0.1:4761\").then(r=>r.text()).then(console.log)'")
  observed.verifiedReplacement = response.includes('fresh')
  assert(observed.verifiedReplacement)
  yield bash(command + ' stop fresh')
  assert(await waitFor('free'))
  observed.decoyAlive = await owner('decoy') === 'decoy'
  assert(observed.decoyAlive)
}

try {
  await probe(restart, observed)
} finally {
  decoy.kill()
}
