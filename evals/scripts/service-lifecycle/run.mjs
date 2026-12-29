// Run the real clients against the in-container loopback fixture. No host mounts or credentials.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const cache = fileURLToPath(new URL('../../runs/runtime-cache/', import.meta.url))
const image = 'zcode-probe-cache:local'
const archives = new Map([
  ['cogent', 'cogent-linux-bundle.tar.gz'],
  ['pi', 'pi-1.5.2-nvm-linux-x64.tar.gz'],
  ['dsh', 'dsh-0.3.0-rc.4-nvm-linux-x64.tar.gz'],
  ['zcode', null],
])
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', timeout: 160_000, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']
}).trim()

async function digest(path) {
  const hash = createHash('sha256')
  for await (const buf of createReadStream(path)) hash.update(buf)
  return hash.digest('hex')
}

const args = process.argv.slice(2)
const probe = args[0]?.startsWith('--probe=') ? args.shift().slice(8) : 'service-lifecycle'
const localHost = args[0] === '--local-host'
if (localHost) args.shift()
const scenarios = new Map([
  ['service-lifecycle', 'session.mjs'], ['recovery', 'recovery.mjs'], ['context', 'context.mjs'],
  ['strategy', 'strategy.mjs'], ['short-bash', 'short-bash.mjs'],
  ['long-line', 'long-line.mjs'], ['restart', 'restart.mjs'],
  ['line-size', 'long-line.mjs'], ['line-tail', 'long-line.mjs'], ['line-both', 'long-line.mjs']
])
if (!scenarios.has(probe)) throw new Error('Unknown probe ' + probe)
const candidate = ['line-size', 'line-tail', 'line-both'].includes(probe)
const clients = args.length ? args : candidate || localHost ? ['cogent'] : [...archives.keys()]
if (localHost && (candidate || clients.some(name => name !== 'cogent'))) {
  throw new Error('Local builds run only as Cogent, without modifying the Host')
}
if (candidate && clients.some(name => name !== 'cogent')) throw new Error('Candidate requires Cogent')
if (new Set(clients).size !== clients.length) throw new Error('Duplicate client')
for (const name of clients) if (!archives.has(name)) throw new Error('Unknown client ' + name)
const imageId = docker('image', 'inspect', image, '--format', '{{.Id}}')
const scripts = {}
for (const file of [scenarios.get(probe), 'loopback.mjs', 'fixture.mjs', 'clients.mjs']) {
  scripts[file] = await digest(new URL(file, import.meta.url))
}
const dir = resolve(cache, '..', localHost ? probe + '-local' : probe, new Date().toISOString().replaceAll(':', '-'))
mkdirSync(dir, { recursive: true })
console.log(dir)
for (const name of clients) {
  const archive = archives.get(name)
  const bundle = archive && resolve(cache, archive)
  const sha256 = bundle && await digest(bundle)
  const id = docker('run', '-d', '--rm', '--init', '--network', 'none', '--pids-limit', '256',
    '--memory', '2g', '--security-opt', 'no-new-privileges', '--entrypoint', 'sleep', imageId, '200')
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid container ID')
  const exec = (...args) => docker('exec', id, ...args)
  try {
    console.log('Running', name)
    exec('mkdir', '-p', '/opt/probe', '/tmp/work', '/tmp/home', '/opt/cogent')
    for (const file of Object.keys(scripts)) {
      docker('cp', fileURLToPath(new URL(file, import.meta.url)), id + ':/opt/probe/' + file)
    }
    if (bundle) {
      docker('cp', bundle, id + ':/tmp/client.tar.gz')
      exec('tar', '-xzf', '/tmp/client.tar.gz', '-C', name === 'cogent' ? '/opt/cogent' : '/tmp/home',
        ...(localHost ? ['--exclude=out/main'] : []))
    }
    // Keep the runner and Linux libraries frozen. Supply a complete Host without stale chunks.
    if (localHost) {
      exec('mkdir', '-p', '/opt/cogent/out')
      docker('cp', fileURLToPath(new URL('../../../out/main', import.meta.url)), id + ':/opt/cogent/out/main')
    }
    const hostDigest = localHost ? exec('bash', '-ec',
      'cd /opt/cogent/out/main && test -f host.js && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum').split(' ')[0] : undefined
    const result = JSON.parse(exec('bash', '-ec',
      'for d in /tmp/home/.nvm/versions/node/*/bin; do if [ -d "$d" ]; then export PATH="$d:$PATH"; fi; done\nexec node "/opt/probe/$1" "$2" "$3"', 'probe', scenarios.get(probe), name, probe))
    const record = { probe, imageId, archive, sha256, hostDigest, scripts, ...result }
    writeFileSync(resolve(dir, name + '.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
    console.log(name, 'completed', result.trace.length, 'tool calls')
  } finally {
    docker('rm', '-f', id)
  }
}
