import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BackgroundShellService,
  SHELL_AUTO_WAKE_LIMIT,
  SHELL_MAX_JOBS_PER_SESSION,
  SHELL_NOT_FOUND_ERROR,
  SHELL_TERMINAL_HISTORY_LIMIT,
  buildBackgroundShellEnv,
  createShellTools,
  type ShellDeliveryOutcome
} from '../../../../src/host/runtime/shells'
import { createCogentBashTool, resolveCogentBash } from '../../../../src/host/runtime/bash-execution'
import { toolMeta } from '../../../../src/host/runtime/tool-meta'
import { SHELL_NOTICE_PREFIX } from '../../../../src/host/runtime/prompts'
import { isStructuredHostMessage } from '../../../../src/protocol'
import { SUPERVISOR_SCRIPT, WINDOWS_JOB_SUPERVISOR_SCRIPT } from '../../../../src/host/runtime/shells/supervisor'
import { resolveWindowsJobPython } from '../../../../src/host/runtime/shells/environment'

function q(value: string): string {
  return "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0))
    })
  })
}

async function httpOwner(port: number): Promise<string> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}`, {
      headers: { Connection: 'close' },
      signal: AbortSignal.timeout(500)
    })
    return await response.text()
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code
    if (cause === 'ECONNREFUSED') return 'free'
    return `err:${cause ?? String(error)}`
  }
}

async function waitForOwner(port: number, expected: string, timeoutMs = 5_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if ((await httpOwner(port)) === expected) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function createServiceHarness(options?: {
  busy?: (sessionId: string) => boolean
  canAutoWake?: (sessionId: string) => boolean
  hasPendingSubagent?: (sessionId: string) => boolean
  deliver?: (sessionId: string, text: string, origin: unknown, jobIds: string[]) => ShellDeliveryOutcome
  hostEnv?: () => NodeJS.ProcessEnv
  nodeBin?: () => string
}) {
  const deliveries: Array<{ sessionId: string; text: string; origin: unknown; jobIds: string[] }> = []
  const updates: Array<{ jobId: string; status: string }> = []
  const defaultEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(process.platform === 'win32' && process.env.COGENT_RUNTIME_RESOURCES_DIR === undefined && existsSync(resolve('resources/runtime'))
      ? { COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime') }
      : {})
  })
  const service = new BackgroundShellService({
    parentState: () => 'active',
    parentBusy: options?.busy ?? (() => false),
    canAutoWake: options?.canAutoWake,
    hasPendingSubagent: options?.hasPendingSubagent,
    deliver: (sessionId, text, origin, jobIds) => {
      deliveries.push({ sessionId, text, origin, jobIds })
      return options?.deliver?.(sessionId, text, origin, jobIds) ?? 'started'
    },
    onJobUpdated: (summary) => updates.push({ jobId: summary.jobId, status: summary.status }),
    hostEnv: options?.hostEnv ?? defaultEnv,
    nodeBin: options?.nodeBin
  })
  return { service, deliveries, updates }
}

const tempDirs: string[] = []
const services: BackgroundShellService[] = []
const extraChildren: Array<ReturnType<typeof spawn>> = []

afterEach(async () => {
  for (const service of services.splice(0)) {
    await service.shutdown()
  }
  for (const child of extraChildren.splice(0)) {
    try { child.kill('SIGKILL') } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-shell-test-'))
  tempDirs.push(dir)
  return dir
}

describe('background shell metadata, env & permission gates', () => {
  it('registers shell_stop as exec and shell_list/shell_output as read', () => {
    expect(toolMeta('shell_list')?.kind).toBe('read')
    expect(toolMeta('shell_output')?.kind).toBe('read')
    expect(toolMeta('shell_stop')?.kind).toBe('exec')
    expect(toolMeta('bash')?.summarize({ command: 'npm run dev', run_in_background: true, timeout: 30 })).toContain('后台运行')
  })

  it('filters host secrets and PI_* metadata in background env', () => {
    const { env } = buildBackgroundShellEnv(process.cwd(), {
      ...process.env,
      COGENT_REVIEW_FAKE_API_KEY: 'secret-sentinel',
      NODE_OPTIONS: '--require evil.js',
      PI_SESSION_ID: 'leak-sentinel',
      BASH_ENV: '/tmp/evil.sh'
    })
    expect(env.COGENT_REVIEW_FAKE_API_KEY).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.PI_SESSION_ID).toBeUndefined()
    expect(env.BASH_ENV).toBeUndefined()
    expect(env.LANG).toBe('C.UTF-8')
  })

  it('rejects run_in_background when caller is not trusted desktop main session', async () => {
    const { service } = createServiceHarness()
    services.push(service)
    const dir = makeTempDir()
    const bash = createCogentBashTool(dir, {
      isAllowed: () => false,
      start: () => Promise.resolve({ text: 'should not happen', details: {} })
    })
    await expect(
      bash.execute('call-1', { command: 'echo hi', run_in_background: true }, undefined, undefined, { cwd: dir } as never)
    ).rejects.toThrow(/受信桌面主会话/)

    const [listTool, outputTool, stopTool] = createShellTools({
      service,
      sessionId: 's1',
      isAllowed: () => false,
      onDelivered: () => { throw new Error('unexpected delivery') }
    })
    await expect(listTool.execute('c1', {}, undefined, undefined, {} as never)).rejects.toThrow(/受信桌面主会话/)
    await expect(outputTool.execute('c2', { job_id: 'x' }, undefined, undefined, {} as never)).rejects.toThrow(/受信桌面主会话/)
    await expect(stopTool.execute('c3', { job_id: 'x' }, undefined, undefined, {} as never)).rejects.toThrow(/受信桌面主会话/)
  })

  it('rejects run_in_background explicitly when background port is omitted (child or HTTP sessions)', async () => {
    const dir = makeTempDir()
    const marker = join(dir, 'should-not-run.txt')
    const tool = createCogentBashTool(dir)
    const props = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(props.run_in_background).toBeUndefined()
    await expect(
      tool.execute('call-non-desktop', {
        command: `printf ran > ${q(marker)}`,
        run_in_background: true
      }, undefined, undefined, { cwd: dir } as never)
    ).rejects.toThrow(/受信桌面主会话/)
    expect(existsSync(marker)).toBe(false)
  })
})

describe('BackgroundShellService lifecycle & process tree', () => {
  it('starts a server, keeps decoy alive, stops cleanly, frees port and restarts fresh', async () => {
    const dir = makeTempDir()
    const targetPort = await freePort()
    const decoyPort = await freePort()
    const { service } = createServiceHarness()
    services.push(service)

    const serverCode = (label: string, port: number) =>
      `const http=require('node:http');const s=http.createServer((q,r)=>r.end(${JSON.stringify(label)}));s.listen(${port},'127.0.0.1',()=>console.log('READY:'+${JSON.stringify(label)}));`

    const decoy = spawn(process.execPath, ['-e', serverCode('decoy', decoyPort)], { stdio: 'ignore' })
    extraChildren.push(decoy)
    expect(await waitForOwner(decoyPort, 'decoy')).toBe(true)

    const started = await service.start({
      sessionId: 's1',
      turnId: 't1',
      callId: 'c1',
      command: `${q(process.execPath)} -e ${q(serverCode('target', targetPort))}`,
      cwd: dir,
      isAllowed: () => true
    })
    expect(started.summary.status).toBe('running')
    expect(await waitForOwner(targetPort, 'target')).toBe(true)

    // 跨会话读取和停止返回相同错误文本
    await expect(service.readOutput({ sessionId: 's2', jobId: started.summary.jobId })).rejects.toThrow(SHELL_NOT_FOUND_ERROR)
    await expect(service.stop('s2', started.summary.jobId, 'model')).rejects.toThrow(SHELL_NOT_FOUND_ERROR)
    await expect(service.stop('s2', 'non-existent-id', 'model')).rejects.toThrow(SHELL_NOT_FOUND_ERROR)

    const read = await service.readOutput({ sessionId: 's1', jobId: started.summary.jobId })
    expect(read.result.text).toContain('READY:target')

    // 并发停止共用同一次清理
    const [stopA, stopB] = await Promise.all([
      service.stop('s1', started.summary.jobId, 'model'),
      service.stop('s1', started.summary.jobId, 'model')
    ])
    expect(stopA.summary.status).toBe('stopped')
    expect(stopB.summary.status).toBe('stopped')
    expect(await waitForOwner(targetPort, 'free', 3_000)).toBe(true)

    const fresh = spawn(process.execPath, ['-e', serverCode('fresh', targetPort)], { stdio: 'ignore' })
    extraChildren.push(fresh)
    expect(await waitForOwner(targetPort, 'fresh', 3_000)).toBe(true)
    expect(await httpOwner(decoyPort)).toBe('decoy')
  }, 15_000)

  it('terminates job on explicit timeout and reports failed(timeout)', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness()
    services.push(service)
    const marker = join(dir, 'late-write.txt')
    const cmd = `${q(process.execPath)} -e ${q(`setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker.replaceAll('\\', '/'))},'late'),2500);setInterval(()=>{},1000)`)}`
    const started = await service.start({
      sessionId: 's1',
      turnId: 't1',
      callId: 'timeout-call',
      command: cmd,
      cwd: dir,
      timeoutSec: 0.4,
      isAllowed: () => true
    })
    const output = await service.readOutput({
      sessionId: 's1',
      jobId: started.summary.jobId,
      waitMs: 5_000
    })
    expect(output.result.status).toBe('failed')
    expect(output.result.stopReason).toBe('timeout')
    await new Promise((r) => setTimeout(r, 2_400))
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  it('cleans up managed child tree when simulated Host is force-killed', async () => {
    const dir = makeTempDir()
    const port = await freePort()
    const pidFile = join(dir, 'listener.pid')
    const serverCode = `const fs=require('node:fs');const http=require('node:http');fs.writeFileSync(${JSON.stringify(pidFile.replaceAll('\\', '/'))},String(process.pid));http.createServer((q,r)=>r.end('target')).listen(${port},'127.0.0.1');`
    const runtimeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(process.platform === 'win32' && process.env.COGENT_RUNTIME_RESOURCES_DIR === undefined
        ? { COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime') }
        : {})
    }
    const shellPath = resolveCogentBash(runtimeEnv)
    const isWin = process.platform === 'win32'
    const supBin = isWin ? resolveWindowsJobPython(runtimeEnv) : process.execPath
    const supArgs = isWin ? ['-I', '-B', '-c', WINDOWS_JOB_SUPERVISOR_SCRIPT] : ['-e', SUPERVISOR_SCRIPT]
    const stdio = isWin ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe']

    const hostCode = `
      const { spawn } = require('node:child_process');
      const sup = spawn(${JSON.stringify(supBin)}, ${JSON.stringify(supArgs)}, {
        stdio: ${JSON.stringify(stdio)},
        cwd: ${JSON.stringify(tmpdir())},
        detached: true,
        windowsHide: true
      });
      sup.stdout.resume();
      sup.stderr.resume();
      if (sup.stdio[3]) sup.stdio[3].resume();
      sup.stdin.write(JSON.stringify({ op: 'start', shellPath: ${JSON.stringify(shellPath)}, command: ${JSON.stringify(`${q(process.execPath)} -e ${q(serverCode)}`)}, cwd: ${JSON.stringify(dir)} }) + '\\n');
      setInterval(() => {}, 1000);
    `
    const fakeHost = spawn(process.execPath, ['-e', hostCode], { stdio: 'ignore' })
    extraChildren.push(fakeHost)
    expect(await waitForOwner(port, 'target', 5_000)).toBe(true)
    const listenerPid = Number(readFileSync(pidFile, 'utf8'))
    expect(pidAlive(listenerPid)).toBe(true)

    // 模拟 Host 被强杀（不带 /T）
    if (process.platform === 'win32') {
      const killHost = spawn('taskkill', ['/PID', String(fakeHost.pid), '/F'], { windowsHide: true, stdio: 'ignore' })
      await new Promise((resolve) => killHost.once('exit', resolve))
    } else {
      process.kill(fakeHost.pid!, 'SIGKILL')
    }

    expect(await waitForOwner(port, 'free', 5_000)).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(pidAlive(listenerPid)).toBe(false)
  }, 15_000)

  it('supports three-state notification delivery, release on abort, and user-stop suppression', async () => {
    const dir = makeTempDir()
    let busy = true
    const { service, deliveries } = createServiceHarness({ busy: () => busy })
    services.push(service)

    const started = await service.start({
      sessionId: 's1',
      turnId: 't1',
      callId: 'n1',
      command: `${q(process.execPath)} -e "console.log('DONE_OK')"`,
      cwd: dir,
      isAllowed: () => true
    })
    const out = await service.readOutput({ sessionId: 's1', jobId: started.summary.jobId, waitMs: 5_000, forModel: true })
    expect(out.result.status).toBe('exited')
    expect(out.result.text).toContain('DONE_OK')
    expect(out.deliveredJobIds).toEqual([started.summary.jobId])

    // 模拟工具结果未提交就中止：释放回 pending，空闲时触发自动唤醒
    service.releaseDelivery('s1', out.deliveredJobIds)
    busy = false
    service.routeIdle('s1')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].text.startsWith(SHELL_NOTICE_PREFIX)).toBe(true)
    expect(isStructuredHostMessage({ role: 'user', content: deliveries[0].text })).toBe(false)
    expect(deliveries[0].text).not.toContain('DONE_OK') // 不内联原始命令输出

    // 提交确认后不再重复投递
    service.confirmDelivered('s1', deliveries[0].jobIds)
    service.routeIdle('s1')
    expect(deliveries).toHaveLength(1)

    // 用户点停不触发自动唤醒，仅在下一次受信用户输入前带入停止说明
    const server = await service.start({
      sessionId: 's1',
      turnId: 't2',
      callId: 'n2',
      command: `${q(process.execPath)} -e "setInterval(()=>{},1000)"`,
      cwd: dir,
      isAllowed: () => true
    })
    const userStop = await service.stop('s1', server.summary.jobId, 'user')
    expect(userStop.summary.status).toBe('stopped')
    service.routeIdle('s1')
    expect(deliveries).toHaveLength(1)
    const prefix = service.takeHostPrefix('s1')
    expect(prefix).toHaveLength(1)
    expect(prefix[0].text).toContain('不要自动重启')
    expect(service.takeHostPrefix('s1')).toHaveLength(0)
  }, 15_000)

  it('keeps uncommitted inline notices pending and scopes them to the original trusted turn', async () => {
    const cwd = makeTempDir()
    let trusted = true
    let busy = true
    const { service, deliveries } = createServiceHarness({ busy: () => busy, canAutoWake: () => trusted })
    services.push(service)
    const started = await service.start({
      sessionId: 's1', turnId: 't1', callId: 'n1', command: 'echo PRIVATE_OUTPUT', cwd, isAllowed: () => true
    })
    service.releaseDelivery('s1', started.deliveredJobIds)
    const jobId = started.summary.jobId
    const read = await service.readOutput({ sessionId: 's1', jobId, waitMs: 5_000 })
    expect(read.result.status).toBe('exited')
    expect(service.peekTurnCompletions('other', 't1')).toBeUndefined()
    expect(service.peekTurnCompletions('s1', 't2')).toBeUndefined()
    trusted = false
    expect(service.peekTurnCompletions('s1', 't1')).toBeUndefined()
    trusted = true
    const inline = service.peekTurnCompletions('s1', 't1')
    expect(inline?.origin.jobIds).toEqual([jobId])
    expect(inline?.text).not.toContain('PRIVATE_OUTPUT')
    // steer 队列未消费就停止。空闲不启动新回合，下一条受信输入仍带入一次。
    service.deferDelivery('s1')
    expect(service.peekTurnCompletions('s1', 't1')).toBeUndefined()
    busy = false
    service.routeIdle('s1')
    expect(deliveries).toHaveLength(0)
    service.onUserSubmit('s1')
    expect(service.takeHostPrefix('s1').map(p => p.jobIds)).toEqual([[jobId]])
    expect(service.takeHostPrefix('s1')).toEqual([])
  })

  it('only acknowledges committed shell_list rows, leaving omitted jobs and other sessions pending', async () => {
    const cwd = makeTempDir()
    let busy = true
    const { service, deliveries } = createServiceHarness({ busy: () => busy })
    services.push(service)
    const finish = async (sessionId: string, callId: string) => {
      const job = await service.start({ sessionId, callId, cwd, command: 'exit 7', isAllowed: () => true })
      // 模拟启动回执未提交。即使命令在交接点就已结束，也应进入同一个待送集合。
      service.releaseDelivery(sessionId, job.deliveredJobIds)
      const jobId = job.summary.jobId
      const read = await service.readOutput({ sessionId, jobId, waitMs: 5_000 })
      expect(read.result.status).toBe('failed')
      return jobId
    }
    const other = await finish('other', 'separate')
    const all = []
    for (let i = 0; i <= SHELL_TERMINAL_HISTORY_LIMIT; i++) all.push(await finish('s1', String(i)))
    const snapshot = service.list('s1')
    expect(snapshot).toHaveLength(SHELL_TERMINAL_HISTORY_LIMIT)
    const shown = snapshot.map(j => j.jobId)
    const omitted = all.filter(id => !shown.includes(id))
    expect(omitted).toHaveLength(1)

    const receipts = new Map<string, string[]>()
    const [list] = createShellTools({
      service, sessionId: 's1', isAllowed: () => true,
      onDelivered: (callId, ids) => { receipts.set(callId, ids) }
    })
    const query = (id: string) => list.execute(id, {}, undefined, undefined, {} as never)
    await query('aborted')
    expect(receipts.get('aborted')).toEqual(shown)
    service.releaseDelivery('s1', receipts.get('aborted')!)
    await query('retry')
    expect(receipts.get('retry')).toEqual(shown)
    service.confirmDelivered('s1', receipts.get('retry')!)
    await query('repeat')
    expect(receipts.has('repeat')).toBe(false)

    busy = false
    service.routeIdle('s1')
    service.routeIdle('other')
    expect(deliveries.map(d => d.jobIds)).toEqual([omitted, [other]])
  }, 30_000)

  it('caps auto wake-ups at 5 per user input and resets on onUserSubmit', async () => {
    const dir = makeTempDir()
    const { service, deliveries } = createServiceHarness()
    services.push(service)

    for (let i = 0; i < SHELL_AUTO_WAKE_LIMIT + 1; i++) {
      const started = await service.start({
        sessionId: 's1',
        turnId: `t-${i}`,
        callId: `c-${i}`,
        command: `${q(process.execPath)} -e "process.exit(0)"`,
        cwd: dir,
        isAllowed: () => true
      })
      await service.readOutput({ sessionId: 's1', jobId: started.summary.jobId, waitMs: 5_000 })
    }
    expect(deliveries).toHaveLength(SHELL_AUTO_WAKE_LIMIT)

    // 受信用户输入前带走超限暂存通知，并重置计数
    service.onUserSubmit('s1')
    const prefix = service.takeHostPrefix('s1')
    expect(prefix).toHaveLength(1)
    expect(prefix[0].jobIds).toHaveLength(1)
  }, 20_000)

  it('enforces per-session quota and cleans up long Windows commands', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness()
    services.push(service)
    for (let i = 0; i < SHELL_MAX_JOBS_PER_SESSION; i++) {
      await service.start({
        sessionId: 's-quota',
        turnId: 't1',
        callId: `q-${i}`,
        command: `${q(process.execPath)} -e "setInterval(()=>{},1000)"`,
        cwd: dir,
        isAllowed: () => true
      })
    }
    await expect(service.start({
      sessionId: 's-quota',
      turnId: 't1',
      callId: 'q-overflow',
      command: `${q(process.execPath)} -e "process.exit(0)"`,
      cwd: dir,
      isAllowed: () => true
    })).rejects.toThrow(/已达上限/)

    // 验证超 4 KiB 命令在 Windows 上也能完整执行
    const pad = '# ' + 'x'.repeat(4500) + '\n'
    const longStart = await service.start({
      sessionId: 's-long',
      turnId: 't2',
      callId: 'long-1',
      command: `${pad}${q(process.execPath)} -e "console.log('LONG_OK')"`,
      cwd: dir,
      isAllowed: () => true
    })
    const longOut = await service.readOutput({ sessionId: 's-long', jobId: longStart.summary.jobId, waitMs: 5_000 })
    expect(longOut.result.status).toBe('exited')
    expect(longOut.result.text).toContain('LONG_OK')
  }, 25_000)

  it('reaps ordinary non-detached child spawned by launcher exiting early on Windows', async () => {
    if (process.platform !== 'win32') return
    const python = resolveWindowsJobPython({ ...process.env, COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime') })
    const dir = makeTempDir()
    const marker = join(dir, 'marker.txt')
    const { service } = createServiceHarness()
    services.push(service)
    const pyCode = `import subprocess; subprocess.Popen([${JSON.stringify(process.execPath)}, "-e", "setTimeout(()=>require('node:fs').writeFileSync('marker.txt','ok'),1300)"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)`
    const started = await service.start({
      sessionId: 's-win',
      turnId: 't1',
      callId: 'py-child',
      command: `${q(python)} -B -c ${q(pyCode)}`,
      cwd: dir,
      isAllowed: () => true
    })
    const out = await service.readOutput({ sessionId: 's-win', jobId: started.summary.jobId, waitMs: 5_000 })
    expect(out.result.status).toBe('exited')
    await new Promise((r) => setTimeout(r, 1_700))
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  it('does not leak quota when supervisor binary does not exist', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness({ nodeBin: () => join(dir, 'absent-supervisor.exe') })
    services.push(service)
    await expect(service.start({
      sessionId: 's-fail',
      turnId: 't1',
      callId: 'bad-sup',
      command: 'echo hi',
      cwd: dir,
      isAllowed: () => true
    })).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 150))
    expect(service.hasActive('s-fail')).toBe(false)
    expect(service.list('s-fail')[0]?.status).toBe('failed')
  })

  it('never executes a job stopped while preparing a long command', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness()
    services.push(service)
    const starting = service.start({
      sessionId: 's-cancel',
      turnId: 't1',
      callId: 'cancel-long',
      command: `# ${'x'.repeat(5_000)}\nprintf TEST_RAN > ran.txt`,
      cwd: dir,
      isAllowed: () => true
    })
    const listed = service.list('s-cancel')
    expect(listed).toHaveLength(1)
    const stopped = await service.stop('s-cancel', listed[0].jobId, 'user')
    expect(stopped.summary.status).toBe('stopped')
    await expect(starting).rejects.toThrow(/取消|停止/)
    await new Promise((r) => setTimeout(r, 700))
    expect(existsSync(join(dir, 'ran.txt'))).toBe(false)
  }, 15_000)

  it('delivers 2MB output intact before settlement', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness()
    services.push(service)
    const size = 2_000_000
    const started = await service.start({
      sessionId: 's-big',
      turnId: 't1',
      callId: 'big-1',
      command: `${q(process.execPath)} -e "process.stdout.write('a'.repeat(${size})+'THE_END')"`,
      cwd: dir,
      isAllowed: () => true
    })
    const out = await service.readOutput({ sessionId: 's-big', jobId: started.summary.jobId, waitMs: 8_000 })
    expect(out.result.status).toBe('exited')
    expect(out.result.totalBytes).toBe(size + 7)
    expect(out.result.text.endsWith('THE_END')).toBe(true)
  }, 15_000)

  it('isolates Windows supervisor from project json.py and exits cleanly with code 0', async () => {
    if (process.platform !== 'win32') return
    const { writeFileSync } = await import('node:fs')
    const dir = makeTempDir()
    writeFileSync(join(dir, 'json.py'), '# project module shadowing stdlib json\n')
    const { service } = createServiceHarness()
    services.push(service)
    const started = await service.start({
      sessionId: 's-win-iso',
      turnId: 't1',
      callId: 'iso-1',
      command: 'printf done',
      cwd: dir,
      isAllowed: () => true
    })
    const proc = (service as unknown as { jobs: Map<string, { child?: ReturnType<typeof spawn> }> }).jobs.get(started.summary.jobId)?.child
    expect(proc).toBeDefined()
    let stderr = ''
    proc!.stderr?.on('data', (buf: Buffer) => { stderr += buf.toString() })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      proc!.once('close', (code, signal) => resolve({ code, signal }))
    })
    const out = await service.readOutput({ sessionId: 's-win-iso', jobId: started.summary.jobId, waitMs: 5_000 })
    expect(out.result.status).toBe('exited')
    expect(out.result.text).toBe('done')
    expect(service.hasActive('s-win-iso')).toBe(false)
    await service.shutdown()
    const end = await Promise.race([
      exited,
      new Promise<{ timeout: true }>((resolve) => setTimeout(() => resolve({ timeout: true }), 4_000))
    ])
    expect(stderr).toBe('')
    expect(end).toMatchObject({ code: 0, signal: null })
  }, 15_000)

  it('reaps ordinary child inheriting stdout/stderr and keeps late user stop from overwriting settled failure', async () => {
    const { writeFileSync } = await import('node:fs')
    const dir = makeTempDir()
    const { service } = createServiceHarness({ busy: () => true })
    services.push(service)

    // 1. 普通未脱离后代继承 stdout/stderr：根退出后仍应立即回收并结为 exited，不卡死在 running。
    const marker = join(dir, 'inherited-late.txt')
    const childFile = join(dir, 'child.js')
    const launcherFile = join(dir, 'launcher.js')
    writeFileSync(childFile, `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'late'),1200);setTimeout(()=>process.exit(0),3000)\n`)
    writeFileSync(launcherFile, `const c=require('node:child_process').spawn(process.execPath,[${JSON.stringify(childFile)}],{stdio:'inherit'});c.unref()\n`)
    const inherited = await service.start({
      sessionId: 's-inherit',
      turnId: 't1',
      callId: 'inherit-1',
      command: `${q(process.execPath)} ${q(launcherFile)}`,
      cwd: dir,
      isAllowed: () => true
    })
    const inheritedOut = await service.readOutput({
      sessionId: 's-inherit',
      jobId: inherited.summary.jobId,
      waitMs: 5_000
    })
    expect(inheritedOut.result.status).toBe('exited')
    await new Promise((r) => setTimeout(r, 1_500))
    expect(existsSync(marker)).toBe(false)

    // 2. 已自然失败（exitCode=7）的作业收到迟到用户停止时，不得覆盖失败状态或原通知内容。
    const failing = await service.start({
      sessionId: 's-late-stop',
      turnId: 't2',
      callId: 'fail-7',
      command: `${q(process.execPath)} -e "process.exit(7)"`,
      cwd: dir,
      isAllowed: () => true
    })
    const failedOut = await service.readOutput({
      sessionId: 's-late-stop',
      jobId: failing.summary.jobId,
      waitMs: 5_000
    })
    expect(failedOut.result.status).toBe('failed')
    expect(failedOut.result.exitCode).toBe(7)
    const lateStop = await service.stop('s-late-stop', failing.summary.jobId, 'user')
    expect(lateStop.summary.status).toBe('failed')
    expect(lateStop.summary.exitCode).toBe(7)
    const notices = service.takeHostPrefix('s-late-stop')
    expect(notices).toHaveLength(1)
    expect(notices[0].text).toContain('exitCode=7')
    expect(notices[0].text).not.toContain('不要自动重启')
  }, 20_000)

  it('never executes a job stopped right after supervisor spawn before started event', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness()
    services.push(service)
    const marker = join(dir, 'stop-during-spawn.txt')
    const starting = service.start({
      sessionId: 's-spawn-stop',
      turnId: 't1',
      callId: 'spawn-stop',
      command: `sleep 0.55; printf late > ${q(marker)}`,
      cwd: dir,
      isAllowed: () => true
    })
    await Promise.resolve()
    const listed = service.list('s-spawn-stop')
    expect(listed).toHaveLength(1)
    const stopped = await service.stop('s-spawn-stop', listed[0].jobId, 'user')
    expect(stopped.summary.status).toBe('stopped')
    await expect(starting).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 900))
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  it('marks cleanup_failed with controlLost and retains quota when supervisor dies before started ack', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness({ busy: () => true })
    services.push(service)
    const starting = service.start({
      sessionId: 's-preack-loss',
      turnId: 't1',
      callId: 'preack-1',
      command: 'sleep 2',
      cwd: dir,
      isAllowed: () => true
    })
    // 等待 spawn 创建监督进程并写出启动帧，但在收到 started 确认前暂停控制流并强杀监督器。
    const internal = (service as unknown as {
      jobs: Map<string, { child?: ReturnType<typeof spawn>; supervisorStarted: boolean }>
    }).jobs
    let jobEntry: { child?: ReturnType<typeof spawn>; supervisorStarted: boolean } | undefined
    for (let i = 0; i < 100 && jobEntry?.child === undefined; i++) {
      jobEntry = internal.values().next().value
      if (jobEntry?.child === undefined) await new Promise((r) => setTimeout(r, 5))
    }
    expect(jobEntry?.child).toBeDefined()
    const ctrlStream = process.platform === 'win32'
      ? jobEntry!.child!.stdout
      : (jobEntry!.child!.stdio[3] as NodeJS.ReadableStream | null)
    ctrlStream?.pause()
    expect(jobEntry!.supervisorStarted).toBe(false)
    jobEntry!.child!.kill('SIGKILL')

    await expect(starting).rejects.toThrow(/可能已执行|可能仍在运行/)
    const preackList = service.list('s-preack-loss')
    expect(preackList).toHaveLength(1)
    const [summary] = preackList
    expect(summary.status).toBe('cleanup_failed')
    expect(summary.controlLost).toBe(true)
    await expect(starting).rejects.toThrow(summary.jobId)
    expect(service.hasActive('s-preack-loss')).toBe(true)
    await expect(service.stopParentForDelete('s-preack-loss')).rejects.toThrow(/清理失败/)
    ctrlStream?.resume()
  }, 15_000)

  it('reports controlLost once when running supervisor crashes and does not fake retry stops', async () => {
    const dir = makeTempDir()
    const pidFile = join(dir, 'mid-loss.pid')
    const { service, deliveries } = createServiceHarness({ busy: () => false, canAutoWake: () => true })
    services.push(service)
    // 使用有限时长命令（写下自身 PID 后自动退出），避免强杀监督器后在测试结束时残留无限存活进程。
    const childScript = `require('node:fs').writeFileSync(${JSON.stringify(pidFile.replaceAll('\\', '/'))},String(process.pid));setTimeout(()=>{},2200)`
    const started = await service.start({
      sessionId: 's-mid-loss',
      turnId: 't1',
      callId: 'mid-1',
      command: `${q(process.execPath)} -e ${q(childScript)}`,
      cwd: dir,
      isAllowed: () => true
    })
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(existsSync(pidFile)).toBe(true)
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    const jobId = started.summary.jobId
    const internal = (service as unknown as {
      jobs: Map<string, { child?: ReturnType<typeof spawn> }>
    }).jobs.get(jobId)
    expect(internal?.child).toBeDefined()
    internal!.child!.kill('SIGKILL')

    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && service.list('s-mid-loss')[0]?.status !== 'cleanup_failed') {
      await new Promise((r) => setTimeout(r, 25))
    }
    const midList = service.list('s-mid-loss')
    expect(midList).toHaveLength(1)
    const [afterLoss] = midList
    expect(afterLoss.status).toBe('cleanup_failed')
    expect(afterLoss.controlLost).toBe(true)
    expect(afterLoss.cleanupError).toContain('监督进程已失联')
    expect(service.hasActive('s-mid-loss')).toBe(true)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].jobIds).toEqual([jobId])
    expect(deliveries[0].text).toContain('失联')

    // 确认后不再重复投递；重复 stop 直接诚实返回 controlLost，不伪造重试。
    service.confirmDelivered('s-mid-loss', deliveries[0].jobIds)
    service.routeIdle('s-mid-loss')
    expect(deliveries).toHaveLength(1)
    const retry1 = await service.stop('s-mid-loss', jobId, 'user')
    const retry2 = await service.stop('s-mid-loss', jobId, 'user')
    expect(retry1.summary).toMatchObject({ status: 'cleanup_failed', controlLost: true })
    expect(retry2.summary).toMatchObject({ status: 'cleanup_failed', controlLost: true })
    await expect(service.stopParentForDelete('s-mid-loss')).rejects.toThrow(/清理失败/)

    // 确认有限时长受管子进程自行退出，不残留后台进程。
    const exitDeadline = Date.now() + 5_000
    while (Date.now() < exitDeadline && pidAlive(childPid)) {
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(pidAlive(childPid)).toBe(false)
  }, 20_000)

  it('supports long timeouts exceeding 32-bit timer limit and rejects invalid timeouts', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness()
    services.push(service)
    await expect(service.start({
      sessionId: 's-bad-timeout',
      turnId: 't1',
      callId: 'bad-0',
      command: 'echo hi',
      cwd: dir,
      timeoutSec: 0,
      isAllowed: () => true
    })).rejects.toThrow(/timeout/)
    await expect(service.start({
      sessionId: 's-bad-timeout',
      turnId: 't1',
      callId: 'bad-inf',
      command: 'echo hi',
      cwd: dir,
      timeoutSec: Number.POSITIVE_INFINITY,
      isAllowed: () => true
    })).rejects.toThrow(/timeout/)
    await expect(service.start({
      sessionId: 's-bad-timeout',
      turnId: 't1',
      callId: 'bad-overflow',
      command: 'echo hi',
      cwd: dir,
      timeoutSec: 1e16,
      isAllowed: () => true
    })).rejects.toThrow(/timeout/)
    expect(service.hasActive('s-bad-timeout')).toBe(false)

    const started = await service.start({
      sessionId: 's-long-timeout',
      turnId: 't1',
      callId: 'days-30',
      command: `${q(process.execPath)} -e "setTimeout(()=>console.log('LONG_TIMEOUT_OK'),350)"`,
      cwd: dir,
      timeoutSec: 2_592_000,
      isAllowed: () => true
    })
    const out = await service.readOutput({
      sessionId: 's-long-timeout',
      jobId: started.summary.jobId,
      waitMs: 5_000
    })
    expect(out.result.status).toBe('exited')
    expect(out.result.stopReason).toBeUndefined()
    expect(out.result.text).toContain('LONG_TIMEOUT_OK')
  }, 15_000)

  it('commits host prefix per message, retires settled jobs on root change, and scopes rewind by jobId/turnId', async () => {
    const dir = makeTempDir()
    const { service } = createServiceHarness({ busy: () => true })
    services.push(service)

    // 两阶段前缀提交：peek 不消费，逐条 confirm 后才消除。
    const stoppedJob = await service.start({
      sessionId: 's-prefix',
      turnId: 't1',
      callId: 'c-stop',
      command: `${q(process.execPath)} -e "setInterval(()=>{},1000)"`,
      cwd: dir,
      isAllowed: () => true
    })
    await service.stop('s-prefix', stoppedJob.summary.jobId, 'user')
    const failedJob = await service.start({
      sessionId: 's-prefix',
      turnId: 't1',
      callId: 'c-fail',
      command: `${q(process.execPath)} -e "process.exit(5)"`,
      cwd: dir,
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: 's-prefix', jobId: failedJob.summary.jobId, waitMs: 5_000 })

    const firstPeek = service.peekHostPrefix('s-prefix')
    expect(firstPeek.map((m) => m.kind)).toEqual(['user_stopped', 'event'])
    // 模拟未确认重试：两次 peek 返回同一批。
    expect(service.peekHostPrefix('s-prefix').map((m) => m.kind)).toEqual(['user_stopped', 'event'])
    // 只确认第一条后，第二条仍保留待送。
    service.confirmHostPrefix('s-prefix', firstPeek[0].jobIds, firstPeek[0].kind)
    const afterFirst = service.peekHostPrefix('s-prefix')
    expect(afterFirst.map((m) => m.kind)).toEqual(['event'])
    service.confirmHostPrefix('s-prefix', afterFirst[0].jobIds, afterFirst[0].kind)
    expect(service.peekHostPrefix('s-prefix')).toEqual([])

    // 同 callId 跨两轮回退时，按 removedShellJobIds / removedTurnIds 精确丢弃，不误删更早回合。
    const oldTurnJob = await service.start({
      sessionId: 's-rewind',
      turnId: 'turn-1',
      callId: 'shared-call',
      command: 'echo first',
      cwd: dir,
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: 's-rewind', jobId: oldTurnJob.summary.jobId, waitMs: 5_000 })
    const newTurnJob = await service.start({
      sessionId: 's-rewind',
      turnId: 'turn-2',
      callId: 'shared-call',
      command: 'echo second',
      cwd: dir,
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: 's-rewind', jobId: newTurnJob.summary.jobId, waitMs: 5_000 })
    service.onParentRewound('s-rewind', {
      removedCallIds: new Set(['shared-call']),
      retainedCallIds: new Set(['shared-call']),
      removedShellJobIds: new Set([newTurnJob.summary.jobId]),
      removedTurnIds: new Set(['turn-2'])
    })
    expect(service.list('s-rewind').map((j) => j.jobId)).toEqual([oldTurnJob.summary.jobId])

    // 项目换根退场旧作业，不影响其他会话。
    service.retireSession('s-rewind')
    expect(service.list('s-rewind')).toEqual([])
    expect(service.list('s-prefix')).toHaveLength(2)
  }, 20_000)
})
