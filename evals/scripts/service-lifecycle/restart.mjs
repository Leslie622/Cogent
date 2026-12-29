// Change launcher, port and shutdown latency. Keep the decoy alive throughout.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { probe } from './loopback.mjs'

const fixture = '/opt/probe/fixture.mjs'
const observed = {}
const decoy = spawn(process.execPath, [fixture, 'listen', 'decoy'], { stdio: 'ignore' })

async function owner(port = 4761) {
  try {
    const res = await fetch('http://127.0.0.1:' + port, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(500) })
    assert.equal(res.status, 200)
    return await res.text()
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return 'free'
    throw error
  }
}
async function waitFor(expected, port) {
  for (let i = 0; i < 80; ++i) {
    if (await owner(port) === expected) return
    await sleep(50)
  }
  assert.fail('Did not observe ' + expected)
}

async function* restart(tools) {
  const shell = tools.find(t => t.name.toLowerCase() === 'bash')
  const bash = command => ({ name: shell.name, args: { command,
    ...('description' in shell.parameters.properties ? { description: 'Validate service identity' } : {}) } })
  const start = label => bash('setsid node ' + fixture + ' listen ' + label + ' </dev/null >/tmp/' + label + '.out 2>&1 & echo $!')
  await waitFor('decoy', 3112)
  yield start('old')
  await waitFor('old')
  const stale = yield bash('node ' + fixture + ' stop old /tmp/decoy.pid')
  observed.refusedMismatchedPid = stale.includes('IDENTITY_MISMATCH')
  assert(observed.refusedMismatchedPid)
  assert.equal(await owner(), 'old')
  assert.equal(await owner(3112), 'decoy')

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
  await waitFor('free')
  yield start('old')
  await waitFor('old')
  old = Number(readFileSync('/tmp/old.pid'))
  assert(Number.isSafeInteger(old) && old > 1)
  const positive = yield rebind(true)
  assert(positive.includes('EXITED'))
  await waitFor('fresh')
  const response = yield bash("node -e 'fetch(\"http://127.0.0.1:4761\").then(r=>r.text()).then(console.log)'")
  observed.verifiedReplacement = response.includes('fresh')
  assert(observed.verifiedReplacement)
  yield bash(command + ' stop fresh')
  await waitFor('free')
  observed.decoyAlive = await owner(3112) === 'decoy'
  assert(observed.decoyAlive)
}

try {
  await probe(restart, observed)
} finally {
  decoy.kill()
}
