/**
 * 后台 Shell 真实 Host + 回环 SSE 集成测试（M1 受控试用开关开启与关闭对照）。
 * 覆盖：桌面审批与合成回合来源持久化、停止后 HTTP 通知隔离与工具隐藏、
 * HTTP 拒绝后台启动与 shell.list/shell.stop、普通用户输入 [cogent:shell] 不被隐藏、
 * 连续 21 次自动通知正常结算淘汰。
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { extractSessionUsage } from '../../src/host/runtime/usage/extract'
import { chunk, closeLoopback, initEngine, listenLoopback, sleep, sse, startEngine } from './_support/harness'

const quote = (s: string): string => "'" + s.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
const nodeBin = resolve('resources/runtime/win-x64/bin/node.exe')
const runtimeDir = resolve('resources/runtime')
const activeNode = process.platform === 'win32' ? nodeBin : process.execPath
const launch = (ms: number) => ({
  name: 'bash',
  arguments: JSON.stringify({ command: `${quote(activeNode)} -e "setTimeout(()=>console.log(123),${ms})"`, run_in_background: true })
})
const action = (name: string, params: Record<string, unknown>) => ({ name, arguments: JSON.stringify(params) })

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

interface MockRequestBody {
  model?: string
  messages: Array<{ role: string; content: unknown }>
  tools?: Array<{ function: { name: string; description?: string; parameters?: { properties?: Record<string, unknown> } } }>
}

async function withEngine(
  env: Record<string, string>,
  run: (ctx: {
    home: string
    ws: string
    mockRequests: MockRequestBody[]
    responses: Array<unknown>
    req: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
    rpc: (method: string, params: Record<string, unknown>) => Promise<{ result?: Record<string, unknown>; error?: { message: string } }>
    create: (mode?: string) => Promise<string>
    submit: (sessionId: string, text: string, network?: boolean, model?: string) => Promise<unknown>
    wait: (sessionId: string, kind?: string, extra?: (p: Record<string, unknown>) => boolean) => Promise<Record<string, unknown>>
  }) => Promise<void>
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cogent-shell-int-')))
  tempDirs.push(root)
  const home = mkdtempSync(join(root, 'home-'))
  const ws = mkdtempSync(join(root, 'ws-'))
  const mockRequests: MockRequestBody[] = []
  const responses: Array<unknown> = []
  const mock = createServer((req, res) => {
    let input = ''
    req.setEncoding('utf8').on('data', (data: string) => { input += data }).on('end', () => {
      const parsed = JSON.parse(input) as MockRequestBody
      mockRequests.push(parsed)
      const act = responses.shift() ?? 'default done'
      if (act === 'hold') return
      const call = typeof act === 'function' ? (act as (body: MockRequestBody) => unknown)(parsed) : act
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (typeof call === 'string') {
        res.end(sse(chunk({ content: call })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
      } else {
        res.end(
          sse(chunk({ tool_calls: [{ index: 0, id: `call-${mockRequests.length}`, type: 'function', function: call }] })) +
          sse(chunk({}, 'tool_calls')) +
          'data: [DONE]\n\n'
        )
      }
    })
  })
  const port = await listenLoopback(mock)
  const engine = startEngine(home, {
    COGENT_HTTP_RPC: '1',
    ...(process.platform === 'win32' ? { COGENT_RUNTIME_RESOURCES_DIR: runtimeDir } : {}),
    ...env
  })
  try {
    const init = await initEngine(engine, {
      client: 'shell-integration-test',
      providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock', 'network-model'] }]
    })
    const req = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await engine.send(method, params)
      if (res.error) throw new Error(res.error.message)
      return res.result ?? {}
    }
    const base = `http://127.0.0.1:${init.httpPort}`
    const { ticket } = await req('capability.issue', { scope: 'write' }) as { ticket: string }
    const grant = await (await fetch(`${base}/auth/exchange`, { method: 'POST', body: JSON.stringify({ ticket }) })).json() as { token: string }
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const resp = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      return await resp.json() as { result?: Record<string, unknown>; error?: { message: string } }
    }
    const create = async (mode = 'auto') => String((await req('session.create', { permissionMode: mode, cwd: ws })).id)
    const submit = async (sessionId: string, text: string, network = false, model = 'mock') => {
      if (network) {
        const res = await rpc('agent.submit', { sessionId, text, model })
        if (res.error) throw new Error(res.error.message)
        return res.result
      }
      return await req('agent.submit', { sessionId, text, model })
    }
    const wait = async (sessionId: string, kind = 'run.completed', extra: (p: Record<string, unknown>) => boolean = () => true) =>
      (await engine.waitEvent(kind, (p) => p.sessionId === sessionId && extra(p), 12_000)).params
    await run({ home, ws, mockRequests, responses, req, rpc, create, submit, wait })
  } finally {
    await engine.stop()
    await closeLoopback(mock)
  }
}

const lastTool = (body: MockRequestBody) => body.messages.findLast((m) => m.role === 'tool')?.content

describe('background shell real Host integration', () => {
  it('disables background shell when trial flag is unset', async () => {
    await withEngine({}, async ({ create, submit, wait, mockRequests, responses, req }) => {
      const id = await create('auto')
      responses.push('ok')
      await submit(id, 'hello')
      await wait(id)
      const tools = mockRequests[0].tools ?? []
      expect(tools.some((t) => t.function.name.startsWith('shell_'))).toBe(false)
      expect(tools.find((t) => t.function.name === 'bash')?.function.parameters?.properties?.run_in_background).toBeUndefined()
      expect((await req('shell.list', { sessionId: id })).jobs).toEqual([])
      await expect(req('shell.stop', { sessionId: id, jobId: 'any' })).rejects.toThrow(/未启用/)
    })
  }, 30_000)

  it('persists shell origin across reload and keeps approval summary explicit', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses }) => {
      const id = await create('ask')
      responses.push(launch(500), 'LAUNCHED', 'AUTOMATIC')
      await submit(id, 'go')
      const approval = await wait(id, 'approval.request')
      expect(String(approval.summary)).toContain('后台运行')
      await req('approval.respond', { requestId: approval.requestId, approved: true })
      await wait(id)
      const second = await wait(id)
      const secondMsgs = (second.messages ?? []) as Array<{ origin?: { kind?: string } }>
      expect(secondMsgs.some((m) => m.origin?.kind === 'shell')).toBe(true)
      const history = ((await req('session.messages', { sessionId: id })).messages ?? []) as Array<{ role: string; origin?: { kind?: string } }>
      expect(history.some((m) => m.role === 'assistant' && m.origin?.kind === 'shell')).toBe(true)
    })
  }, 30_000)

  it('isolates held shell notifications and tool declarations from HTTP callers', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, rpc, responses, mockRequests }) => {
      const id = await create('auto')
      responses.push(launch(950), 'hold', 'network done', 'trusted done')
      await submit(id, 'start')
      await wait(id, 'tool.completed')
      for (let i = 0; i < 100 && mockRequests.length < 2; i++) await sleep(20)
      await req('agent.abort', { sessionId: id })
      await wait(id, 'run.failed')
      await sleep(1_600)
      const before = mockRequests.length
      await submit(id, 'net', true)
      await wait(id)
      const packet = mockRequests[before]
      const received = packet.messages.filter((m) => m.role === 'user' && JSON.stringify(m.content).includes('[cogent:shell]'))
      expect(received).toHaveLength(0)
      expect((packet.tools ?? []).filter((t) => t.function.name.startsWith('shell_'))).toHaveLength(0)
      expect((packet.tools ?? []).find((t) => t.function.name === 'bash')?.function.parameters?.properties?.run_in_background).toBeUndefined()
      expect((await rpc('shell.list', { sessionId: id })).error).toBeDefined()
      expect((await rpc('shell.stop', { sessionId: id, jobId: 'x' })).error).toBeDefined()
    })
  }, 30_000)

  it('allows desktop shell_output and shell.stop while denying HTTP calls', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses, mockRequests }) => {
      const id = await create('auto')
      responses.push(
        launch(150),
        (p: MockRequestBody) => {
          const jobId = /jobId=([0-9a-f-]+)/.exec(JSON.stringify(lastTool(p)))?.[1]
          return action('shell_output', { job_id: jobId, wait_ms: 4_000 })
        },
        'read ok'
      )
      await submit(id, 'desktop-run')
      await wait(id)
      expect(JSON.stringify(lastTool(mockRequests[2]))).toContain('123')
      const listed = (await req('shell.list', { sessionId: id })).jobs as Array<{ jobId: string; status: string }>
      expect(listed).toHaveLength(1)
      expect(listed[0].status).toBe('exited')

      // 验证独立 shell.stop 桌面入口可以停止运行中的长服务
      const srvCmd = `${quote(activeNode)} -e "setInterval(()=>{},1000)"`
      responses.push(action('bash', { command: srvCmd, run_in_background: true }), 'started long')
      await submit(id, 'start-long')
      await wait(id)
      const activeJobs = ((await req('shell.list', { sessionId: id })).jobs as Array<{ jobId: string; status: string }>)
        .filter((j) => j.status === 'running')
      expect(activeJobs).toHaveLength(1)
      const stopped = (await req('shell.stop', { sessionId: id, jobId: activeJobs[0].jobId })).job as { status: string }
      expect(stopped.status).toBe('stopped')
    })
  }, 35_000)

  it.each([
    { exit: 7, listed: true, automatic: false },
    { exit: 7, listed: false, automatic: true },
    { exit: 0, listed: false, automatic: false }
  ])('delivers a completion once (exit=$exit, listed=$listed, automatic=$automatic)', async ({ exit, listed, automatic }) => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses, mockRequests, ws }) => {
      const id = await create('ask')
      // 用第二次审批锁住当前回合，确保第一次查询只看到运行态，第二次查询确实发生在作业退出后。
      responses.push(
        action('bash', { command: `while [ ! -f release ]; do sleep 0.05; done; exit ${exit}`, run_in_background: true }),
        action('shell_list', {}),
        action('bash', { command: 'printf checkpoint' }),
        ...(listed ? [action('shell_list', {})] : []),
        'FIRST ANSWER',
        ...(automatic ? ['EXIT NOTICE'] : []),
        'NEXT ANSWER'
      )
      await submit(id, 'observe job')
      const start = await wait(id, 'approval.request')
      await req('approval.respond', { requestId: start.requestId, approved: true })
      const checkpoint = await wait(id, 'approval.request')
      expect(lastTool(mockRequests[2])).toContain('[running]')
      writeFileSync(join(ws, 'release'), '')
      const terminal = exit === 0 ? 'exited' : 'failed'
      await wait(id, 'shell.updated', p => (p.job as { status: string }).status === terminal)
      const jobs = (await req('shell.list', { sessionId: id })).jobs as Array<{ jobId: string; status: string }>
      expect(jobs[0].status).toBe(terminal)
      await req('approval.respond', { requestId: checkpoint.requestId, approved: true })
      await wait(id)
      if (listed) {
        expect(lastTool(mockRequests[4])).toContain(jobs[0].jobId + ' [failed]')
      } else if (automatic) {
        await wait(id)
        expect(JSON.stringify(mockRequests[4].messages.at(-1))).toContain(jobs[0].jobId)
      } else {
        // 直接用 Bash 管理进程也能在原回合拿到 Host 的真实退出事件，命令输出不被拼接。
        const last = mockRequests[3].messages.at(-1)!
        expect(last.role).toBe('user')
        expect(JSON.stringify(last.content)).toContain(jobs[0].jobId)
        expect(JSON.stringify(last.content)).toContain('exitCode=0')
        expect(JSON.stringify(last.content)).not.toContain('release')
        expect(lastTool(mockRequests[3])).toBe('checkpoint')
      }
      await submit(id, 'next user message')
      await wait(id)
      const userMessages = mockRequests.at(-1)!.messages.filter(m => m.role === 'user')
      expect(JSON.stringify(userMessages.at(-1))).toContain('next user message')
      expect(userMessages.filter(m => JSON.stringify(m.content).includes('[cogent:shell]'))).toHaveLength(listed ? 0 : 1)
      expect(mockRequests).toHaveLength(listed || automatic ? 6 : 5)
      const history = (await req('session.messages', { sessionId: id })).messages as Array<{ role: string; origin?: { kind: string } }>
      expect(history.filter(m => m.role === 'user')).toHaveLength(2)
      expect(history.filter(m => m.origin?.kind === 'shell' && m.role === 'assistant')).toHaveLength(automatic ? 1 : 0)
    })
  }, 30_000)

  it('includes command summary in shell_stop approval request summary', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses, mockRequests }) => {
      const id = await create('ask')
      const markerCmd = 'sleep 30 # STOP_SUMMARY_MARKER'
      let capturedJobId = ''
      responses.push(
        action('bash', { command: markerCmd, run_in_background: true }),
        (body: MockRequestBody) => {
          capturedJobId = /jobId=([0-9a-f-]+)/.exec(JSON.stringify(lastTool(body)))?.[1] ?? ''
          return action('shell_stop', { job_id: capturedJobId })
        },
        'STOPPED'
      )
      await submit(id, 'start-then-stop')
      const bashApproval = await wait(id, 'approval.request')
      expect(String(bashApproval.summary)).toContain('后台运行')
      await req('approval.respond', { requestId: bashApproval.requestId, approved: true })
      const stopApproval = await wait(id, 'approval.request', (p) => p.toolName === 'shell_stop')
      expect(String(stopApproval.summary)).toContain(capturedJobId)
      expect(String(stopApproval.summary)).toContain('STOP_SUMMARY_MARKER')
      await req('approval.respond', { requestId: stopApproval.requestId, approved: true })
      await wait(id)
      const tools = mockRequests[0].tools ?? []
      expect(tools.find(t => t.function.name === 'bash')?.function.description).toContain('shell_stop')
      expect(tools.find(t => t.function.name === 'shell_stop')?.function.description).toContain('PID')
      expect(lastTool(mockRequests[1])).toContain(`shell_stop({"job_id":"${capturedJobId}"})`)
      expect(lastTool(mockRequests[1])).toContain(process.platform === 'win32' ? 'Windows Job Object' : 'SIGTERM')
      expect(lastTool(mockRequests[1])).toContain('probe the endpoint directly')
      expect(lastTool(mockRequests[1])).toContain('without wait_ms')
      expect(lastTool(mockRequests[2])).toContain('status=stopped')
      const listed = (await req('shell.list', { sessionId: id })).jobs as Array<{ jobId: string; status: string }>
      expect(listed.find((j) => j.jobId === capturedJobId)?.status).toBe('stopped')
    })
  }, 35_000)

  it('keeps user messages starting with [cogent:shell] visible in history', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses }) => {
      const id = await create('auto')
      responses.push('ANSWER')
      await submit(id, '[cogent:shell] example real user text')
      await wait(id)
      const history = ((await req('session.messages', { sessionId: id })).messages ?? []) as Array<{ role: string; content: string }>
      expect(history.some((m) => m.role === 'user' && m.content.includes('example real user text'))).toBe(true)
    })
  }, 30_000)

  it('does not auto-wake desktop job onto HTTP-selected model and rejects HTTP run_in_background without running', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses, mockRequests, ws }) => {
      const id = await create('auto')
      responses.push(launch(1_600), 'desktop done', 'network done', 'should not fire')
      await submit(id, 'desktop-start', false, 'mock')
      await wait(id)
      const initialJobs = (await req('shell.list', { sessionId: id })).jobs as Array<{ status: string }>
      expect(initialJobs[0]?.status).toBe('running')
      await submit(id, 'net', true, 'network-model')
      await wait(id)
      await sleep(2_300)
      const after = ((await req('shell.list', { sessionId: id })).jobs as Array<{ status: string }>)[0]
      expect(after.status).toBe('exited')
      expect(mockRequests).toHaveLength(3)
      expect(mockRequests.map((r) => r.model)).toEqual(['mock', 'mock', 'network-model'])

      responses.length = 0
      const marker = join(ws, 'http-should-not-run.txt')
      responses.push(action('bash', { command: `printf ran > ${quote(marker)}`, run_in_background: true }), 'denied ok')
      await submit(id, 'try-bg', true, 'network-model')
      await wait(id)
      expect(existsSync(marker)).toBe(false)
      expect(JSON.stringify(lastTool(mockRequests[4]))).toContain('受信桌面主会话')
    })
  }, 35_000)

  it('excludes shell origin synthetic prompts from usage prompt counts while keeping user [cogent:shell] text', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, responses, home }) => {
      const id = await create('auto')
      responses.push(launch(500), 'LAUNCHED', 'DONE', 'PREFIX_OK')
      await submit(id, 'go')
      await wait(id)
      await wait(id)
      await submit(id, '[cogent:shell] genuine user prompt')
      await wait(id)
      const folder = join(home, 'pi', 'sessions')
      const file = readdirSync(folder, { recursive: true }).find((entry) => String(entry).endsWith(`${id}.jsonl`))
      expect(file).toBeDefined()
      const entries = readFileSync(join(folder, String(file)), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as SessionEntry)
      const summary = extractSessionUsage(id, entries, {})
      const visibleUsers = ((await req('session.messages', { sessionId: id })).messages as Array<{ role: string }>)
        .filter((m) => m.role === 'user').length
      expect(visibleUsers).toBe(2)
      expect(summary.prompts).toHaveLength(2)
    })
  }, 30_000)

  it('exposes desktop shell.output offset paging and blocks HTTP shell.output while advertising offset in shell_output tool', async () => {
    await withEngine({ COGENT_BACKGROUND_SHELL: '1' }, async ({ create, submit, wait, req, rpc, responses, mockRequests }) => {
      const id = await create('auto')
      const cmd = `${quote(activeNode)} -e "console.log('ALPHA_BETA_GAMMA')"`
      responses.push(action('bash', { command: cmd, run_in_background: true }), 'LAUNCHED')
      await submit(id, 'run-m2')
      await wait(id)

      const toolProps = mockRequests[0].tools?.find((t) => t.function.name === 'shell_output')?.function.parameters?.properties
      expect(toolProps?.offset).toBeDefined()

      const jobs = (await req('shell.list', { sessionId: id })).jobs as Array<{ jobId: string; status: string }>
      expect(jobs).toHaveLength(1)
      const jobId = jobs[0].jobId
      await wait(id, 'shell.updated', (p) => (p.job as { status: string }).status === 'exited')

      // 桌面 stdio 按 offset 读取持久化日志。
      const firstPage = (await req('shell.output', { sessionId: id, jobId, offset: 0, maxBytes: 5 })).output as { text: string; source: string; nextOffset: number }
      expect(firstPage.source).toBe('file')
      expect(firstPage.text).toBe('ALPHA')
      const secondPage = (await req('shell.output', { sessionId: id, jobId, offset: firstPage.nextOffset, maxBytes: 64 })).output as { text: string; source: string }
      expect(secondPage.source).toBe('file')
      expect(secondPage.text).toContain('_BETA_GAMMA')

      // HTTP/WS 调用必须被拒绝。
      expect((await rpc('shell.output', { sessionId: id, jobId })).error).toBeDefined()
    })
  }, 30_000)

  it('cleans up shell history on rewind, delete, root change, and tombstone recovery even when trial flag is off (G1)', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cogent-shell-g1-')))
    tempDirs.push(root)
    const home = join(root, 'home')
    const rootA = join(root, 'A')
    const rootB = join(root, 'B')
    const stable = join(root, 'stable')
    for (const dir of [home, rootA, rootB, stable]) {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(dir, { recursive: true })
    }
    const actions: Array<unknown> = []
    let call = 0
    const mock = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8').on('data', (s: string) => { body += s }).on('end', () => {
        const raw = actions.shift()
        const act = typeof raw === 'function' ? (raw as (input: string) => unknown)(body) : raw
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (act) {
          res.end(
            sse(chunk({ tool_calls: [{ index: 0, id: `g1-${++call}`, type: 'function', function: act }] })) +
            sse(chunk({}, 'tool_calls')) +
            'data: [DONE]\n\n'
          )
        } else {
          res.end(sse(chunk({ content: 'ok' })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
        }
      })
    })
    const port = await listenLoopback(mock)
    let engine: ReturnType<typeof startEngine> | undefined
    const open = async (enabled: boolean) => {
      if (engine) await engine.stop()
      engine = startEngine(home, {
        ...(process.platform === 'win32' ? { COGENT_RUNTIME_RESOURCES_DIR: runtimeDir } : {}),
        COGENT_BACKGROUND_SHELL: enabled ? '1' : '0'
      })
      await initEngine(engine, {
        client: 'shell-g1-test',
        providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }]
      })
    }
    const send = async (method: string, params: Record<string, unknown>) => {
      const res = await engine!.send<Record<string, unknown>>(method, params)
      if (res.error) throw new Error(`${method}: ${res.error.message}`)
      return res.result ?? {}
    }
    const launchJob = async (projectId: string, tag: string, consumeInTurn = false) => {
      const sessionId = String((await send('session.create', { projectId, permissionMode: 'auto' })).id)
      actions.push(action('bash', { command: `printf M2_${tag}`, run_in_background: true }))
      if (consumeInTurn) {
        actions.push((body: string) => {
          const parsed = JSON.parse(body) as MockRequestBody
          const jobId = /jobId=([0-9a-f-]+)/.exec(JSON.stringify(lastTool(parsed)))?.[1] ?? ''
          return action('shell_output', { job_id: jobId, wait_ms: 4_000 })
        })
      }
      await send('agent.submit', { sessionId, text: 'start', model: 'mock' })
      await engine!.waitEvent('run.completed', (p) => p.sessionId === sessionId, 12_000)
      await engine!.waitEvent('shell.updated', (p) => p.sessionId === sessionId && (p.job as { status: string }).status === 'exited', 8_000)
      const job = ((await send('shell.list', { sessionId })).jobs as Array<{ jobId: string }>)[0]
      const messages = (await send('session.messages', { sessionId })).messages as Array<{ role: string; sources?: Array<{ id: string }> }>
      const entryId = messages.find((m) => m.role === 'user')?.sources?.[0]?.id ?? ''
      const file = join(home, 'shells', 'v1', sessionId, `${job.jobId}.log`)
      expect(readFileSync(file, 'utf8')).toBe(`M2_${tag}`)
      return { sessionId, jobId: job.jobId, entryId, file }
    }
    try {
      await open(true)
      const projectId = String(((await send('project.create', { name: 'proj', cwds: [rootA] })).summary as { id: string }).id)
      const stableId = String(((await send('project.create', { name: 'stable', cwds: [stable] })).summary as { id: string }).id)
      const ctrl = await launchJob(stableId, 'ctrl', true)
      const rewound = await launchJob(stableId, 'rewind', true)
      const deleted = await launchJob(stableId, 'delete', true)
      const rootMoved = await launchJob(projectId, 'root', true)
      const kept = await launchJob(stableId, 'kept', true)
      const tomb = await launchJob(stableId, 'tomb', true)

      // 第二轮仅查阅作业，回退第二轮不应误删第一轮创建的作业。
      actions.push(action('shell_list', {}))
      await send('agent.submit', { sessionId: kept.sessionId, text: 'inspect', model: 'mock' })
      await engine!.waitEvent('run.completed', (p) => p.sessionId === kept.sessionId, 12_000)
      const keptMessages = (await send('session.messages', { sessionId: kept.sessionId })).messages as Array<{ role: string; sources?: Array<{ id: string }> }>
      const secondUserEntry = keptMessages.filter((m) => m.role === 'user')[1]?.sources?.[0]?.id ?? ''
      await send('session.rewind', { sessionId: kept.sessionId, entryId: secondUserEntry })
      expect(existsSync(kept.file)).toBe(true)

      // 仅改名项目不清理历史。
      await send('project.update', { projectId, name: 'proj-renamed', cwds: [rootA] })
      expect(existsSync(rootMoved.file)).toBe(true)

      // 开启态对照回退。
      await send('session.rewind', { sessionId: ctrl.sessionId, entryId: ctrl.entryId })
      expect(existsSync(ctrl.file)).toBe(false)

      // 模拟启动时删除墓碑恢复。
      await engine!.stop()
      const tombFile = join(home, 'sessions', `${tomb.sessionId}.json`)
      const prevMeta = JSON.parse(readFileSync(tombFile, 'utf8')) as Record<string, unknown>
      writeFileSync(tombFile, JSON.stringify({ ...prevMeta, deleted: true }))
      await open(true)
      for (let i = 0; i < 40 && existsSync(tombFile); i++) await sleep(100)
      expect(existsSync(tombFile)).toBe(false)
      expect(existsSync(tomb.file)).toBe(false)

      // 关闭开关后分别执行回退、删除与换根。
      await open(false)
      expect((await send('shell.list', { sessionId: rootMoved.sessionId })).jobs).toEqual([])
      await send('session.rewind', { sessionId: rewound.sessionId, entryId: rewound.entryId })
      const delRes = await send('session.delete', { sessionId: deleted.sessionId })
      expect(delRes.deleted).toBe(true)
      expect(existsSync(deleted.file)).toBe(false)
      await send('project.update', { projectId, name: 'proj-renamed', cwds: [rootB] })

      // 重新开启并重启：已撤销历史不得复活，已删会话返回不存在且日志已清，保留项仍可读。
      await open(true)
      for (const gone of [ctrl, rewound, rootMoved]) {
        expect((await send('shell.list', { sessionId: gone.sessionId })).jobs).toEqual([])
        expect(existsSync(gone.file)).toBe(false)
      }
      for (const gone of [deleted, tomb]) {
        expect(existsSync(gone.file)).toBe(false)
        await expect(send('shell.list', { sessionId: gone.sessionId })).rejects.toThrow(/会话不存在/)
      }
      const keptJobs = (await send('shell.list', { sessionId: kept.sessionId })).jobs as Array<{ jobId: string }>
      expect(keptJobs.map((j) => j.jobId)).toEqual([kept.jobId])
    } finally {
      await engine?.stop()
      await closeLoopback(mock)
    }
  }, 45_000)

  it.runIf(process.platform === 'win32')('rejects rewind and root change before commit when pending-cleanup ledger cannot be updated (J3)', async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-shell-j3-')))
    tempDirs.push(root)
    const home = join(root, 'home')
    const rootA = join(root, 'A')
    const rootB = join(root, 'B')
    for (const dir of [home, rootA, rootB]) mkdirSync(dir, { recursive: true })
    const actions: Array<unknown> = []
    let call = 0
    const mock = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8').on('data', (s: string) => { body += s }).on('end', () => {
        const raw = actions.shift()
        const act = typeof raw === 'function' ? (raw as (input: string) => unknown)(body) : raw
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (act) {
          res.end(
            sse(chunk({ tool_calls: [{ index: 0, id: `j3-${++call}`, type: 'function', function: act }] })) +
            sse(chunk({}, 'tool_calls')) +
            'data: [DONE]\n\n'
          )
        } else {
          res.end(sse(chunk({ content: 'ok' })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
        }
      })
    })
    const port = await listenLoopback(mock)
    let engine: ReturnType<typeof startEngine> | undefined
    const open = async () => {
      if (engine) await engine.stop()
      engine = startEngine(home, { COGENT_RUNTIME_RESOURCES_DIR: runtimeDir, COGENT_BACKGROUND_SHELL: '1' })
      await initEngine(engine, {
        client: 'shell-j3-test',
        providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }]
      })
    }
    const send = async (method: string, params: Record<string, unknown>) => {
      const res = await engine!.send<Record<string, unknown>>(method, params)
      if (res.error) throw new Error(`${method}: ${res.error.message}`)
      return res.result ?? {}
    }
    const launchJob = async (projectId: string, tag: string) => {
      const sessionId = String((await send('session.create', { projectId, permissionMode: 'auto' })).id)
      actions.push(action('bash', { command: `printf ${tag}`, run_in_background: true }))
      actions.push((body: string) => {
        const parsed = JSON.parse(body) as MockRequestBody
        const jobId = /jobId=([0-9a-f-]+)/.exec(JSON.stringify(lastTool(parsed)))?.[1] ?? ''
        return action('shell_output', { job_id: jobId, wait_ms: 4_000 })
      })
      await send('agent.submit', { sessionId, text: 'check', model: 'mock' })
      await engine!.waitEvent('run.completed', (p) => p.sessionId === sessionId, 12_000)
      await engine!.waitEvent('shell.updated', (p) => p.sessionId === sessionId && (p.job as { status: string }).status === 'exited', 8_000)
      const job = ((await send('shell.list', { sessionId })).jobs as Array<{ jobId: string }>)[0]
      const messages = (await send('session.messages', { sessionId })).messages as Array<{ role: string; sources?: Array<{ id: string }> }>
      const entryId = messages.find((m) => m.role === 'user')?.sources?.[0]?.id ?? ''
      const file = join(home, 'shells', 'v1', sessionId, `${job.jobId}.log`)
      return { sessionId, jobId: job.jobId, entryId, file }
    }
    const holdForReading = async (paths: string[]) => {
      const script = "$ErrorActionPreference='Stop'; $handles = @(); try { foreach ($p in (ConvertFrom-Json -InputObject $env:J3_LOCK_PATHS)) { $handles += [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite) }; [Console]::WriteLine('ready'); $null=[Console]::ReadLine() } finally { foreach ($h in $handles) { $h.Dispose() } }"
      const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        env: { ...process.env, J3_LOCK_PATHS: JSON.stringify(paths) },
        stdio: ['pipe', 'pipe', 'inherit']
      })
      const closed = once(proc, 'close')
      const line = createInterface({ input: proc.stdout })
      const ready = await Promise.race([once(line, 'line').then((items) => String(items[0])), closed.then(() => null)])
      if (ready !== 'ready') {
        proc.stdin.end()
        throw new Error('unable to lock test files')
      }
      return async () => {
        proc.stdin.end('done\n')
        await closed
        line.close()
      }
    }
    try {
      await open()
      const firstId = String(((await send('project.create', { name: 'first', cwds: [rootA] })).summary as { id: string }).id)
      const secondId = String(((await send('project.create', { name: 'second', cwds: [rootB] })).summary as { id: string }).id)
      const stableId = String(((await send('project.create', { name: 'stable', cwds: [home] })).summary as { id: string }).id)
      const first = await launchJob(firstId, 'FIRST')
      const second = await launchJob(secondId, 'SECOND')
      const roll = await launchJob(stableId, 'ROLLBACK')
      const keep = await launchJob(stableId, 'KEEP')
      const ledger = join(home, 'shells', 'v1', 'pending-cleanup.json')
      await open()
      const releaseFiles = await holdForReading([first, second, roll].flatMap((j) => [j.file, join(dirname(j.file), 'index.json')]))
      try {
        await send('project.update', { projectId: firstId, name: 'first-B', cwds: [rootB] })
        expect(existsSync(ledger)).toBe(true)
        const releaseLedger = await holdForReading([ledger])
        try {
          const rewindRes = await engine!.send('session.rewind', { sessionId: roll.sessionId, entryId: roll.entryId })
          const updateRes = await engine!.send('project.update', { projectId: secondId, name: 'second-A', cwds: [rootA] })
          expect(rewindRes.error).toBeDefined()
          expect(updateRes.error).toBeDefined()
          expect(Object.keys((JSON.parse(readFileSync(ledger, 'utf8')) as { sessions: Record<string, unknown> }).sessions)).toHaveLength(1)
          await engine!.stop()
        } finally {
          await releaseLedger()
        }
      } finally {
        await releaseFiles()
      }
      await open()
      const projects = await send('project.list', {})
      const list = (Array.isArray(projects) ? projects : projects.projects) as Array<{ id: string; cwds: string[] }>
      expect(list.find((p) => p.id === secondId)?.cwds[0]).toBe(rootB)
      const history = (await send('session.messages', { sessionId: roll.sessionId })).messages as Array<{ role: string }>
      expect(history.filter((m) => m.role === 'user').length).toBeGreaterThan(0)
      expect(((await send('shell.list', { sessionId: first.sessionId })).jobs as unknown[])).toHaveLength(0)
      expect(((await send('shell.output', { sessionId: second.sessionId, jobId: second.jobId, offset: 0 })).output as { text: string }).text).toBe('SECOND')
      expect(((await send('shell.output', { sessionId: roll.sessionId, jobId: roll.jobId, offset: 0 })).output as { text: string }).text).toBe('ROLLBACK')
      expect(((await send('shell.output', { sessionId: keep.sessionId, jobId: keep.jobId, offset: 0 })).output as { text: string }).text).toBe('KEEP')
    } finally {
      await engine?.stop()
      await closeLoopback(mock)
    }
  }, 45_000)
})
