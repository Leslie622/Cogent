// 默认对照同版前台和后台。指定旧构建后只比较两版后台的服务重启行为，保持题面一致。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ARMS } from './arms.mjs'
import { PRICE_TABLE, reconcileWithProxy } from './reconcile.mjs'
import { startDrainingProxy } from './proxy.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const paidPlan = JSON.parse(readFileSync(join(here, 'paid-plan.json'), 'utf8'))
const { values: args } = parseArgs({ options: {
  mode: { type: 'string', default: 'offline' },
  'confirm-paid': { type: 'boolean' },
  'service-baseline': { type: 'string' },
  repeats: { type: 'string' },
} })
const mode = args.mode
assert.ok(['offline', 'live'].includes(mode))
if (mode === 'live') {
  assert.ok(paidPlan.enabled === true && args['confirm-paid'], '未启用本批付费授权')
} else {
  assert.ok(!args['confirm-paid'], '预检不接受付费参数')
}
const baseline = args['service-baseline']
const repeats = Number(args.repeats ?? (mode === 'offline' ? 1 : paidPlan.matrix.repeatsPerCell))
assert.ok(Number.isSafeInteger(repeats) && repeats > 0, '重复轮次须为正整数')
const { matrix } = paidPlan
assert.deepEqual(matrix.scenarios, ['service-restart-plain', 'long-test-parallel-edit', 'cross-turn-followup'])
assert.deepEqual(matrix.arms.map(a => a.id), ['B', 'C'])
assert.equal(paidPlan.budget.autoRetry, false)
if (baseline !== undefined) {
  assert.ok(baseline && existsSync(join(baseline, 'host.js')), '请指定旧构建的 main 目录')
  matrix.scenarios = ['service-restart-plain']
  matrix.arms = ['before', 'after'].map(id => ({ id, name: 'managed-' + id, backgroundShell: true }))
}
const { scenarios, arms } = matrix
matrix.repeatsPerCell = repeats
matrix.plannedTrials = scenarios.length * arms.length * repeats
const selectedArms = arms.map(entry => {
  const arm = ARMS.find(a => a.id === (baseline === undefined ? entry.id : 'C'))
  assert.equal(arm?.backgroundShell, entry.backgroundShell)
  return { ...arm, ...entry }
})
assert.equal(selectedArms[0].promptSuffix, selectedArms[1].promptSuffix)

const bundleArchive = join(repoRoot, paidPlan.isolation.bundleArchive)
const hostOutDir = join(repoRoot, 'out', 'main')
const evalsDistDir = join(repoRoot, 'evals', 'dist')
assert.ok(existsSync(bundleArchive), `Missing bundle archive: ${bundleArchive}`)
assert.ok(existsSync(join(hostOutDir, 'host.js')), `Missing built Host: ${hostOutDir}`)
assert.ok(existsSync(join(evalsDistDir, 'cogent-runner.js')), `Missing built evals runner: ${evalsDistDir}`)

const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8',
  timeout: 180_000,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'inherit'],
}).trim()

