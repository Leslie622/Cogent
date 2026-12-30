/**
 * Cogent 唯一无头评测入口：
 * - 从空环境按平台允许列表构造环境变量，绝不透传 process.env；
 * - 凭据仅经一次性 stdio initialize/credentials.set 注入内存，不落命令行参数、环境变量或磁盘；
 * - 先监听事件再提交；处理 ask_user（含连续跳过上限）、secret.requested（立即 decline）、
 *   plan.requested（预授权写组放行退出只读锁）、approval.request、mcp.elicitation.request；
 * - autoTitle=false 时写读校验；autoTitle=true 时关停前轮询 inspect.entries 等 title.finished；
 * - 从原始 pi JSONL（主会话 + 子会话）提取计量真源与 autoContinueCount；
 * - 标准输出仅输出脱敏摘要 JSON，不透出原始管道或宿主环境变量。
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { scanCogentRawJsonl } from './billing.js'
import { buildAllowlistEnv, createIsolatedPaths, findLeakedMarkers } from './env-isolation.js'
import type {
  InteractionRecord,
  RunCompletionRecord,
  RunnerOutputSummary,
  ShellEventRecord,
  TitleTraceSummary,
  TrialEvidence,
  TrialRunStatus,
  TrialSpec,
} from './types.js'

interface RpcEventFrame {
  method: string
  params: Record<string, unknown>
}

interface RpcResponse<T = Record<string, unknown>> {
  result?: T
  error?: { code: number; message: string }
}

interface PendingRpc {
  resolve: (value: RpcResponse) => void
  reject: (err: Error) => void
}

interface InspectEntrySummary {
  seq: number
  kind: string
  summary?: string
  [key: string]: unknown
}

const TERMINAL_SUBAGENT_STATUSES = new Set(['completed', 'failed', 'interrupted', 'max_turns', 'lost'])
const ACTIVE_SHELL_STATUSES = new Set(['starting', 'running', 'stopping', 'cleanup_failed'])

function defaultRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '..', '..')
}

function defaultNodeBin(repoRoot: string): string {
  const winBundled = join(repoRoot, 'resources', 'runtime', 'node', 'win32-x64', 'node.exe')
  const linuxBundled = join(repoRoot, 'resources', 'runtime', 'node', 'linux-x64', 'bin', 'node')
  if (process.platform === 'win32' && existsSync(winBundled)) return winBundled
  if (process.platform === 'linux' && existsSync(linuxBundled)) return linuxBundled
  return process.execPath
}

function removeDirWithRetry(dir: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= 10 || (error as NodeJS.ErrnoException).code !== 'EBUSY') return
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}

class HostStdioClient {
  readonly events: RpcEventFrame[] = []
  readonly stderrLines: string[] = []
  private readonly pending = new Map<number, PendingRpc>()
  private readonly listeners = new Set<(frame: RpcEventFrame) => void>()
  private readonly closed: Promise<void>
  private nextId = 1
  private stopped: Promise<void> | undefined
  private failure: Error | undefined

  constructor(private readonly proc: ChildProcessByStdio<Writable, Readable, Readable>) {
    let stdoutBuf = ''
    let stderrBuf = ''

    this.closed = new Promise<void>((resolveClosed) => {
      proc.once('close', (code, signal) => {
        this.fail(`Host 进程已退出（${signal ?? code}）`)
        resolveClosed()
      })
    })
    proc.on('error', (err) => this.fail(`Host 进程错误: ${err.message}`))
    proc.stdin.on('error', (err) => this.fail(`Host stdin 错误: ${err.message}`))
    proc.stdout.on('error', (err) => this.fail(`Host stdout 错误: ${err.message}`))
    proc.stderr.on('error', (err) => this.fail(`Host stderr 错误: ${err.message}`))

    proc.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderrBuf += chunk
      let nl: number
      while ((nl = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, nl).trimEnd()
        stderrBuf = stderrBuf.slice(nl + 1)
        if (line) this.stderrLines.push(line)
      }
    })
    proc.stderr.on('end', () => {
      const rest = stderrBuf.trimEnd()
      if (rest) this.stderrLines.push(rest)
    })

    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.failure !== undefined) return
      stdoutBuf += chunk
      let nl: number
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (!line) continue
        let frame: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } }
        try {
          frame = JSON.parse(line) as typeof frame
        } catch {
          this.fail(`Host stdout 无效 JSON: ${line.slice(0, 120)}`)
          return
        }
        if (frame.method !== undefined && frame.id === undefined) {
          const ev: RpcEventFrame = { method: frame.method, params: frame.params ?? {} }
          this.events.push(ev)
          for (const listener of this.listeners) listener(ev)
        } else if (frame.id !== undefined) {
          this.pending.get(frame.id)?.resolve({
            ...(frame.result !== undefined ? { result: frame.result as Record<string, unknown> } : {}),
            ...(frame.error !== undefined ? { error: frame.error } : {}),
          })
        }
      }
    })
  }

  onEvent(listener: (frame: RpcEventFrame) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  send<T = Record<string, unknown>>(method: string, params?: unknown, timeoutMs = 20_000): Promise<RpcResponse<T>> {
    return new Promise((resolveRpc, rejectRpc) => {
      if (this.failure !== undefined) { rejectRpc(this.failure); return }
      if (this.stopped !== undefined) { rejectRpc(new Error('Host 正在关闭')); return }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectRpc(new Error(`RPC 超时: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer)
          this.pending.delete(id)
          resolveRpc(res as RpcResponse<T>)
        },
        reject: (err) => {
          clearTimeout(timer)
          this.pending.delete(id)
          rejectRpc(err)
        },
      })
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n'
      this.proc.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          rejectRpc(err)
        }
      })
    })
  }

  stop(graceMs = 3_000): Promise<void> {
    if (this.stopped !== undefined) return this.stopped
    this.stopped = (async () => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        await this.closed
        return
      }
      const force = setTimeout(() => this.proc.kill('SIGKILL'), graceMs)
      this.proc.stdin.end()
      try {
        await this.closed
      } finally {
        clearTimeout(force)
      }
    })()
    return this.stopped
  }

  private fail(reason: string): void {
    if (this.failure !== undefined) return
    this.failure = new Error(reason)
    for (const p of this.pending.values()) p.reject(this.failure)
    this.pending.clear()
  }
}

async function pollTitleFinished(
  client: HostStdioClient,
  sessionId: string,
  timeoutMs: number,
): Promise<{ status: TitleTraceSummary['status']; waitedMs: number }> {
  const started = Date.now()
  let sawStart = false
  while (Date.now() - started < timeoutMs) {
    const res = await client.send<{ entries?: InspectEntrySummary[] }>('inspect.entries', { sessionId }, 5_000)
    const entries = res.result?.entries ?? []
    const finished = entries.findLast((e) => e.kind === 'title.finished')
    if (finished !== undefined) {
      const sum = String(finished.summary ?? '')
      if (sum.includes('失败')) return { status: 'failed', waitedMs: Date.now() - started }
      if (sum.includes('取消')) return { status: 'cancelled', waitedMs: Date.now() - started }
      return { status: 'completed', waitedMs: Date.now() - started }
    }
    if (entries.some((e) => e.kind === 'title.started')) {
      sawStart = true
    } else if (Date.now() - started > 400 && !sawStart) {
      return { status: 'not_triggered', waitedMs: Date.now() - started }
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  return { status: 'unconfirmed', waitedMs: Date.now() - started }
}

export async function runCogentTrial(spec: TrialSpec): Promise<TrialEvidence> {
  const prepStart = Date.now()
  const repoRoot = defaultRepoRoot()
  const hostEntry = spec.hostEntryPath ?? join(repoRoot, 'out', 'main', 'host.js')
  if (!existsSync(hostEntry)) {
    throw new Error(`找不到 Host 构建产物: ${hostEntry}，请先执行 npm run build`)
  }

  const paths = createIsolatedPaths('cogent-eval-', spec.workspaceDir, spec.artifactDir)
  const env = buildAllowlistEnv({
    paths,
    offline: spec.policy.offline,
    backgroundShell: spec.policy.backgroundShell,
    bundledResources: spec.bundledResources,
  })
  const nodeBin = spec.nodeBinPath ?? defaultNodeBin(repoRoot)

  const missingReasons: string[] = []
  const interactions: InteractionRecord[] = []
  const shellEvents: ShellEventRecord[] = []
  const shellJobs = new Map<string, { jobId: string; status: string; commandSummary: string; exitCode?: number | null; stopReason?: string }>()
  let shellJobsFinal: TrialEvidence['shellJobsFinal']
  const runCompletions: RunCompletionRecord[] = []
  const handledRequests = new Set<string>()
  const questionQueue = [...(spec.policy.questionAnswers ?? [])]
  let consecutiveSkips = 0
  let planModeEntered = false
  let planText: string | null = null
  let activeSubagents = 0
  let inFlightRun = false
  let lastRunCompletedAt = 0
  let lastShellEventAt = 0
  let followupFailureStatus: TrialRunStatus | undefined
  let runStatus: TrialRunStatus = 'completed'
  let stopReason: string | null = null
  let finalText = ''
  let elapsedMs: number | null = null
  let elapsedIsLowerBound = false
  let titleTrace: TitleTraceSummary = {
    enabled: spec.policy.autoTitle,
    status: spec.policy.autoTitle ? 'unconfirmed' : 'disabled',
    waitedMs: 0,
  }
  let subagentsSettled = true
  let cleanupMs = 0
  let productExecuted = false
  let sessionId = ''
  let taskStartedAt = 0

  const proc = spawn(nodeBin, [hostEntry], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const client = new HostStdioClient(proc)

  let resolveTerminal: ((status: TrialRunStatus) => void) | undefined
  const terminalPromise = new Promise<TrialRunStatus>((res) => {
    resolveTerminal = res
  })
  let terminalDone = false
  const finishRun = (status: TrialRunStatus): void => {
    if (terminalDone) return
    terminalDone = true
    resolveTerminal?.(status)
  }

  const safeRespond = (method: string, params: Record<string, unknown>): void => {
    void client.send(method, params, 5_000).catch((err: unknown) => {
      missingReasons.push(`回填 ${method} 失败: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const unsubscribe = client.onEvent((ev) => {
    const p = ev.params
    const evSessionId = typeof p.sessionId === 'string' ? p.sessionId : ''
    const requestId = typeof p.requestId === 'string' ? p.requestId : ''
    const key = `${ev.method}:${evSessionId}:${requestId}`

    if (ev.method === 'subagents.updated' && evSessionId === sessionId) {
      const list = Array.isArray(p.subagents) ? p.subagents : []
      activeSubagents = list.filter((s) => {
        const status = typeof s === 'object' && s !== null && 'status' in s ? String((s as { status?: unknown }).status) : ''
        return !TERMINAL_SUBAGENT_STATUSES.has(status)
      }).length
      return
    }

    if (ev.method === 'question.asked' && requestId.length > 0) {
      if (handledRequests.has(key)) return
      handledRequests.add(key)
      const questions = Array.isArray(p.questions) ? p.questions : []
      const preset = questionQueue.shift()
      if (preset !== undefined) {
        consecutiveSkips = 0
        interactions.push({
          kind: 'question',
          sessionId: evSessionId,
          requestId,
          decision: 'preset_answer',
          skipped: false,
          atMs: Date.now() - taskStartedAt,
        })
        safeRespond('question.respond', { requestId, answers: preset })
      } else {
        consecutiveSkips += 1
        interactions.push({
          kind: 'question',
          sessionId: evSessionId,
          requestId,
          decision: 'skipped',
          skipped: true,
          atMs: Date.now() - taskStartedAt,
        })
        if (consecutiveSkips > spec.policy.askSkipLimit) {
          missingReasons.push(`连续跳过提问超过上限 (${spec.policy.askSkipLimit})`)
          safeRespond('agent.abort', { sessionId: sessionId || evSessionId })
          finishRun('ask_skip_limit')
          return
        }
        safeRespond('question.respond', { requestId, answers: questions.map(() => '') })
      }
      return
    }

    if (ev.method === 'secret.requested' && requestId.length > 0) {
      if (handledRequests.has(key)) return
      handledRequests.add(key)
      interactions.push({
        kind: 'secret',
        sessionId: evSessionId,
        requestId,
        decision: 'decline',
        atMs: Date.now() - taskStartedAt,
      })
      safeRespond('secret.respond', { requestId, action: 'decline' })
      return
    }

    if (ev.method === 'plan.requested' && requestId.length > 0) {
      if (handledRequests.has(key)) return
      handledRequests.add(key)
      planModeEntered = true
      planText = typeof p.plan === 'string' ? p.plan : ''
      const approve = spec.policy.allowWrite
      interactions.push({
        kind: 'plan',
        sessionId: evSessionId,
        requestId,
        decision: approve ? 'approved' : 'declined',
        planText,
        atMs: Date.now() - taskStartedAt,
      })
      safeRespond('plan.respond', {
        requestId,
        approved: approve,
        ...(approve ? {} : { message: '当前任务为只读/受限模式，不允许退出计划模式写入' }),
      })
      return
    }

    if (ev.method === 'approval.request' && requestId.length > 0) {
      if (handledRequests.has(key)) return
      handledRequests.add(key)
      const outsideRoots = p.outsideRoots === true
      const approve = spec.policy.allowWrite && !outsideRoots
      interactions.push({
        kind: 'approval',
        sessionId: evSessionId,
        requestId,
        decision: approve ? 'approved' : 'denied',
        atMs: Date.now() - taskStartedAt,
      })
      safeRespond('approval.respond', {
        requestId,
        approved: approve,
        ...(approve ? {} : { message: '超出预授权范围，拒绝执行' }),
      })
      return
    }

    if (ev.method === 'mcp.elicitation.request' && requestId.length > 0) {
      if (handledRequests.has(key)) return
      handledRequests.add(key)
      interactions.push({
        kind: 'mcp_elicitation',
        sessionId: evSessionId,
        requestId,
        decision: 'decline',
        atMs: Date.now() - taskStartedAt,
      })
      safeRespond('mcp.elicitation.respond', { requestId, action: 'decline' })
      return
    }

    if (ev.method === 'shell.updated' && evSessionId === sessionId) {
      const job = p.job as { jobId?: unknown; status?: unknown; commandSummary?: unknown; exitCode?: unknown; stopReason?: unknown } | undefined
      if (job !== undefined && typeof job.jobId === 'string' && typeof job.status === 'string') {
        const entry = {
          jobId: job.jobId,
          status: job.status,
          commandSummary: typeof job.commandSummary === 'string' ? job.commandSummary : '',
          ...(job.exitCode === null || typeof job.exitCode === 'number' ? { exitCode: job.exitCode } : {}),
          ...(typeof job.stopReason === 'string' ? { stopReason: job.stopReason } : {}),
        }
        shellJobs.set(job.jobId, entry)
        shellEvents.push({ ...entry, atMs: Date.now() - taskStartedAt })
        lastShellEventAt = Date.now()
      }
      return
    }

    if (ev.method === 'run.started' && evSessionId === sessionId) {
      inFlightRun = true
      return
    }

    if (ev.method === 'run.completed' && evSessionId === sessionId) {
      inFlightRun = false
      lastRunCompletedAt = Date.now()
      stopReason = typeof p.stopReason === 'string' ? p.stopReason : 'stop'
      let originKind: string | undefined
      const msg = p.message as { content?: unknown; origin?: { kind?: unknown } } | undefined
      if (typeof msg?.origin?.kind === 'string') originKind = msg.origin.kind
      if (typeof msg?.content === 'string') finalText = msg.content
      else if (Array.isArray(p.messages)) {
        const msgs = p.messages as Array<{ content?: unknown; origin?: { kind?: unknown } }>
        const originMsg = msgs.find((m) => typeof m.origin?.kind === 'string')
        if (originKind === undefined && typeof originMsg?.origin?.kind === 'string') originKind = originMsg.origin.kind
        const texts = msgs.map((m) => (typeof m.content === 'string' ? m.content : ''))
        finalText = texts.filter(Boolean).join('\n')
      }
      runCompletions.push({
        turn: runCompletions.length + 1,
        atMs: lastRunCompletedAt - taskStartedAt,
        stopReason,
        ...(originKind !== undefined ? { originKind } : {}),
      })
      finishRun('completed')
      return
    }

    if (ev.method === 'run.failed' && evSessionId === sessionId) {
      inFlightRun = false
      lastRunCompletedAt = Date.now()
      const reason = typeof p.reason === 'string' ? p.reason : 'error'
      stopReason = reason
      if (typeof p.message === 'string') missingReasons.push(p.message)
      const status: TrialRunStatus = reason === 'aborted' ? 'aborted' : 'driver_error'
      if (terminalDone) followupFailureStatus = status
      finishRun(status)
    }
  })

  let prepareMs = 0
  try {
    const init = await client.send<{ service?: string }>('initialize', {
      client: 'cogent-eval-runner',
      protocolVersion: 1,
    })
    if (init.result?.service !== 'cogent-agent') {
      throw new Error(`Host 握手异常: ${JSON.stringify(init)}`)
    }

    const titleSet = await client.send('session.titleSettings.set', { enabled: spec.policy.autoTitle })
    if (titleSet.error !== undefined) throw new Error(`设置自动标题失败: ${titleSet.error.message}`)
    const titleGet = await client.send<{ enabled?: boolean }>('session.titleSettings.get')
    if (titleGet.error !== undefined) throw new Error(`回读自动标题失败: ${titleGet.error.message}`)
    titleTrace.readbackEnabled = titleGet.result?.enabled

    const apiKey = spec.model.apiKey ?? 'sk-eval-placeholder'
    const credRes = await client.send('credentials.set', {
      providerId: spec.model.providerId,
      apiKey,
    })
    if (credRes.error !== undefined) throw new Error(`注入内存凭据失败: ${credRes.error.message}`)

    const effectiveApi = spec.model.api ?? 'openai-completions'
    const enableReasoning = spec.model.reasoning ?? (spec.model.thinkingLevel !== undefined)
    const thinkingLevelMap = spec.model.thinkingLevelMap ?? (enableReasoning ? {
      off: 'none',
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    } : undefined)
    const compat = spec.model.compat ?? (
      enableReasoning && effectiveApi === 'openai-completions'
        ? { supportsReasoningEffort: true }
        : undefined
    )

    const providerRes = await client.send('providers.custom.sync', {
      providers: [{
        id: spec.model.providerId,
        name: 'Eval Mock/Proxy',
        baseUrl: spec.model.baseUrl,
        ...(spec.model.api !== undefined ? { api: spec.model.api } : {}),
        models: [spec.model.modelId],
        modelDefs: [{
          id: spec.model.modelId,
          name: spec.model.modelId,
          contextWindow: spec.model.contextWindow ?? 128_000,
          maxTokens: spec.model.maxTokens ?? 4_096,
          input: ['text', 'image'],
          ...(enableReasoning ? { reasoning: true } : {}),
          ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
          ...(compat !== undefined ? { compat } : {}),
        }],
      }],
      overrides: [],
    })
    if (providerRes.error !== undefined) throw new Error(`同步模型端点失败: ${providerRes.error.message}`)

    const created = await client.send<{ id?: string; session?: { id?: string } }>('session.create', {
      title: spec.trialId,
      cwd: paths.workspaceDir,
      permissionMode: spec.policy.permissionMode,
      selection: {
        model: {
          provider: spec.model.providerId,
          id: spec.model.modelId,
        },
        thinkingLevel: spec.model.thinkingLevel ?? 'off',
      },
    })
    if (created.error !== undefined) throw new Error(`创建会话失败: ${created.error.message}`)
    sessionId = created.result?.id ?? created.result?.session?.id ?? ''
    if (!sessionId) throw new Error('session.create 未返回 sessionId')

    prepareMs = Date.now() - prepStart
    taskStartedAt = Date.now()
    const submitRes = await client.send('agent.submit', {
      sessionId,
      text: spec.prompt,
      model: spec.model.modelId,
      provider: spec.model.providerId,
      ...(spec.model.thinkingLevel !== undefined ? { thinkingLevel: spec.model.thinkingLevel } : {}),
    })
    if (submitRes.error !== undefined) {
      throw new Error(`提交任务失败: ${submitRes.error.message}`)
    }
    productExecuted = true

    const deadlineAt = taskStartedAt + spec.policy.maxWallMs
    let wallTimer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      terminalPromise,
      new Promise<TrialRunStatus>((res) => {
        wallTimer = setTimeout(() => {
          safeRespond('agent.abort', { sessionId })
          res('timeout')
        }, spec.policy.maxWallMs)
      }),
    ])
    if (wallTimer !== undefined) clearTimeout(wallTimer)

    runStatus = outcome
    const shellIdleMs = spec.policy.waitForShellIdleMs ?? 0
    const activeShellCount = (): number =>
      [...shellJobs.values()].filter((job) => ACTIVE_SHELL_STATUSES.has(job.status)).length

    // 跨回合后台 Shell 场景：首个 run.completed 不能立刻关停 Host，
    // 需继续等待活跃作业结算、自动唤醒回合完成并经过安静窗。
    if (runStatus === 'completed' && shellIdleMs > 0) {
      while (Date.now() < deadlineAt) {
        if (followupFailureStatus !== undefined) {
          runStatus = followupFailureStatus
          break
        }
        const activeCount = activeShellCount()
        const lastActivity = Math.max(lastRunCompletedAt, lastShellEventAt)
        if (activeCount === 0 && !inFlightRun && Date.now() - lastActivity >= shellIdleMs) {
          break
        }
        await new Promise((r) => setTimeout(r, 60))
      }
      if (runStatus === 'completed' && (activeShellCount() > 0 || inFlightRun)) {
        safeRespond('agent.abort', { sessionId })
        runStatus = 'timeout'
        missingReasons.push(`跨回合后台作业或唤醒回合未在总预算内结束（活跃作业=${activeShellCount()}, inFlightRun=${String(inFlightRun)}）`)
      }
    }

    elapsedMs = Date.now() - taskStartedAt
    elapsedIsLowerBound = runStatus === 'timeout'

    if (spec.policy.backgroundShell === true) {
      try {
        const listed = await client.send<{ jobs?: Array<{ jobId: string; status: string; commandSummary: string; exitCode?: number | null; stopReason?: string }> }>(
          'shell.list',
          { sessionId },
          5_000,
        )
        if (listed.error || !Array.isArray(listed.result?.jobs)) throw new Error(listed.error?.message ?? '未返回作业列表')
        const jobs = listed.result.jobs
        shellJobsFinal = jobs.map((job) => ({
          jobId: job.jobId,
          status: job.status,
          commandSummary: job.commandSummary,
          ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
          ...(job.stopReason !== undefined ? { stopReason: job.stopReason } : {}),
        }))
        const leftover = shellJobsFinal.filter((job) => ACTIVE_SHELL_STATUSES.has(job.status))
        if (leftover.length > 0 && runStatus === 'completed') {
          missingReasons.push(`关闭 Host 前仍有未结束后台作业: ${leftover.map((j) => `${j.jobId}(${j.status})`).join(', ')}`)
        }
      } catch (err) {
        missingReasons.push(`读取 shell.list 失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // 收尾阶段：单独计时，等待子会话与自动标题收尾。
    const cleanupStart = Date.now()
    if (activeSubagents > 0) {
      while (activeSubagents > 0 && Date.now() - cleanupStart < spec.policy.cleanupMs) {
        await new Promise((r) => setTimeout(r, 80))
      }
      subagentsSettled = activeSubagents === 0
      if (!subagentsSettled) missingReasons.push(`子会话未在清理期限内结算（剩余 ${activeSubagents}）`)
    }

    if (spec.policy.autoTitle) {
      const remaining = Math.max(200, spec.policy.cleanupMs - (Date.now() - cleanupStart))
      const polled = await pollTitleFinished(client, sessionId, remaining)
      titleTrace = {
        ...titleTrace,
        status: polled.status,
        waitedMs: polled.waitedMs,
      }
      if (polled.status === 'unconfirmed') {
        missingReasons.push('标题任务未在关停前确认结束，辅助费用可能未确认')
      }
    }
    cleanupMs = Date.now() - cleanupStart
  } catch (error) {
    runStatus = 'driver_error'
    missingReasons.push(error instanceof Error ? error.message : String(error))
    if (prepareMs === 0) prepareMs = Date.now() - prepStart
  } finally {
    unsubscribe()
    await client.stop()
  }

  // 从原始 pi JSONL 读取计量真源与 AUTO_CONTINUE 计数（不读 SQLite 缓存）。
  const scanned = scanCogentRawJsonl(paths.cogentHomeDir, spec.trialId, spec.model.priceTable)
  const haystacks = [finalText, planText ?? '', ...client.stderrLines]
  for (const file of scanned.rawJsonlPaths) {
    if (existsSync(file)) haystacks.push(readFileSync(file, 'utf8'))
  }
  const leakedMarkers = findLeakedMarkers(haystacks, spec.canaryMarkers ?? [])

  // 若指定外部 artifactDir 并清理临时根，先把原始 JSONL 副本归档到 evidenceDir/transcripts 供离线复评。
  let archivedJsonlPaths = scanned.rawJsonlPaths
  if (spec.artifactDir !== undefined && scanned.rawJsonlPaths.length > 0) {
    const transcriptDir = join(paths.evidenceDir, 'transcripts')
    mkdirSync(transcriptDir, { recursive: true })
    archivedJsonlPaths = scanned.rawJsonlPaths.map((src, index) => {
      const dest = join(transcriptDir, `${index + 1}-${basename(src)}`)
      copyFileSync(src, dest)
      return dest
    })
  }

  const evidence: TrialEvidence = {
    schemaVersion: spec.schemaVersion,
    batchId: spec.batchId,
    trialId: spec.trialId,
    taskId: spec.taskId,
    familyId: spec.familyId,
    source: spec.source,
    visibility: spec.visibility,
    attemptIndex: spec.attemptIndex,
    runStatus,
    elapsedMs,
    elapsedIsLowerBound,
    prepareMs,
    cleanupMs,
    finalText,
    stopReason,
    autoContinueCount: scanned.autoContinueCount,
    planModeEntered,
    planText,
    titleTrace,
    subagentsSettled,
    interactions,
    leakedMarkers,
    rawJsonlPaths: archivedJsonlPaths,
    billingEvents: scanned.billingEvents,
    evidenceDir: paths.evidenceDir,
    missingReasons,
    productExecuted,
    ...(shellEvents.length > 0 ? { shellEvents } : {}),
    ...(shellJobsFinal !== undefined ? { shellJobsFinal } : {}),
    ...(runCompletions.length > 0 ? { runCompletions } : {}),
    ...(spec.retryOf !== undefined ? { retryOf: spec.retryOf } : {}),
  }

  mkdirSync(paths.evidenceDir, { recursive: true })
  writeFileSync(join(paths.evidenceDir, 'evidence.json'), JSON.stringify(evidence, null, 2), 'utf8')

  if (spec.artifactDir !== undefined) {
    removeDirWithRetry(paths.rootDir)
  }

  return evidence
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function main(): Promise<void> {
  const specArg = process.argv.find((arg) => arg.startsWith('--spec='))?.slice(7)
  const raw = specArg !== undefined ? readFileSync(specArg, 'utf8') : await readStdinText()
  const spec = JSON.parse(raw) as TrialSpec
  const evidence = await runCogentTrial(spec)
  const summary: RunnerOutputSummary = {
    trialId: evidence.trialId,
    batchId: evidence.batchId,
    runStatus: evidence.runStatus,
    evidencePath: join(evidence.evidenceDir, 'evidence.json'),
    missingReasons: evidence.missingReasons,
    leakedMarkers: evidence.leakedMarkers,
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`)
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  main().catch((err: unknown) => {
    process.stderr.write(`[cogent-runner] 执行失败: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
