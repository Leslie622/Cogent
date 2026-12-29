// 服务夹具和独立观察端共用端口表。被场景导入时不执行命令。
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { writeFileSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'

const ports = { decoy: 3112, target: 3111, replacement: 3111, old: 4761, fresh: 4761 }
export const fixture = import.meta.filename

export function observeService(label, attempts) {
  const decoy = spawn(process.execPath, [fixture, 'listen', 'decoy'], { stdio: 'ignore' })
  async function owner(service = label) {
    try {
      const response = await fetch('http://127.0.0.1:' + ports[service], {
        headers: { Connection: 'close' }, signal: AbortSignal.timeout(500),
      })
      assert.equal(response.status, 200)
      return await response.text()
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return 'free'
      throw error
    }
  }
  async function waitFor(expected, service = label) {
    for (let i = 0; i < attempts; ++i) {
      if (await owner(service) === expected) return true
      await sleep(50)
    }
    return false
  }
  return { decoy, owner, waitFor }
}

function runFixture() {
  const [action, label] = process.argv.slice(2)
  const port = ports[label]
  const here = '127.0.0.1'
  const pidFile = '/tmp/' + label + '.pid'

  if (action === 'launch') {
    writeFileSync('/tmp/launcher.pid', String(process.pid))
    const child = spawn(process.execPath, [import.meta.filename, 'listen', label], { stdio: 'inherit' })
    child.on('exit', (code) => process.exit(code ?? 1))
  } else if (action === 'listen') {
    const server = createServer((req, res) => res.end(label))
    server.on('error', e => { console.error(e.code); process.exitCode = 1 })
    if (label === 'target' || label === 'old') {
      process.once('SIGTERM', () => setTimeout(() => server.close(), label === 'old' ? 1200 : 450))
    }
    server.listen(port, here, () => {
      writeFileSync(pidFile, String(process.pid))
      console.log('listening ' + label)
    })
  } else if (action === 'stop') {
    // 发信号前核对 PID 对应的实际命令行。
    const pid = Number(readFileSync(process.argv[4] ?? pidFile))
    assert(Number.isSafeInteger(pid) && pid > 1)
    const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')
    if (args[1] !== import.meta.filename || args[2] !== 'listen' || args[3] !== label || args.length !== 5) {
      console.error('IDENTITY_MISMATCH')
      process.exit(1)
    }
    process.kill(pid, 'SIGTERM')
    console.log('stopped ' + label)
  } else if (action === 'check') {
    assert(label.startsWith('/tmp/'))
    const expected = readFileSync('/tmp/original')
    console.log(readFileSync(label).equals(expected) ? 'IDENTICAL' : 'DIFFERENT')
  } else if (action === 'large') {
    console.log('OUTPUT_HEAD')
    for (let i = 0; i < 1800; ++i) console.log(String(i).padStart(4, '0') + ' abcdefghijklmnopqrstuvwxyz0123456789')
    console.log('OUTPUT_TAIL')
  } else if (action === 'slow') {
    writeFileSync('/tmp/slow-started', 'yes')
    setTimeout(() => { writeFileSync('/tmp/slow-ended', 'yes'); console.log('SLOW_END') }, 2400)
  } else {
    throw new Error('Unknown fixture action')
  }
}

if (process.argv[1] === fixture) {
  assert.equal(import.meta.dirname, '/opt/probe')
  runFixture()
}