function runInDockerContainer(imageId, cfg, baseUrl, artifactDir, buildDir) {
  const networkArgs = mode === 'offline'
    ? ['--network', 'none']
    : ['--add-host=host.docker.internal:host-gateway']
  const id = docker(
    'run', '--pull=never', '-d', '--rm', '--init', ...networkArgs,
    '--pids-limit', String(paidPlan.isolation.pidsLimit),
    '--memory', paidPlan.isolation.memory,
    '--security-opt', 'no-new-privileges',
    '--entrypoint', 'sleep', imageId, '240',
  )
  assert.match(id, /^[0-9a-f]{64}$/, `Invalid container ID: ${id}`)
  try {
    docker('exec', id, 'mkdir', '-p', '/opt/probe', '/opt/cogent/out', '/opt/cogent/evals', '/tmp/work', '/tmp/home')
    docker('cp', bundleArchive, `${id}:/tmp/bundle.tar.gz`)
    docker('exec', id, 'tar', '-xzf', '/tmp/bundle.tar.gz', '-C', '/opt/cogent', '--exclude=out/main', '--exclude=evals/dist', '--exclude=node_modules/@earendil-works')
    // 冻结包内是旧版 @earendil-works (pi 1.5.2)；不覆盖冻结归档，仅在一次性容器内覆盖当前本地构建对应的 pi 依赖。
    docker('cp', join(repoRoot, 'node_modules', '@earendil-works'), `${id}:/opt/cogent/node_modules/@earendil-works`)
    docker('cp', buildDir, `${id}:/opt/cogent/out/main`)
    docker('cp', evalsDistDir, `${id}:/opt/cogent/evals/dist`)
    docker('cp', join(here, 'fixtures.mjs'), `${id}:/opt/probe/fixtures.mjs`)
    docker('cp', join(here, 'container-trial.mjs'), `${id}:/opt/probe/container-trial.mjs`)

    const payload = JSON.stringify({ ...cfg, baseUrl, proxyKey: proxy?.key })
    const stdout = execFileSync('docker', ['exec', '-i', id, 'node', '/opt/probe/container-trial.mjs'], {
      input: payload,
      encoding: 'utf8',
      timeout: 180_000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const line = stdout.trim().split('\n').findLast((l) => l.startsWith('TRIAL_RESULT='))
    assert.ok(line, `Missing TRIAL_RESULT from container output: ${stdout.slice(-400)}`)
    return JSON.parse(line.slice('TRIAL_RESULT='.length))
  } finally {
    // 保留容器内原始转录和判分证据，即使批次中断也能按题复查。始终只销毁本次容器。
    try {
      mkdirSync(artifactDir, { recursive: true })
      docker('cp', id + ':/tmp/evidence/.', artifactDir)
    } finally {
      docker('rm', '-f', id)
    }
  }
}

const imageId = docker('image', 'inspect', paidPlan.isolation.image, '--format', '{{.Id}}')
const batch = baseline !== undefined ? 'background-shell-service-' + mode
  : mode === 'offline' ? 'background-shell-preflight' : 'background-shell-live-r2'
const outDir = join(repoRoot, 'evals', 'runs', batch, new Date().toISOString().replaceAll(':', '-'))
mkdirSync(outDir, { recursive: true })
console.log('OUTPUT=' + outDir)
const results = []
const proxyLogPath = join(outDir, 'proxy.jsonl')
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const buildOf = arm => arm.id === 'before' ? resolve(baseline) : hostOutDir
const hostDigests = Object.fromEntries(arms.map(arm => [arm.id, digest(join(buildOf(arm), 'host.js'))]))
if (baseline !== undefined) assert.notEqual(hostDigests.before, hostDigests.after, '新旧 Host 构建相同')
const snapshot = {
  mode, imageId, paidPlan, priceTable: PRICE_TABLE, hostDigests,
  pi: JSON.parse(readFileSync(join(repoRoot, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8')).version,
  inputs: Object.fromEntries([paidPlan.isolation.bundleArchive, 'evals/dist/cogent-runner.js', 'out/main/host.js',
    'evals/scripts/magpie-metadata-proxy.py', ...['live-eval', 'container-trial', 'fixtures', 'arms', 'reconcile', 'proxy']
      .map(n => 'evals/scripts/background-shell/' + n + '.mjs')].map(name => [name, digest(join(repoRoot, name))])),
}
const save = (name, obj) => writeFileSync(join(outDir, name), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' })
save('manifest.json', snapshot)
const proxy = mode === 'live' ? await startDrainingProxy(proxyLogPath) : null
try {
  for (let rep = 1; rep <= repeats; rep++) {
    for (const [index, scenarioId] of scenarios.entries()) {
      const order = (index + rep) % 2 ? selectedArms : [...selectedArms].reverse()
      let first
      for (const arm of order) {
        const trialId = scenarioId + '-' + arm.id + '-r' + rep
        const url = proxy ? 'http://host.docker.internal:' + proxy.port + '/tag/' + trialId + '/v1' : ''
        const buildDir = buildOf(arm)
        assert.equal(digest(join(buildDir, 'host.js')), hostDigests[arm.id], '批次期间 Host 构建发生变化')
        const row = runInDockerContainer(imageId, {
          mode, batchId: batch, trialId, scenarioId, arm, repeat: rep,
          model: paidPlan.model, priceTable: PRICE_TABLE,
        }, url, join(outDir, 'trials', trialId), buildDir)
        assert.equal(row.trialId, trialId)
        results.push(row)
        console.log('[' + results.length + '/' + (scenarios.length * arms.length * repeats) + '] ' + trialId,
          'business=' + row.businessPassed, 'capability=' + row.capabilityPassed, 'status=' + row.runStatus,
          'delivery=' + row.finalDeliveryMs, 'turns=' + row.runCompletions.length, 'requests=' + row.assistantMeta.length)
        if (mode === 'offline') {
          assert.ok(row.passed, '离线判分失败 ' + trialId + ': ' + JSON.stringify(row.checks))
          assert.equal(row.toolCheck.hasRunInBg, arm.backgroundShell)
          assert.equal(row.toolCheck.hasShellTools, arm.backgroundShell)
          assert.equal(row.toolCheck.hasAnyShellTool, arm.backgroundShell)
        }
        if (row.runStatus === 'driver_error' || row.assistantMeta.length === 0) {
          throw new Error(trialId + ' 试验驱动异常 ' + JSON.stringify(row.missingReasons))
        }
        if (first) {
          assert.equal(first.userPromptNormalized, row.userPromptNormalized)
          if (!proxy) assert.equal(first.toolCheck.userPromptNormalized, row.toolCheck.userPromptNormalized)
        }
        first = row
      }
    }
  }
} finally {
  if (proxy) await proxy.stopAndDrain()
}

const rows = proxy ? readFileSync(proxyLogPath, 'utf8').split(/\r?\n/).filter(Boolean).map(s => JSON.parse(s)) : []
const reconciled = proxy ? reconcileWithProxy(rows, results, paidPlan.model) : null
save('summary.json', { ...snapshot, reconciled, results })
console.log('COMPLETED=' + results.length)
if (reconciled) console.log('RECONCILED_REQS=' + reconciled.totalReqs, 'TOTAL_EST_USD=' + reconciled.totalUsd)
