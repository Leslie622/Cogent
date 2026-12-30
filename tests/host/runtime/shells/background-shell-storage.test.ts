/**
 * M2 后台 Shell 日志落盘、分页读取、重启对账、配额淘汰、损坏隔离与预览地址提取回归。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BackgroundShellService,
  SHELL_HOST_LOG_LIMIT,
  SHELL_LOG_MAX_BYTES,
  ShellStorage,
  extractLocalPreviewUrls
} from '../../../../src/host/runtime/shells'
import { ShellLogWriter } from '../../../../src/host/runtime/shells/storage'

function q(value: string): string {
  return "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
}

function qCode(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

const tempDirs: string[] = []
const services: BackgroundShellService[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const service of services.splice(0)) {
    await service.shutdown()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-shell-m2-'))
  tempDirs.push(dir)
  return dir
}

function createPersistentService(hostRoot: string, deliveries: string[] = []): BackgroundShellService {
  const defaultEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(process.platform === 'win32' && process.env.COGENT_RUNTIME_RESOURCES_DIR === undefined && existsSync(resolve('resources/runtime'))
      ? { COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime') }
      : {})
  })
  const service = new BackgroundShellService({
    parentState: () => 'active',
    parentBusy: () => false,
    canAutoWake: () => true,
    deliver: (_sid, _text, _origin, jobIds) => {
      deliveries.push(...jobIds)
      return 'started'
    },
    hostEnv: defaultEnv,
    hostRoot
  })
  services.push(service)
  return service
}

function createBusyService(hostRoot: string): BackgroundShellService {
  const defaultEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(process.platform === 'win32' && process.env.COGENT_RUNTIME_RESOURCES_DIR === undefined && existsSync(resolve('resources/runtime'))
      ? { COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime') }
      : {})
  })
  const service = new BackgroundShellService({
    parentState: () => 'active',
    parentBusy: () => true,
    deliver: () => 'busy',
    hostEnv: defaultEnv,
    hostRoot
  })
  services.push(service)
  return service
}

describe('Background Shell M2 persistence, paging, restart & retention', () => {
  it('extracts only safe local HTTP(S) preview URLs after stripping ANSI', () => {
    const sample = [
      '\u001b[32mLocal:\u001b[0m http://localhost:5173/app?foo=1#top',
      'Network: http://0.0.0.0:3000/health',
      'IPv6: https://[::1]:8443/status',
      'Loopback: http://127.0.0.1:5173/dup',
      'Dup: http://localhost:5173/again',
      'Creds: http://user:pass@127.0.0.1:9000/secret',
      'Remote: https://example.com:443/ignored',
      'Lan: http://192.168.1.5:8080/ignored',
      'OtherScheme: ftp://localhost:21/file'
    ].join('\n')
    expect(extractLocalPreviewUrls(sample)).toEqual([
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'https://[::1]:8443',
      'http://127.0.0.1:5173'
    ])
  })

  it('persists UTF-8 output, pages cleanly by offset, and falls back to file after restart without replaying notices', async () => {
    const hostRoot = makeTempDir()
    const cwd = makeTempDir()
    const first = createPersistentService(hostRoot)

    const payload = '第一行日志🚀\n'.repeat(20)
    const script = `process.stdout.write(${JSON.stringify(payload)});console.log('http://0.0.0.0:4173/ready')`
    const started = await first.start({
      sessionId: 'sess-utf8',
      turnId: 't1',
      callId: 'c1',
      command: `${q(process.execPath)} -e ${qCode(script)}`,
      cwd,
      isAllowed: () => true
    })
    const jobId = started.summary.jobId
    const liveRead = await first.readOutput({ sessionId: 'sess-utf8', jobId, waitMs: 5_000 })
    expect(liveRead.result.status).toBe('exited')
    expect(liveRead.result.source).toBe('memory')
    expect(liveRead.result.previewUrls).toEqual(['http://127.0.0.1:4173'])
    await first.shutdown()

    // 索引文件不包含通知队列字段。
    const indexPath = join(hostRoot, 'shells', 'v1', 'sess-utf8', 'index.json')
    const rawIndex = readFileSync(indexPath, 'utf8')
    expect(rawIndex).not.toContain('notificationState')
    expect(rawIndex).not.toContain('userStopNoticeSent')

    // 重启后回查：默认读回持久化文件尾部，按 offset 逐页读取绝不产生 U+FFFD。
    const deliveries: string[] = []
    const reloaded = createPersistentService(hostRoot, deliveries)
    const listed = reloaded.list('sess-utf8')
    expect(listed).toHaveLength(1)
    expect(listed[0].status).toBe('exited')
    expect(listed[0].logAvailable).toBe(true)
    expect(deliveries).toEqual([])

    const tail = await reloaded.readOutput({ sessionId: 'sess-utf8', jobId })
    expect(tail.result.source).toBe('file')
    expect(tail.result.text).toContain('第一行日志🚀')
    expect(tail.result.previewUrls).toEqual(['http://127.0.0.1:4173'])

    let offset = 0
    let reconstructed = ''
    for (let i = 0; i < 100; i++) {
      const page = await reloaded.readOutput({ sessionId: 'sess-utf8', jobId, offset, maxBytes: 17 })
      expect(page.result.source).toBe('file')
      expect(page.result.text).not.toContain('\uFFFD')
      reconstructed += page.result.text
      const nextOffset = page.result.nextOffset ?? offset
      if (nextOffset <= offset || nextOffset >= (page.result.logBytes ?? 0)) break
      offset = nextOffset
    }
    expect(reconstructed).toBe(payload + 'http://0.0.0.0:4173/ready\n')

    // 非法偏移必须显式拒绝。
    await expect(reloaded.readOutput({ sessionId: 'sess-utf8', jobId, offset: -1 })).rejects.toThrow(/offset/)
    await expect(reloaded.readOutput({ sessionId: 'sess-utf8', jobId, offset: 1.5 })).rejects.toThrow(/offset/)
  }, 20_000)

  it('caps persisted disk log at 16 MiB while continuing to drain stdout and keeping the latest memory tail', async () => {
    const hostRoot = makeTempDir()
    const cwd = makeTempDir()
    const service = createPersistentService(hostRoot)
    const total = SHELL_LOG_MAX_BYTES + 256 * 1024
    const started = await service.start({
      sessionId: 'sess-cap',
      turnId: 't1',
      callId: 'cap-1',
      command: `${q(process.execPath)} -e "const chunk=Buffer.alloc(65536,'A'); for(let i=0;i<${Math.floor(total / 65536)};i++) process.stdout.write(chunk); process.stdout.write('TAIL_MARKER')"`,
      cwd,
      isAllowed: () => true
    })
    const jobId = started.summary.jobId
    const out = await service.readOutput({ sessionId: 'sess-cap', jobId, waitMs: 15_000 })
    expect(out.result.status).toBe('exited')
    expect(out.result.text.endsWith('TAIL_MARKER')).toBe(true)
    await service.shutdown()

    // 等待落盘收口后检查磁盘文件上限不超过 16 MiB。
    const storage = new ShellStorage(hostRoot)
    const read = await storage.readLog('sess-cap', jobId, {
      offset: SHELL_LOG_MAX_BYTES - 10,
      maxBytes: 64,
      logTruncated: true,
      logAvailable: true
    })
    expect(read.logBytes).toBe(SHELL_LOG_MAX_BYTES)
    expect(read.text).toBe('AAAAAAAAAA')
    expect(read.logTruncated).toBe(true)
  }, 30_000)

  it('marks non-terminal persisted jobs as lost on restart, keeps corrupt index files intact, and rejects starting on save failure', async () => {
    const hostRoot = makeTempDir()
    const cwd = makeTempDir()
    const sessionDir = join(hostRoot, 'shells', 'v1', 'sess-restart')
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'job-running.log'), 'before-crash\n')
    writeFileSync(join(sessionDir, 'job-cleanup.log'), 'cleanup-pending\n')
    writeFileSync(join(sessionDir, 'index.json'), JSON.stringify({
      version: 1,
      jobs: [
        {
          jobId: 'job-running',
          sessionId: 'sess-restart',
          callId: 'c1',
          commandSummary: 'dev server',
          cwd,
          status: 'running',
          startedAt: 100,
          totalBytes: 13,
          truncated: false,
          logBytes: 13,
          logTruncated: false,
          logAvailable: true
        },
        {
          jobId: 'job-cleanup',
          sessionId: 'sess-restart',
          callId: 'c2',
          commandSummary: 'cleanup item',
          cwd,
          status: 'cleanup_failed',
          startedAt: 200,
          cleanupError: '失联',
          totalBytes: 16,
          truncated: false,
          logBytes: 16,
          logTruncated: false,
          logAvailable: true
        }
      ]
    }))

    // 损坏索引旁置且保留目录中未知 .log 文件。
    const corruptDir = join(hostRoot, 'shells', 'v1', 'sess-corrupt')
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, 'index.json'), '{broken json')
    writeFileSync(join(corruptDir, 'unknown.log'), 'keep me')

    const deliveries: string[] = []
    const service = createPersistentService(hostRoot, deliveries)
    const jobs = service.list('sess-restart')
    expect(jobs.map((j) => [j.jobId, j.status])).toEqual(
      expect.arrayContaining([['job-running', 'lost'], ['job-cleanup', 'lost']])
    )
    expect(service.hasActive('sess-restart')).toBe(false)
    expect(deliveries).toEqual([])
    const stopped = await service.stop('sess-restart', 'job-running', 'user')
    expect(stopped.summary.status).toBe('lost')
    const log = await service.readOutput({ sessionId: 'sess-restart', jobId: 'job-running' })
    expect(log.result.source).toBe('file')
    expect(log.result.text).toBe('before-crash\n')

    expect(existsSync(join(corruptDir, 'index.json.corrupt'))).toBe(true)
    expect(existsSync(join(corruptDir, 'unknown.log'))).toBe(true)

    // 启动前保存索引失败时必须拒绝启动且不占名额（用非法 sessionId 或文件阻塞目录模拟）。
    const blockerRoot = makeTempDir()
    mkdirSync(join(blockerRoot, 'shells', 'v1'), { recursive: true })
    writeFileSync(join(blockerRoot, 'shells', 'v1', 'sess-blocked'), 'file-not-dir')
    const blocked = createPersistentService(blockerRoot)
    await expect(blocked.start({
      sessionId: 'sess-blocked',
      turnId: 't1',
      callId: 'b1',
      command: 'echo should-not-run',
      cwd,
      isAllowed: () => true
    })).rejects.toThrow()
    expect(blocked.hasActive('sess-blocked')).toBe(false)
    expect(blocked.list('sess-blocked')).toEqual([])
  })

  it('retains at most 64 finished logs globally and skips invalid paths / symlinks', async () => {
    const hostRoot = makeTempDir()
    const storage = new ShellStorage(hostRoot)
    // 生成 4 个会话各 18 份终态日志（共 72 > 64）
    for (let s = 0; s < 4; s++) {
      const sid = `sess-${s}`
      const jobs = Array.from({ length: 18 }, (_, i) => {
        const jobId = `j-${s}-${i}`
        const dir = join(hostRoot, 'shells', 'v1', sid)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${jobId}.log`), `log-${s}-${i}`)
        return {
          jobId,
          sessionId: sid,
          callId: jobId,
          commandSummary: jobId,
          cwd: hostRoot,
          status: 'exited' as const,
          startedAt: s * 100 + i,
          endedAt: s * 100 + i + 1,
          totalBytes: 7,
          truncated: false,
          logBytes: 7,
          logTruncated: false,
          logAvailable: true
        }
      })
      storage.saveSession(sid, jobs)
    }

    const service = createPersistentService(hostRoot)
    const all = [0, 1, 2, 3].flatMap((s) => service.list(`sess-${s}`))
    const available = all.filter((j) => j.logAvailable === true)
    const cleaned = all.filter((j) => j.logAvailable === false)
    expect(available).toHaveLength(SHELL_HOST_LOG_LIMIT)
    expect(cleaned).toHaveLength(72 - SHELL_HOST_LOG_LIMIT)
    expect(cleaned[0].logError).toBe('日志已清理')

    // 非法 ID 路径穿越直接拒绝
    await expect(storage.readLog('../escape', 'job', { maxBytes: 16, logTruncated: false, logAvailable: true })).rejects.toThrow()
    // 符号链接防护（Windows 若无权限建 symlink 则跳过该断言）
    const linkTarget = join(makeTempDir(), 'outside.log')
    writeFileSync(linkTarget, 'secret')
    const linkPath = join(hostRoot, 'shells', 'v1', 'sess-0', 'link-job.log')
    let linked = false
    try {
      symlinkSync(linkTarget, linkPath)
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      const res = await storage.readLog('sess-0', 'link-job', { maxBytes: 16, logTruncated: false, logAvailable: true })
      expect(res.source).toBe('none')
      expect(res.logAvailable).toBe(false)
    }
  })

  it('creates missing hostRoot on first write and rejects symlink or junction parent directories (L3/L4/L5)', async () => {
    const missingRoot = join(makeTempDir(), 'not-yet-created', 'host')
    const freshService = createPersistentService(missingRoot)
    const started = await freshService.start({
      sessionId: 'sess-new',
      turnId: 't1',
      callId: 'c1',
      command: 'echo ready',
      cwd: missingRoot,
      isAllowed: () => true
    })
    const out = await freshService.readOutput({ sessionId: 'sess-new', jobId: started.summary.jobId, waitMs: 5_000 })
    expect(out.result.status).toBe('exited')
    expect(out.result.text).toContain('ready')

    // 符号链接 / Windows 目录联接父目录在读写清理入口一律拒绝。
    const sandbox = makeTempDir()
    const a = join(sandbox, 'a')
    const b = join(sandbox, 'b')
    mkdirSync(a, { recursive: true })
    mkdirSync(b, { recursive: true })
    let parentLinked = false
    try {
      symlinkSync(b, join(a, 'shells'), process.platform === 'win32' ? 'junction' : 'dir')
      parentLinked = true
    } catch {
      parentLinked = false
    }
    if (parentLinked) {
      expect(() => new ShellStorage(a).saveSession('empty', [])).toThrow(/符号链接/)
      expect(existsSync(join(b, 'v1', 'empty', 'index.json'))).toBe(false)
      expect(() => new ShellStorage(a).removeSessionDir('empty')).toThrow(/符号链接/)
    }

    const alt = join(sandbox, 'alt')
    mkdirSync(alt, { recursive: true })
    const storage = new ShellStorage(alt)
    storage.saveSession('one', [])
    const originalDir = join(alt, 'shells', 'v1', 'one')
    const fixtureDir = join(alt, 'fixture')
    mkdirSync(fixtureDir, { recursive: true })
    writeFileSync(join(fixtureDir, 'job.log'), 'fixture-only')
    rmSync(originalDir, { recursive: true, force: true })
    let sessionLinked = false
    try {
      symlinkSync(fixtureDir, originalDir, process.platform === 'win32' ? 'junction' : 'dir')
      sessionLinked = true
    } catch {
      sessionLinked = false
    }
    if (sessionLinked) {
      const res = await storage.readLog('one', 'job', { offset: 0, maxBytes: 32, logTruncated: false, logAvailable: true })
      expect(res.source).toBe('none')
      expect(res.logAvailable).toBe(false)
    }
  })

  it('reconciles 16 MiB capped non-terminal jobs as lost with preserved size and truncation warning (G2)', async () => {
    const hostRoot = makeTempDir()
    const sid = 'sess-cap-lost'
    const dir = join(hostRoot, 'shells', 'v1', sid)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'job-cap.log'), Buffer.alloc(SHELL_LOG_MAX_BYTES, 0x61))
    const storage = new ShellStorage(hostRoot)
    storage.saveSession(sid, [{
      jobId: 'job-cap',
      sessionId: sid,
      callId: 'c-cap',
      commandSummary: 'big output',
      cwd: hostRoot,
      status: 'running',
      startedAt: 1,
      totalBytes: 0,
      truncated: false,
      logBytes: 0,
      logTruncated: false,
      logAvailable: true
    }])

    const reloaded = createPersistentService(hostRoot)
    const job = reloaded.list(sid)[0]
    expect(job.status).toBe('lost')
    expect(job.logBytes).toBe(SHELL_LOG_MAX_BYTES)
    expect(job.totalBytes).toBeGreaterThanOrEqual(SHELL_LOG_MAX_BYTES)
    expect(job.logTruncated).toBe(true)
    const out = await reloaded.readOutput({ sessionId: sid, jobId: 'job-cap', maxBytes: 64 })
    expect(out.result.logTruncated).toBe(true)
    expect(out.result.totalBytes).toBeGreaterThanOrEqual(SHELL_LOG_MAX_BYTES)
    expect(out.result.logError).toContain('16 MiB')
  })

  it('keeps failure notice pending when an offset read returns running before exit completes (G3)', async () => {
    const hostRoot = makeTempDir()
    const service = createBusyService(hostRoot)
    const sid = 'sess-g3'
    const releaseFile = join(hostRoot, 'release')
    const started = await service.start({
      sessionId: sid,
      turnId: 't1',
      callId: 'c1',
      cwd: hostRoot,
      command: `printf START; for i in {1..100}; do if [ -f ${q(releaseFile)} ]; then break; fi; sleep 0.05; done; printf FINISH; exit 7`,
      isAllowed: () => true
    })
    const jobId = started.summary.jobId
    const logPath = join(hostRoot, 'shells', 'v1', sid, `${jobId}.log`)
    await vi.waitFor(() => expect(statSync(logPath).size).toBe(5), { timeout: 5_000 })

    let markRead!: () => void
    let unblockRead!: () => void
    const readReady = new Promise<void>((r) => { markRead = r })
    const releaseRead = new Promise<void>((r) => { unblockRead = r })
    const origReadLog = Object.getOwnPropertyDescriptor(ShellStorage.prototype, 'readLog')!.value as (
      this: ShellStorage,
      ...args: Parameters<ShellStorage['readLog']>
    ) => ReturnType<ShellStorage['readLog']>
    vi.spyOn(ShellStorage.prototype, 'readLog').mockImplementationOnce(async function (this: ShellStorage, ...args) {
      const res = await origReadLog.call(this, ...args)
      markRead()
      await releaseRead
      return res
    })

    const pending = service.readOutput({ sessionId: sid, jobId, offset: 0, forModel: true })
    await readReady
    writeFileSync(releaseFile, '')
    const waited = await service.readOutput({ sessionId: sid, jobId, waitMs: 6_000 })
    expect(waited.result.status).toBe('failed')
    expect(waited.result.exitCode).toBe(7)
    unblockRead()
    const returned = await pending
    expect(returned.result.status).toBe('running')
    expect(returned.deliveredJobIds).toEqual([])
    service.confirmDelivered(sid, returned.deliveredJobIds)
    expect(service.peekHostPrefix(sid)).toHaveLength(1)
  }, 15_000)

  it('waits for in-flight disk writes before finalizing exit or returning from shutdown (G4)', async () => {
    const hostRoot = makeTempDir()
    const service = createPersistentService(hostRoot)
    const sid = 'sess-g4'
    let markFlush!: () => void
    let unblockWrite!: () => void
    let markFlushDone!: () => void
    const flushReady = new Promise<void>((r) => { markFlush = r })
    const releaseWrite = new Promise<void>((r) => { unblockWrite = r })
    const flushDone = new Promise<void>((r) => { markFlushDone = r })
    const origOpen = Object.getOwnPropertyDescriptor(ShellStorage.prototype, 'openLogWriter')!.value as (
      this: ShellStorage,
      ...args: Parameters<ShellStorage['openLogWriter']>
    ) => ReturnType<ShellStorage['openLogWriter']>
    vi.spyOn(ShellStorage.prototype, 'openLogWriter').mockImplementationOnce(async function (this: ShellStorage, ...args) {
      const writer = await origOpen.call(this, ...args)
      const handle = (writer as unknown as { handle: { write: (...a: unknown[]) => Promise<unknown> } }).handle
      const origWrite = handle.write.bind(handle)
      vi.spyOn(handle, 'write').mockImplementationOnce(async (...wArgs: unknown[]) => {
        markFlush()
        await releaseWrite
        return origWrite(...wArgs)
      })
      const origClose = writer.flushAndClose.bind(writer)
      vi.spyOn(writer, 'flushAndClose').mockImplementation(async () => {
        try { return await origClose() } finally { markFlushDone() }
      })
      return writer
    })

    const started = await service.start({
      sessionId: sid,
      turnId: 't1',
      callId: 'c1',
      cwd: hostRoot,
      command: 'printf HELLO; sleep 0.1; exit 7',
      isAllowed: () => true
    })
    const jobId = started.summary.jobId
    const logPath = join(hostRoot, 'shells', 'v1', sid, `${jobId}.log`)
    await flushReady

    let shutdownReturned = false
    let shutdownPromise: Promise<void> | undefined
    try {
      const waited = await service.readOutput({ sessionId: sid, jobId, waitMs: 800 })
      shutdownPromise = service.shutdown().then(() => { shutdownReturned = true })
      await new Promise((r) => setTimeout(r, 60))
      expect(['failed', 'exited', 'stopped']).not.toContain(waited.result.status)
      expect(shutdownReturned).toBe(false)
    } finally {
      unblockWrite()
      await Promise.all([shutdownPromise, flushDone])
    }
    expect(readFileSync(logPath, 'utf8')).toBe('HELLO')
  }, 15_000)

  it('keeps evicted log indexed until active reader finishes so no orphan log remains (G5)', async () => {
    const hostRoot = makeTempDir()
    const sid = 'sess-g5'
    const dir = join(hostRoot, 'shells', 'v1', sid)
    mkdirSync(dir, { recursive: true })
    const storage = new ShellStorage(hostRoot)
    const jobs = Array.from({ length: 20 }, (_, i) => ({
      jobId: `j${i}`,
      sessionId: sid,
      callId: `c${i}`,
      commandSummary: 'echo xyz',
      cwd: hostRoot,
      status: 'exited' as const,
      startedAt: i,
      endedAt: i + 1,
      totalBytes: 3,
      truncated: false,
      logBytes: 3,
      logTruncated: false,
      logAvailable: true
    }))
    for (const job of jobs) writeFileSync(join(dir, `${job.jobId}.log`), 'xyz')
    storage.saveSession(sid, jobs)

    const service = createBusyService(hostRoot)
    const started = await service.start({
      sessionId: sid,
      turnId: 't1',
      callId: 'c-new',
      cwd: hostRoot,
      command: 'echo MORE',
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: sid, jobId: started.summary.jobId, waitMs: 5_000 })
    const activeRead = service.readOutput({ sessionId: sid, jobId: 'j0', offset: 0 })
    service.takeHostPrefix(sid)
    expect((await activeRead).result.text).toBe('xyz')
    await service.shutdown()

    const restarted = createBusyService(hostRoot)
    expect(restarted.list(sid)).toHaveLength(20)
    const logFiles = readdirSync(dir).filter((f) => f.endsWith('.log'))
    expect(logFiles).toHaveLength(20)
    const indexed = (JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { jobs: Array<{ jobId: string }> }).jobs
    const oldExists = existsSync(join(dir, 'j0.log'))
    expect(!oldExists || indexed.some((j) => j.jobId === 'j0')).toBe(true)
  }, 15_000)

  it('trims incomplete trailing UTF-8 bytes during active reads and at 16 MiB truncation cap (G6)', async () => {
    const hostRoot = makeTempDir()
    const storage = new ShellStorage(hostRoot)
    const sid = 'sess-g6'
    const w: ShellLogWriter = await storage.openLogWriter(sid, 'active-utf8')
    const buf = Buffer.from('1234中文END')
    w.append(buf.subarray(0, 5))
    await vi.waitFor(() => expect(w.writtenBytes).toBe(5), { timeout: 3_000 })
    const first = await storage.readLog(sid, 'active-utf8', { offset: 0, maxBytes: 12, logTruncated: false, logAvailable: true })
    w.append(buf.subarray(5))
    await w.flushAndClose()
    const next = await storage.readLog(sid, 'active-utf8', { offset: first.nextOffset, maxBytes: 12, logTruncated: false, logAvailable: true })
    expect(first.text).toBe('1234')
    expect(next.text).toBe('中文END')
    expect(first.text + next.text).toBe('1234中文END')

    // 16 MiB 截断边界正好切断多字节 UTF-8 字符时，不输出 U+FFFD 且分页可正常收口。
    const dir = join(hostRoot, 'shells', 'v1', sid)
    const capBuf = Buffer.alloc(SHELL_LOG_MAX_BYTES, 0x41)
    Buffer.from('中').copy(capBuf, SHELL_LOG_MAX_BYTES - 2, 0, 2)
    writeFileSync(join(dir, 'cap-utf8.log'), capBuf)
    const capPage = await storage.readLog(sid, 'cap-utf8', {
      offset: SHELL_LOG_MAX_BYTES - 4,
      maxBytes: 16,
      logTruncated: true,
      logAvailable: true,
      active: false
    })
    expect(capPage.text).toBe('AA')
    expect(capPage.text).not.toContain('\uFFFD')
    expect(capPage.nextOffset).toBe(SHELL_LOG_MAX_BYTES)
    const capTail = await storage.readLog(sid, 'cap-utf8', {
      maxBytes: 8,
      logTruncated: true,
      logAvailable: true,
      active: false
    })
    expect(capTail.text).toBe('AAAAAA')
    expect(capTail.text).not.toContain('\uFFFD')
  })

  it('redacts sensitive values including bare env names from persisted command summaries (G7/H2)', async () => {
    const hostRoot = makeTempDir()
    const service = createPersistentService(hostRoot)
    const sid = 'sess-g7'
    const token = 'SENTINEL_74_ENV_VALUE'
    const bareToken = 'SENTINEL_85_TOKEN'
    const barePass = 'SENTINEL_85_PASSWORD'
    const bareSecret = 'SENTINEL_85_SECRET'
    const cliSecret = 'SENTINEL_74_CLI_VALUE'
    const bearer = 'SENTINEL_74_BEARER_VALUE'
    const urlPass = 'SENTINEL_74_URL_PASS'
    const started = await service.start({
      sessionId: sid,
      turnId: 't1',
      callId: 'c1',
      cwd: hostRoot,
      command: `TOKEN=${bareToken} PASSWORD=${barePass} SECRET=${bareSecret} API_TOKEN=${token} true --secret=${cliSecret} "Authorization: Bearer ${bearer}" https://user:${urlPass}@example.com/a?token=${token}`,
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: sid, jobId: started.summary.jobId, waitMs: 4_000 })
    const rawIndex = readFileSync(join(hostRoot, 'shells', 'v1', sid, 'index.json'), 'utf8')
    await service.shutdown()
    const reloaded = createPersistentService(hostRoot)
    const restoredSummary = reloaded.list(sid)[0].commandSummary
    for (const secret of [token, bareToken, barePass, bareSecret, cliSecret, bearer, urlPass]) {
      expect(rawIndex).not.toContain(secret)
      expect(restoredSummary).not.toContain(secret)
    }
    expect(restoredSummary).toContain('[REDACTED]')
  })

  it('propagates delete directory failures so cleanupPending can retry (L2)', async () => {
    const hostRoot = makeTempDir()
    const service = createPersistentService(hostRoot)
    const sid = 'sess-l2'
    const started = await service.start({
      sessionId: sid,
      turnId: 't1',
      callId: 'c1',
      cwd: hostRoot,
      command: 'echo keep-me',
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: sid, jobId: started.summary.jobId, waitMs: 4_000 })
    const sessionDir = join(hostRoot, 'shells', 'v1', sid)
    if (process.platform === 'win32') {
      const err = Object.assign(new Error('EACCES mock'), { code: 'EACCES' })
      vi.spyOn(ShellStorage.prototype, 'removeSessionDir').mockImplementationOnce(() => { throw err })
      await expect(service.stopParentForDelete(sid)).rejects.toThrow(/EACCES/)
      expect(service.list(sid)).toHaveLength(1)
    } else {
      chmodSync(sessionDir, 0o500)
      let rejected = false
      try {
        await service.stopParentForDelete(sid)
      } catch {
        rejected = true
      } finally {
        chmodSync(sessionDir, 0o700)
      }
      expect(rejected).toBe(true)
      expect(existsSync(join(sessionDir, `${started.summary.jobId}.log`))).toBe(true)
      expect(service.list(sid)).toHaveLength(1)
    }
  })

  it('prevents retired or rewound logs from resurrecting after index/log lock or 0500 failure (H1)', async () => {
    const hostRoot = makeTempDir()
    const seedJob = async (sid: string, tag: string) => {
      const init = createBusyService(hostRoot)
      const started = await init.start({
        sessionId: sid,
        turnId: `t-${tag}`,
        callId: `c-${tag}`,
        cwd: hostRoot,
        command: `printf OLD_${tag}`,
        isAllowed: () => true
      })
      await init.readOutput({ sessionId: sid, jobId: started.summary.jobId, waitMs: 5_000 })
      await init.shutdown()
      return started.summary.jobId
    }

    const scenarios: Array<{ enabled: boolean; op: 'retire' | 'rewind' }> = [
      { enabled: true, op: 'retire' },
      { enabled: true, op: 'rewind' },
      { enabled: false, op: 'retire' },
      { enabled: false, op: 'rewind' }
    ]
    for (const { enabled, op } of scenarios) {
      const sid = `${op}-${enabled ? 'on' : 'off'}`
      const jobId = await seedJob(sid, sid)
      const dir = join(hostRoot, 'shells', 'v1', sid)
      const target = { removedCallIds: new Set([`c-${sid}`]), removedShellJobIds: new Set([jobId]), removedTurnIds: new Set([`t-${sid}`]) }
      const svc = enabled ? createBusyService(hostRoot) : undefined
      const storage = svc === undefined ? new ShellStorage(hostRoot) : undefined
      if (process.platform === 'win32') {
        const saveSpy = vi.spyOn(ShellStorage.prototype, 'saveSession').mockImplementationOnce(() => {
          throw Object.assign(new Error('EPERM mock'), { code: 'EPERM' })
        })
        const rmSpy = vi.spyOn(ShellStorage.prototype, 'removeLogFile').mockReturnValueOnce(false)
        const dirSpy = vi.spyOn(ShellStorage.prototype, 'removeSessionDir').mockImplementationOnce(() => {
          throw Object.assign(new Error('EBUSY mock'), { code: 'EBUSY' })
        })
        if (op === 'retire') {
          if (svc !== undefined) svc.retireSession(sid)
          else storage!.retireSession(sid)
        } else {
          if (svc !== undefined) svc.onParentRewound(sid, target)
          else storage!.rewindSession(sid, target)
        }
        saveSpy.mockRestore()
        rmSpy.mockRestore()
        dirSpy.mockRestore()
      } else {
        chmodSync(dir, 0o500)
        try {
          if (op === 'retire') {
            if (svc !== undefined) svc.retireSession(sid)
            else storage!.retireSession(sid)
          } else {
            if (svc !== undefined) svc.onParentRewound(sid, target)
            else storage!.rewindSession(sid, target)
          }
        } finally {
          chmodSync(dir, 0o700)
        }
      }
      if (svc !== undefined) await svc.shutdown()
      const reloaded = createBusyService(hostRoot)
      expect(reloaded.list(sid)).toEqual([])
      await expect(reloaded.readOutput({ sessionId: sid, jobId, offset: 0 })).rejects.toThrow()
      expect(existsSync(join(dir, `${jobId}.log`))).toBe(false)
      await reloaded.shutdown()
    }
    expect(existsSync(join(hostRoot, 'shells', 'v1', 'pending-cleanup.json'))).toBe(false)
  })

  it.each(['user', 'shutdown', 'none'] as const)('preserves confirmed failure exit 7 if %s occurs during slow flush (H3)', async (which) => {
    const hostRoot = makeTempDir()
    const service = createBusyService(hostRoot)
    const sid = `sess-h3-${which}`
    let markFlush!: () => void
    let unblock!: () => void
    const flushStarted = new Promise<void>((r) => { markFlush = r })
    const release = new Promise<void>((r) => { unblock = r })
    const origFlush = Object.getOwnPropertyDescriptor(ShellLogWriter.prototype, 'flushAndClose')!.value as (
      this: ShellLogWriter
    ) => ReturnType<ShellLogWriter['flushAndClose']>
    vi.spyOn(ShellLogWriter.prototype, 'flushAndClose').mockImplementationOnce(async function (this: ShellLogWriter) {
      markFlush()
      await release
      return origFlush.call(this)
    })

    const started = await service.start({
      sessionId: sid,
      turnId: 't1',
      callId: 'c1',
      cwd: hostRoot,
      command: 'printf FAILURE; exit 7',
      isAllowed: () => true
    })
    const jobId = started.summary.jobId
    let action: Promise<unknown> | undefined
    try {
      await flushStarted
      const internal = (service as unknown as { jobs: Map<string, { child?: { exitCode: number | null }; naturalExitCode?: number | null; cleanupConfirmed: boolean }> }).jobs.get(jobId)!
      await vi.waitFor(() => expect(internal.child?.exitCode).not.toBeNull(), { timeout: 3_500 })
      expect(internal.naturalExitCode).toBe(7)
      expect(internal.cleanupConfirmed).toBe(true)
      if (which === 'shutdown') action = service.shutdown()
      if (which === 'user') action = service.stop(sid, jobId, 'user')
    } finally {
      unblock()
    }
    await action
    const { result } = await service.readOutput({ sessionId: sid, jobId, waitMs: 4_000 })
    const recorded = (JSON.parse(readFileSync(join(hostRoot, 'shells', 'v1', sid, 'index.json'), 'utf8')) as { jobs: Array<{ status: string }> }).jobs[0]
    expect(result.status).toBe('failed')
    expect(result.exitCode).toBe(7)
    expect(recorded.status).toBe('failed')
    if (which === 'shutdown') expect(service.peekHostPrefix(sid)).toEqual([])
    else expect(service.peekHostPrefix(sid).map((m) => m.kind)).toEqual(['event'])
  }, 15_000)

  it('excludes rewound records from terminal history pruning so valid jobs keep their slots (H4)', async () => {
    const hostRoot = makeTempDir()
    const sid = 'sess-h4'
    const dir = join(hostRoot, 'shells', 'v1', sid)
    mkdirSync(dir, { recursive: true })
    const storage = new ShellStorage(hostRoot)
    const jobs = Array.from({ length: 20 }, (_, i) => ({
      jobId: `job${i}`,
      sessionId: sid,
      callId: `old${i}`,
      turnId: `oldturn${i}`,
      commandSummary: 'echo yes',
      cwd: hostRoot,
      status: 'exited' as const,
      startedAt: 100 + i,
      endedAt: 101 + i,
      totalBytes: 3,
      truncated: false,
      logBytes: 3,
      logTruncated: false,
      logAvailable: true
    }))
    storage.saveSession(sid, jobs)
    for (const job of jobs) writeFileSync(join(dir, `${job.jobId}.log`), 'yes')

    const service = createBusyService(hostRoot)
    expect(service.list(sid)).toHaveLength(20)
    service.onParentRewound(sid, { removedShellJobIds: new Set(['job19']), removedCallIds: new Set(['old19']) })
    expect(service.list(sid)).toHaveLength(19)
    const started = await service.start({
      sessionId: sid,
      turnId: 't-new',
      callId: 'c-new',
      cwd: hostRoot,
      command: 'echo NEW_JOB',
      isAllowed: () => true
    })
    await service.readOutput({ sessionId: sid, jobId: started.summary.jobId, waitMs: 5_000 })
    service.takeHostPrefix(sid)
    expect(service.list(sid)).toHaveLength(20)
    expect(existsSync(join(dir, 'job0.log'))).toBe(true)
    expect(existsSync(join(dir, 'job19.log'))).toBe(false)
    const onDisk = (JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { jobs: unknown[] }).jobs.length
    expect(onDisk).toBe(20)
  })

  it('retains pending revocations when session dir/index cannot be inspected and pauses history when ledger is unreadable (J1/J2)', async () => {
    const hostRoot = makeTempDir()
    const seed = (sid: string, body: string) => {
      const id = `${sid}-job`
      const dir = join(hostRoot, 'shells', 'v1', sid)
      new ShellStorage(hostRoot).saveSession(sid, [{
        jobId: id,
        sessionId: sid,
        turnId: 'before',
        callId: 'c-before',
        commandSummary: 'printf example',
        cwd: hostRoot,
        status: 'exited',
        startedAt: Date.now() - 10_000,
        endedAt: Date.now() - 9_999,
        totalBytes: body.length,
        truncated: false,
        logBytes: body.length,
        logTruncated: false,
        logAvailable: true
      }])
      writeFileSync(join(dir, `${id}.log`), body)
      return id
    }

    // J1: 索引不可查（Linux 用 0000 目录，跨平台同时用非常规 index.json 目录）时不得丢弃撤销依据。
    const sid = 'sess-j1'
    const oldId = seed(sid, 'PREVIOUS')
    const controlId = seed('sess-j1-ctrl', 'RETAINED')
    const sidDir = join(hostRoot, 'shells', 'v1', sid)
    const indexPath = join(sidDir, 'index.json')
    const ledgerPath = join(hostRoot, 'shells', 'v1', 'pending-cleanup.json')
    const target = { removedCallIds: new Set(['c-before']), removedTurnIds: new Set(['before']), removedShellJobIds: new Set([oldId]) }

    const savedIndex = readFileSync(indexPath, 'utf8')
    rmSync(indexPath, { force: true })
    mkdirSync(indexPath)
    new ShellStorage(hostRoot).rewindSession(sid, target)
    expect(existsSync(ledgerPath)).toBe(true)

    // 不可查期间重启：不得提前删除 pending-cleanup.json。
    const mid = createBusyService(hostRoot)
    expect(existsSync(ledgerPath)).toBe(true)
    expect(mid.list(sid)).toEqual([])
    await mid.shutdown()

    // J2: 待清理账本自身不可读时暂停恢复历史，保留原有索引与账本，并拒绝提交新的换根/回退准备。
    const savedLedger = readFileSync(ledgerPath, 'utf8')
    rmSync(ledgerPath, { force: true })
    mkdirSync(ledgerPath)
    const paused = new ShellStorage(hostRoot).loadAll()
    expect(paused.historyPaused).toBe(true)
    expect(paused.jobs).toEqual([])
    const pausedSvc = createBusyService(hostRoot)
    expect(pausedSvc.list('sess-j1-ctrl')).toEqual([])
    expect(() => pausedSvc.prepareRetire('sess-j1-ctrl')).toThrow(/待清理账本/)
    expect(() => pausedSvc.prepareRewind('sess-j1-ctrl', target)).toThrow(/待清理账本/)
    await pausedSvc.shutdown()

    // 恢复账本与索引后再次重启：已撤销旧作业彻底清除且账本归零，无关会话完好保留。
    rmSync(ledgerPath, { recursive: true, force: true })
    writeFileSync(ledgerPath, savedLedger)
    rmSync(indexPath, { recursive: true, force: true })
    writeFileSync(indexPath, savedIndex)
    const restored = createBusyService(hostRoot)
    expect(restored.list(sid)).toEqual([])
    await expect(restored.readOutput({ sessionId: sid, jobId: oldId, offset: 0 })).rejects.toThrow()
    expect(existsSync(join(sidDir, `${oldId}.log`))).toBe(false)
    expect(existsSync(ledgerPath)).toBe(false)
    const kept = await restored.readOutput({ sessionId: 'sess-j1-ctrl', jobId: controlId, offset: 0 })
    expect(kept.result.text).toBe('RETAINED')
    await restored.shutdown()
  })

  it('keeps corrupt pending-cleanup ledger intact across repeated restarts so revoked logs never resurrect (K1)', async () => {
    const hostRoot = makeTempDir()
    const sid = 'sess-k1'
    const jobId = 'job-k1'
    const storage = new ShellStorage(hostRoot)
    storage.saveSession(sid, [{
      jobId,
      sessionId: sid,
      turnId: 't1',
      callId: 'c1',
      commandSummary: 'printf test',
      cwd: hostRoot,
      status: 'exited',
      exitCode: 0,
      startedAt: 1,
      endedAt: 2,
      totalBytes: 4,
      truncated: false,
      logBytes: 4,
      logTruncated: false,
      logAvailable: true
    }])
    writeFileSync(join(storage.rootDir, sid, `${jobId}.log`), 'test')
    storage.prepareRetire(sid)
    const ledgerPath = join(storage.rootDir, 'pending-cleanup.json')
    writeFileSync(ledgerPath, '{"version":1,')

    for (let i = 0; i < 2; i++) {
      const svc = createBusyService(hostRoot)
      expect(svc.list(sid)).toEqual([])
      await expect(svc.readOutput({ sessionId: sid, jobId, offset: 0 })).rejects.toThrow()
      expect(existsSync(ledgerPath)).toBe(true)
      expect(existsSync(`${ledgerPath}.corrupt`)).toBe(true)
      await svc.shutdown()
    }
    const corruptCopies = readdirSync(storage.rootDir).filter((name) => name.startsWith('pending-cleanup.json.corrupt'))
    expect(corruptCopies).toEqual(['pending-cleanup.json.corrupt'])
  })
})
