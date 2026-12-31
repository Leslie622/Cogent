/**
 * M0 WebFetch 真实 Host + 回环 SSE 端到端集成测试：
 * - 桌面宿主（COGENT_DESKTOP_USER_DATA + internalEndpoints 快照）在 ask 档免审批读取本机网页，
 *   tool.completed 与历史回查同形携带 webResult；
 * - 主进程初始端口快照与运行期增量 internal.endpoints.update 均能拦截受保护端口（0 请求）；
 * - 开关关闭与 HTTP 非桌面入口均撤下 web_fetch；
 * - 未显式启用的无头 stdio 不暴露 web_fetch（即使伪造 client/internalEndpoints）。
 */
import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage, InspectEntryDetail, InspectEntrySummary, SessionSummary, WebToolResult } from '../../src/protocol'
import {
  chunk,
  closeLoopback,
  listenLoopback,
  makeTempDir,
  removeDir,
  sse,
  startEngine
} from './_support/harness'

interface MockRequestBody {
  tools?: Array<{ function: { name: string } }>
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeDir(dir)
})

function startMockModel(responses: Array<string | { name: string; arguments: string }>) {
  const seenRequests: MockRequestBody[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8').on('data', (c: string) => { raw += c }).on('end', () => {
      seenRequests.push(JSON.parse(raw) as MockRequestBody)
      const next = responses.shift() ?? 'done'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (typeof next === 'string') {
        res.end(sse(chunk({ content: next })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
      } else {
        res.end(
          sse(chunk({ tool_calls: [{ index: 0, id: `call-${seenRequests.length}`, type: 'function', function: next }] })) +
          sse(chunk({}, 'tool_calls')) +
          'data: [DONE]\n\n'
        )
      }
    })
  })
  return { server, seenRequests }
}

function hasWebFetch(req: MockRequestBody | undefined): boolean {
  return req?.tools?.some((tool) => tool.function.name === 'web_fetch') === true
}

