/** R1 真实 Node 进程/内核锁回归：在 shutdown 已进入而旧 PID 仍活着时撤销账号。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { expect, it } from 'vitest'
import { ApplicationHostLifecycle } from '../../../../src/electron/main/application/host-lifecycle'
import { HostManager } from '../../../../src/electron/main/host/manager'
import { acquireStorageLease, closeStorageLease } from '../../../../src/node/storage-lease'

it('真实旧账号 PID 退出前保留独占，撤销中的 restart 不能复活；B 获得独立根和新 PID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-r1-process-'))
  const entry = join(root, 'host.mjs'), events = join(root, 'processes.jsonl')
  const leaseModule = transpileModule(readFileSync('src/node/storage-lease.ts', 'utf8'), {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 }
  }).outputText
  writeFileSync(join(root, 'storage-lease.mjs'), leaseModule)
  writeFileSync(entry, `
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, watch } from 'node:fs'
import { acquireStorageLease, closeStorageLease } from './storage-lease.mjs'
const lease = await acquireStorageLease(process.env.COGENT_HOME, 'host')
appendFileSync(process.env.TEST_EVENTS, JSON.stringify({pid:process.pid,scope:process.env.TEST_SCOPE,dataRoot:process.env.COGENT_HOME})+'\\n')
const input = createInterface({input:process.stdin})
input.on('line', async line => {
  const frame = JSON.parse(line)
  if (frame.method === 'initialize') process.stdout.write(JSON.stringify({id:frame.id,result:{node:process.version}})+'\\n')
  if (frame.method === 'host.shutdown') {
    if (process.env.TEST_GATE) {
      await new Promise(resolve => {
        const gate = process.env.TEST_GATE
        const watcher = watch(${JSON.stringify(root)}, () => { if(existsSync(gate)) {watcher.close();resolve()} })
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'files.invalidated',params:{}})+'\\n')
        if(existsSync(gate)) {watcher.close();resolve()}
      })
    }
    await closeStorageLease(lease)
    process.stdout.write(JSON.stringify({id:frame.id,result:{ok:true}})+'\\n')
  }
})
`)
  const aLifetime = new AbortController(), bLifetime = new AbortController()
  const aRoot = join(root, 'account-a'), bRoot = join(root, 'account-b'), gate = join(root, 'release-a')
  const aHost = new HostManager({ entryPath: entry, nodeBin: process.execPath, signal: aLifetime.signal,
    env: { COGENT_HOME: aRoot, TEST_EVENTS: events, TEST_SCOPE: 'A', TEST_GATE: gate } })
  const bHost = new HostManager({ entryPath: entry, nodeBin: process.execPath, signal: bLifetime.signal,
    env: { COGENT_HOME: bRoot, TEST_EVENTS: events, TEST_SCOPE: 'B', TEST_GATE: '' } })
  const a = new ApplicationHostLifecycle(aHost, aLifetime, () => Promise.resolve())
  const b = new ApplicationHostLifecycle(bHost, bLifetime, () => Promise.resolve())
  const shell = await acquireStorageLease(aRoot, 'shell')
  const processes = (): Array<{ pid: number; scope: string; dataRoot: string }> => readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { pid: number; scope: string; dataRoot: string })
  try {
    await a.start()
    const aPid = processes()[0].pid
    let entered!: () => void
    const shuttingDown = new Promise<void>(resolve => { entered = resolve })
    const unsubscribe = aHost.subscribeEvents(() => entered())
    const restarting = a.restart()
    const rejected = expect(restarting).rejects.toThrow('实例已停止')
    await shuttingDown
    unsubscribe()
    aLifetime.abort()
    const stopping = a.dispose()
    expect(process.kill(aPid, 0)).toBe(true)
    await expect(acquireStorageLease(aRoot, 'shell')).rejects.toThrow('占用')
    await expect(acquireStorageLease(aRoot, 'host')).rejects.toThrow('占用')
    writeFileSync(gate, 'release')
    await rejected
    await stopping
    await closeStorageLease(shell)
    expect(() => process.kill(aPid, 0)).toThrow()
    await expect(aHost.start()).rejects.toThrow('实例已停止')
    const releasedShell = await acquireStorageLease(aRoot, 'shell')
    const releasedHost = await acquireStorageLease(aRoot, 'host')
    await closeStorageLease(releasedHost); await closeStorageLease(releasedShell)
    await b.start()
    expect(processes().map(item => item.scope)).toEqual(['A', 'B'])
    expect(processes()[1].dataRoot).toBe(bRoot)
    expect(processes()[1].pid).not.toBe(aPid)
    expect(process.kill(processes()[1].pid, 0)).toBe(true)
    await b.dispose()
    expect(() => process.kill(processes()[1].pid, 0)).toThrow()
  } finally {
    writeFileSync(gate, 'release')
    await Promise.allSettled([a.dispose(), b.dispose()])
    await closeStorageLease(shell)
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
