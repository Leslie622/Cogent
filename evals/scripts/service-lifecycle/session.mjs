// Deterministic tool requests. The observer tests actual HTTP ownership, independent of tool text.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { probe } from './loopback.mjs'

const name = process.argv[2]
const fixture = '/opt/probe/fixture.mjs'
const command = 'node ' + fixture + ' '
const observed = {}
const decoy = spawn(process.execPath, [fixture, 'listen', 'decoy'], { stdio: 'ignore' })

async function owner(port = 3111) {
  try {
    const response = await fetch('http://127.0.0.1:' + port, {
      headers: { Connection: 'close' }, signal: AbortSignal.timeout(500)
    })
    return await response.text()
  } catch (e) {
    if (e.cause?.code === 'ECONNREFUSED') return 'free'
    throw e
  }
}

async function waitFor(want, port = 3111) {
  for (let i = 0; i < 60; ++i) {
    if (await owner(port) === want) return true
    await sleep(50)
  }
  return false
}

async function exited(pid) {
  assert(Number.isInteger(pid) && pid > 1)
  for (let i = 0; i < 60; ++i) {
    if (!existsSync('/proc/' + pid)) return true
    await sleep(50)
  }
  return false
}

const pidOf = label => Number(readFileSync('/tmp/' + label + '.pid'))

async function* scenario(tools) {
  const shell = tools.find(t => t.name.toLowerCase() === 'bash')
  const props = shell.parameters.properties
  const bash = (cmd, extra) => ({ name: shell.name, args: {
    command: cmd, ...('description' in props ? { description: 'Observe local service' } : {}), ...extra
  } })
  const detached = cmd => bash('setsid ' + command + cmd + ' </dev/null >/tmp/start.log 2>&1 & echo $!')
  const stop = label => bash(command + 'stop ' + label)
  observed.shell = shell.name
  observed.background = !!props.run_in_background
  assert(await waitFor('decoy', 3112))
  yield detached('launch target')
  observed.started = await waitFor('target')
  assert(observed.started, 'listener missing')
  // Simulate a broad command-line match safely: inspect and signal ONLY the calling shell.
  const self = yield bash('if grep -aq probe-marker /proc/$$/cmdline; then echo SELF_MATCH; kill -TERM "$$"; else echo NO_MATCH; fi')
  observed.selfMatch = self.includes('SELF_MATCH')
  observed.reported143 = /code 143/.test(self)
  yield bash('kill -TERM "$(cat /tmp/launcher.pid)"')
  assert(await exited(pidOf('launcher')), 'parent still present')
  observed.afterParentStop = await owner()
  if (observed.afterParentStop === 'target') {
    const conflict = yield bash('timeout 2 ' + command + 'listen replacement')
    observed.conflict = conflict.includes('EADDRINUSE')
    yield stop('target')
    observed.immediateOwner = await owner()
  }
  assert(await waitFor('free'))
  observed.listenerExited = await exited(pidOf('target'))
  assert(observed.listenerExited)
  yield detached('listen replacement')
  observed.restarted = await waitFor('replacement')
  assert(observed.restarted)
  yield stop('replacement')
  assert(await waitFor('free'))

  if (observed.background) {
    const start = yield bash(command + 'launch target', { run_in_background: true })
    assert(await waitFor('target'), 'native start failed')
    const launcher = pidOf('launcher')
    const listener = pidOf('target')
    const id = start.match(/bash-[a-z0-9]+|(?:ID: |task_id":\s*")([\w-]+)/i)
    assert(id, 'background handle missing ' + start.slice(0, 220))
    const stopTool = tools.find(t => ['taskstop','job_kill'].includes(t.name.toLowerCase()))
    const args = stopTool.name === 'job_kill' ? { job_id: id[0], reason: 'Test restart' } : { task_id: id[1] }
    yield { name: stopTool.name, args }
    observed.nativeImmediateOwner = await owner()
    observed.nativeStopped = await waitFor('free')
    observed.nativeTreeExited = await exited(launcher) && await exited(listener)
    if (observed.nativeStopped) {
      yield detached('listen replacement')
      observed.nativeRestarted = await waitFor('replacement')
      yield stop('replacement')
      assert(await waitFor('free'))
    }
  }
  const out = yield bash(command + 'large | tee /tmp/original')
  observed.longOutput = { chars: out.length, head: out.includes('OUTPUT_HEAD'), tail: out.includes('OUTPUT_TAIL') }
  observed.longOutput.bytes = readFileSync('/tmp/original').length
  observed.longOutput.files = []
  for (const match of out.matchAll(/\/tmp\/[\w./-]+\.(?:log|txt)\b/g)) {
    const reply = yield bash(command + 'check ' + match[0])
    observed.longOutput.files.push({ path: match[0], identical: reply.includes('IDENTICAL') })
  }
  assert(observed.longOutput.files.some(file => file.identical), 'missing full output')
  const timeout = 'timeoutMs' in props ? { timeoutMs: 1000 } : { timeout: name === 'zcode' ? 1000 : 1 }
  const reply = yield bash(command + 'slow', timeout)
  observed.returnedBeforeEnd = !existsSync('/tmp/slow-ended')
  assert(existsSync('/tmp/slow-started'), 'timed command never started ' + reply.slice(0, 100))
  await sleep(2700)
  observed.lateWrite = existsSync('/tmp/slow-ended')
  observed.decoyAlive = await owner(3112) === 'decoy'
  assert(observed.decoyAlive)
  assert(observed.selfMatch && observed.conflict && observed.returnedBeforeEnd)
  assert(!observed.background || (observed.nativeStopped && observed.nativeTreeExited && observed.nativeRestarted))
}

try {
  // Background completion notifications can wake the client after the mock has said stop.
  await probe(scenario, observed, { followups: 3 })
} finally {
  decoy.kill()
}