describe('WebFetch 端到端集成', () => {
  it('桌面模式免审批读取本机页、拦截快照与增量内部端口、开关与 HTTP 隔离生效', async () => {
    const home = makeTempDir('cogent-webfetch-int-')
    const ws = makeTempDir('cogent-webfetch-ws-')
    tempDirs.push(home, ws)

    let protectedHits = 0
    let lateProtectedHits = 0
    const protectedServer = createServer((_req, res) => { protectedHits++; res.end('secret') })
    const lateProtectedServer = createServer((_req, res) => { lateProtectedHits++; res.end('late-secret') })
    const pageServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<html><head><title>预览页</title></head><body><h1>Hello WebFetch ${req.url ?? ''}</h1></body></html>`)
    })
    const protectedPort = await listenLoopback(protectedServer)
    const lateProtectedPort = await listenLoopback(lateProtectedServer)
    const pagePort = await listenLoopback(pageServer)

    const responses: Array<string | { name: string; arguments: string }> = [
      { name: 'web_fetch', arguments: JSON.stringify({ url: `http://127.0.0.1:${pagePort}/guide?api_key=TOPSECRET` }) },
      'ok-1',
      { name: 'web_fetch', arguments: JSON.stringify({ url: `http://127.0.0.1:${protectedPort}/json/list` }) },
      'ok-2',
      { name: 'web_fetch', arguments: JSON.stringify({ url: `http://127.0.0.1:${lateProtectedPort}/json/list` }) },
      'ok-3',
      'disabled-turn',
      'http-turn'
    ]
    const mock = startMockModel(responses)
    const mockPort = await listenLoopback(mock.server)

    const engine = startEngine(home, {
      COGENT_HTTP_RPC: '1',
      COGENT_DESKTOP_USER_DATA: home
    })
    try {
      const init = await engine.send<{ service: string; httpPort?: number }>('initialize', {
        client: 'cogent-main',
        protocolVersion: 6,
        internalEndpoints: { generationId: 'desk-1', seq: 0, ports: [protectedPort] }
      })
      expect(init.error).toBeUndefined()
      const httpPort = init.result!.httpPort!
      expect((await engine.send('session.titleSettings.set', { enabled: false })).error).toBeUndefined()
      expect((await engine.send('credentials.set', { providerId: 'custom/mock', apiKey: 'test-key' })).error).toBeUndefined()
      expect((await engine.send('providers.custom.sync', {
        providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, models: ['m1'], apiFormat: 'openai-completions' }],
        overrides: []
      })).error).toBeUndefined()
      const session = (await engine.send<SessionSummary>('session.create', { cwd: ws, permissionMode: 'ask' })).result!

      const runTurn = async (text: string) => {
        const done = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
        const res = await engine.send('agent.submit', { sessionId: session.id, text, provider: 'custom/mock', model: 'm1' })
        expect(res.error).toBeUndefined()
        await done
      }

      const approvals = () => engine.events.filter((e) => e.method === 'approval.request')
      const completions = () => engine.events
        .filter((e) => e.method === 'tool.completed')
        .map((e) => e.params as { callId: string; isError: boolean; summary?: string; webResult?: WebToolResult })

      // 1. 桌面 ask 档读取本机预览页：免审批 + 携带脱敏 webResult
      await runTurn('read preview')
      expect(hasWebFetch(mock.seenRequests[0])).toBe(true)
      expect(approvals()).toHaveLength(0)
      expect(completions()[0]).toMatchObject({
        isError: false,
        webResult: { kind: 'fetch', provider: 'local-http', status: 'ok', httpStatus: 200, scope: 'loopback' }
      })
      expect(completions()[0]?.webResult?.target).not.toContain('TOPSECRET')
      expect(completions()[0]?.summary ?? '').not.toContain('TOPSECRET')

      // 2. 初始快照受保护端口：0 请求
      await runTurn('read protected')
      expect(protectedHits).toBe(0)
      expect(completions()[1]).toMatchObject({ isError: true, webResult: { status: 'blocked' } })

      // 3. 增量同步受保护端口：0 请求
      expect((await engine.send('internal.endpoints.update', { generationId: 'desk-1', seq: 1, op: 'add', port: lateProtectedPort })).result).toEqual({ ok: true, applied: true })
      await runTurn('read late protected')
      expect(lateProtectedHits).toBe(0)
      expect(completions()[2]).toMatchObject({ isError: true, webResult: { status: 'blocked' } })

      // 历史回查同样保留 webResult 且工具摘要不包含敏感查询参数
      const snapshot = (await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId: session.id })).result!
      const webCall = snapshot.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.name === 'web_fetch')
      expect(webCall?.webResult).toMatchObject({ kind: 'fetch', status: 'ok', httpStatus: 200, scope: 'loopback' })
      expect(webCall?.webResult?.target).not.toContain('TOPSECRET')
      expect(webCall?.summary ?? '').not.toContain('TOPSECRET')
      expect(webCall?.resultSummary ?? '').not.toContain('TOPSECRET')

      // Inspector 全链路脱敏（tool.started / tool.completed / api.request / api.stream / turn.completed）
      const inspectEntries = (await engine.send<{ entries: InspectEntrySummary[] }>('inspect.entries', { sessionId: session.id })).result!.entries
      const checkedKinds = ['tool.started', 'tool.completed', 'api.request', 'api.stream', 'turn.completed'] as const
      for (const kind of checkedKinds) {
        const matches = inspectEntries.filter((entry) => entry.kind === kind && entry.hasDetail)
        expect(matches.length, kind).toBeGreaterThan(0)
        for (const entry of matches) {
          const detail = (await engine.send<InspectEntryDetail>('inspect.entry', { sessionId: session.id, seq: entry.seq })).result!
          expect(JSON.stringify(entry), `${kind}#${entry.seq} summary`).not.toContain('TOPSECRET')
          expect(JSON.stringify(detail), `${kind}#${entry.seq} detail`).not.toContain('TOPSECRET')
        }
      }

      // 4. 关闭总开关：下回合撤下 web_fetch，且保留原默认权限档
      const beforeCount = mock.seenRequests.length
      expect((await engine.send('session.defaults.set', { nativeWebEnabled: false })).result).toEqual({
        defaultPermissionMode: 'ask',
        nativeWebEnabled: false
      })
      await runTurn('disabled check')
      expect(hasWebFetch(mock.seenRequests[beforeCount])).toBe(false)

      // 5. 重新开启后走 HTTP write token 提交：仍不暴露 web_fetch
      expect((await engine.send('session.defaults.set', { nativeWebEnabled: true })).error).toBeUndefined()
      const issued = (await engine.send<{ ticket: string }>('capability.issue', { scope: 'write' })).result!
      const exchangeRes = await fetch(`http://127.0.0.1:${httpPort}/auth/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: issued.ticket })
      })
      expect(exchangeRes.status).toBe(200)
      const { token } = (await exchangeRes.json()) as { token: string }
      const beforeHttp = mock.seenRequests.length
      const doneHttp = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      const httpRes = await fetch(`http://127.0.0.1:${httpPort}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent.submit', params: { sessionId: session.id, text: 'via http', provider: 'custom/mock', model: 'm1' } })
      })
      expect(httpRes.status).toBe(200)
      await doneHttp
      expect(hasWebFetch(mock.seenRequests[beforeHttp])).toBe(false)
    } finally {
      await engine.stop()
      await closeLoopback(protectedServer)
      await closeLoopback(lateProtectedServer)
      await closeLoopback(pageServer)
      await closeLoopback(mock.server)
    }
  })

  it('未显式启用的无头 stdio 即使携带 internalEndpoints 也不暴露 web_fetch', async () => {
    const home = makeTempDir('cogent-webfetch-headless-')
    const ws = makeTempDir('cogent-webfetch-headless-ws-')
    tempDirs.push(home, ws)

    const mock = startMockModel(['headless-ok'])
    const mockPort = await listenLoopback(mock.server)
    const engine = startEngine(home)
    try {
      expect((await engine.send('initialize', {
        client: 'cogent-main',
        protocolVersion: 6,
        internalEndpoints: { generationId: 'fake-1', seq: 0, ports: [] }
      })).error).toBeUndefined()
      expect((await engine.send('session.titleSettings.set', { enabled: false })).error).toBeUndefined()
      expect((await engine.send('credentials.set', { providerId: 'custom/mock', apiKey: 'test-key' })).error).toBeUndefined()
      expect((await engine.send('providers.custom.sync', {
        providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${mockPort}/v1`, models: ['m1'], apiFormat: 'openai-completions' }],
        overrides: []
      })).error).toBeUndefined()
      const session = (await engine.send<SessionSummary>('session.create', { cwd: ws, permissionMode: 'ask' })).result!
      const done = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      await engine.send('agent.submit', { sessionId: session.id, text: 'hi', provider: 'custom/mock', model: 'm1' })
      await done
      expect(hasWebFetch(mock.seenRequests[0])).toBe(false)
    } finally {
      await engine.stop()
      await closeLoopback(mock.server)
    }
  })
})
