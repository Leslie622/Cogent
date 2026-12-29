// A launcher like npm start, a listening grandchild, and a namesake on a different port.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { writeFileSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const [action, label] = process.argv.slice(2)
const ports = { decoy: 3112, target: 3111, replacement: 3111, old: 4761, fresh: 4761 }
const port = ports[label]
const here = '127.0.0.1'
const pidFile = '/tmp/' + label + '.pid'
assert.equal(import.meta.dirname, '/opt/probe')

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
  // Check the identity of the child written by the listener before signalling it.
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
