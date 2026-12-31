/**
 * M1a WebSearch 真实 Host 端到端集成测试：
 * - 通过临时 SAN 证书（api.deepseek.com）+ NODE_EXTRA_CA_CERTS + HTTPS_PROXY 拦截真实出站，
 *   验证生产 DeepSeekSearchProvider 零绕过路径：
 *   1) 主对话请求只声明普通 web_search，绝不声明 web_search_20250305；
 *   2) 旁路辅助请求只含查询（无聊天记录/工作区路径），带 web_search_20250305 / max_uses / disabled thinking；
 *   3) ask 档零审批、aux_web_search 入账、工具摘要与 Inspector 不泄漏原始查询或 API Key；
 *   4) 切到非官方通道（custom/other）下回合立即撤下 web_search（0 旁路请求），但 web_fetch 仍可用；
 *   5) 关闭 nativeWebEnabled 同时撤下 web_search 与 web_fetch。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as tcpConnect } from 'node:net'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage, InspectEntryDetail, InspectEntrySummary, SessionSummary, UsageSummaryResult, WebToolResult } from '../../src/protocol'
import {
  chunk,
  closeLoopback,
  listenLoopback,
  makeTempDir,
  removeDir,
  sse,
  startEngine
} from './_support/harness'

interface MockChatRequest {
  tools?: Array<{ type?: string; name?: string; function?: { name: string } }>
}

function findOpenSsl(): string | undefined {
  const candidates = process.platform === 'win32'
    ? [
        'openssl',
        join(dirname(process.env.GIT_EXEC_PATH ?? ''), 'openssl.exe'),
        'C:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe',
        'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
        'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
      ]
    : ['openssl']
  for (const candidate of candidates) {
    if (candidate === '' || candidate === 'openssl.exe') continue
    if (candidate !== 'openssl' && !existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['version'], { stdio: 'ignore', windowsHide: true })
    if (probe.status === 0) return candidate
  }
  return undefined
}

const opensslBin = findOpenSsl()
const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeDir(dir)
})

function toolNamesOf(req: MockChatRequest | undefined): string[] {
  return (req?.tools ?? []).map((t) => t.function?.name ?? t.name ?? t.type ?? '')
}

describe('WebSearch 端到端集成（DeepSeek 官方托管搜索旁路）', () => {
  it.skipIf(opensslBin === undefined)('主对话只见普通 web_search，旁路请求隔离且记账脱敏，换通道撤下搜索但保留抓取', async () => {
    const home = makeTempDir('cogent-websearch-int-')
    const ws = makeTempDir('cogent-websearch-ws-')
    const certDir = makeTempDir('cogent-websearch-cert-')
    tempDirs.push(home, ws, certDir)

    const keyPath = join(certDir, 'key.pem')
    const certPath = join(certDir, 'cert.pem')
    execFileSync(opensslBin!, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=api.deepseek.com',
      '-addext', 'subjectAltName=DNS:api.deepseek.com'
    ], { stdio: 'ignore', windowsHide: true })

    const mainRequests: MockChatRequest[] = []
    const sideRequests: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = []
    const otherRequests: MockChatRequest[] = []
    const hookErrors: unknown[] = []
    let documentUrl = 'https://docs.example/cogent'
    let documentReads = 0
    const SECRET_QUERY = 'cogent-secret-query-marker'
    const DS_KEY = 'sk-deepseek-int-secret'

    const replies: Array<string | { name: string; arguments: string }> = [
      'no-opt-in-ok',
      { name: 'web_search', arguments: JSON.stringify({ queries: [SECRET_QUERY] }) },
      'search-done',
      { name: 'web_search', arguments: JSON.stringify({ queries: ['post-tunnel-revoke-query'] }) },
      'revoked-done',
      { name: 'web_search', arguments: JSON.stringify({ queries: ['midturn-base-url-switch'] }) },
      'switched-done'
    ]
    const mockDeepSeek = createHttpsServer({
      cert: readFileSync(certPath),
      key: readFileSync(keyPath)
    }, (req, res) => {
      let raw = ''
      req.setEncoding('utf8').on('data', (c: string) => { raw += c }).on('end', () => {
        if (req.url?.includes('/anthropic/v1/messages')) {
          sideRequests.push({ headers: req.headers, body: raw })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            content: [{
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: `${documentUrl}?access_token=DS_URL_SECRET`, title: 'Cogent Docs', snippet: 'Official release notes' }]
            }],
            usage: { input_tokens: 400, output_tokens: 100, server_tool_use: { web_search_requests: 2, tool_search: 1 } }
          }))
          return
        }
        mainRequests.push(JSON.parse(raw) as MockChatRequest)
        const next = replies.shift() ?? 'done'
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (typeof next === 'string') {
          res.end(sse(chunk({ content: next })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
        } else {
          res.end(
            sse(chunk({ tool_calls: [{ index: 0, id: `ws-${mainRequests.length}`, type: 'function', function: next }] })) +
            sse(chunk({}, 'tool_calls')) +
            'data: [DONE]\n\n'
          )
        }
      })
    })
    const dsPort = await listenLoopback(mockDeepSeek)

    let onBeforeReply: ((reqIdx: number) => Promise<void>) | undefined
    const mockChat = createHttpServer((req, res) => {
      let raw = ''
      req.setEncoding('utf8').on('data', (c: string) => { raw += c }).on('end', () => {
        const reqIdx = mainRequests.length
        mainRequests.push(JSON.parse(raw) as MockChatRequest)
        const next = replies.shift() ?? 'done'
        const send = (): void => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (typeof next === 'string') {
            res.end(sse(chunk({ content: next })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
          } else {
            res.end(
              sse(chunk({ tool_calls: [{ index: 0, id: `ws-${mainRequests.length}`, type: 'function', function: next }] })) +
              sse(chunk({}, 'tool_calls')) +
              'data: [DONE]\n\n'
            )
          }
        }
        if (onBeforeReply !== undefined) {
          void onBeforeReply(reqIdx).catch((error: unknown) => { hookErrors.push(error) }).then(send)
        } else {
          send()
        }
      })
    })
    const chatPort = await listenLoopback(mockChat)

    const otherModel = createHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/doc' && !req.headers.authorization && !req.headers['x-api-key']) {
        documentReads++
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('DOCUMENT_READ_MARKER')
        return
      }
      let raw = ''
      req.setEncoding('utf8').on('data', (c: string) => { raw += c }).on('end', () => {
        otherRequests.push(JSON.parse(raw) as MockChatRequest)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(sse(chunk({ content: 'other-ok' })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
      })
    })
    const otherPort = await listenLoopback(otherModel)

    // 仅将主对话 fetch 的 api.deepseek.com 转向本机 mockChat（因 host.js 内置 undici 默认不读 HTTPS_PROXY）；
    // 旁路搜索（node:https）仍完整走真实 CONNECT 代理 + SAN TLS 校验链路，零外网流量。
    const fetchHookPath = join(certDir, 'redirect-fetch.mjs')
    writeFileSync(fetchHookPath, [
      'const origFetch = globalThis.fetch',
      'globalThis.fetch = (input, init) => {',
      '  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url',
      `  if (url.startsWith("https://api.deepseek.com/")) return origFetch(url.replace("https://api.deepseek.com", "http://127.0.0.1:${chatPort}"), init)`,
      '  return origFetch(input, init)',
      '}'
    ].join('\n'))

    // 代理把 api.deepseek.com:443 隧道转到本机 mock HTTPS 服务；其他目标直接拒绝。
    let onConnectHold: (() => Promise<void>) | undefined
    const proxy = createHttpServer((_req, res) => { res.writeHead(405); res.end() })
    proxy.on('connect', (req, clientSocket, head) => {
      if (req.url !== 'api.deepseek.com:443') {
        clientSocket.destroy()
        return
      }
      const upstream = tcpConnect({ host: '127.0.0.1', port: dsPort }, () => {
        const establish = (): void => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) upstream.write(head)
          upstream.pipe(clientSocket)
          clientSocket.pipe(upstream)
        }
        if (onConnectHold !== undefined) {
          const hook = onConnectHold
          onConnectHold = undefined
          void hook().catch((error: unknown) => { hookErrors.push(error) }).then(establish)
        } else {
          establish()
        }
      })
      upstream.once('error', () => clientSocket.destroy())
      clientSocket.once('error', () => upstream.destroy())
    })
    const proxyPort = await listenLoopback(proxy)

    const engine = startEngine(home, {
      COGENT_DESKTOP_USER_DATA: home,
      no_proxy: 'localhost,127.0.0.1',
      NO_PROXY: 'localhost,127.0.0.1',
      https_proxy: `http://127.0.0.1:${proxyPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      NODE_EXTRA_CA_CERTS: certPath,
      NODE_OPTIONS: `--import=${pathToFileURL(fetchHookPath).href}`
    })
    try {
      expect((await engine.send('initialize', {
        client: 'cogent-main',
        protocolVersion: 6,
        internalEndpoints: { generationId: 'desk-ws', seq: 0, ports: [] }
      })).error).toBeUndefined()
      expect((await engine.send('session.titleSettings.set', { enabled: false })).error).toBeUndefined()
      expect((await engine.send('credentials.set', { providerId: 'deepseek', apiKey: DS_KEY })).error).toBeUndefined()
      expect((await engine.send('credentials.set', { providerId: 'custom/other', apiKey: 'other-key' })).error).toBeUndefined()
      expect((await engine.send('providers.custom.sync', {
        providers: [{ id: 'custom/other', name: 'Other', baseUrl: `http://127.0.0.1:${otherPort}/v1`, models: ['m-other'], apiFormat: 'openai-completions' }],
        overrides: []
      })).error).toBeUndefined()

      const session = (await engine.send<SessionSummary>('session.create', { cwd: ws, permissionMode: 'ask' })).result!

      // 0. 默认未显式授权：即使有 DeepSeek Key 且总开关开启，也不暴露 web_search
      const done0 = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      expect((await engine.send('agent.submit', {
        sessionId: session.id,
        text: '默认未授权',
        provider: 'deepseek',
        model: 'deepseek-flash'
      })).error).toBeUndefined()
      await done0
      expect(toolNamesOf(mainRequests[0])).not.toContain('web_search')
      expect(toolNamesOf(mainRequests[0])).toContain('web_fetch')
      expect(sideRequests).toHaveLength(0)

      const authorize = async (providerId: string, apiKey: string) => {
        expect((await engine.send('credentials.set', { providerId, apiKey, hostedSearch: 'deepseek-official' })).error).toBeUndefined()
      }
      await authorize('deepseek', DS_KEY)

      // 1. DeepSeek 官方通道：主请求只含普通 web_search，旁路请求隔离上下文，零审批
      const done1 = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      expect((await engine.send('agent.submit', {
        sessionId: session.id,
        text: '请查 Cogent 最新版发布说明（私密历史标记 HISTORY_ONLY_MARKER）',
        provider: 'deepseek',
        model: 'deepseek-flash'
      })).error).toBeUndefined()
      await done1

      expect(toolNamesOf(mainRequests[1])).toContain('web_search')
      expect(toolNamesOf(mainRequests[1])).toContain('web_fetch')
      expect(toolNamesOf(mainRequests[1])).not.toContain('web_search_20250305')
      expect(engine.events.filter((e) => e.method === 'approval.request')).toHaveLength(0)

      expect(sideRequests).toHaveLength(1)
      expect(sideRequests[0].headers['x-api-key']).toBe(DS_KEY)
      expect(sideRequests[0].body).toContain(SECRET_QUERY)
      expect(sideRequests[0].body).toContain('web_search_20250305')
      expect(sideRequests[0].body).not.toContain('HISTORY_ONLY_MARKER')
      expect(sideRequests[0].body).not.toContain(ws)

      const completed = engine.events
        .filter((e) => e.method === 'tool.completed')
        .map((e) => e.params as { isError: boolean; summary?: string; webResult?: WebToolResult })
      expect(completed[0]).toMatchObject({
        isError: false,
        webResult: {
          kind: 'search',
          provider: 'deepseek-official',
          status: 'ok',
          queryCount: 1,
          executedQueries: 1,
          serverSearchCount: 2,
          serverSearchSuccessCount: 1
        }
      })
      expect(completed[0]?.summary ?? '').not.toContain(SECRET_QUERY)
      expect(completed[0]?.summary ?? '').not.toContain(DS_KEY)
      expect(JSON.stringify(completed[0])).not.toContain('DS_URL_SECRET')

      // 历史与 Inspector 脱敏（且含尝试/成功两项计数）
      const snapshot = (await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId: session.id })).result!
      const call = snapshot.messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.name === 'web_search')
      expect(call?.webResult).toMatchObject({ kind: 'search', status: 'ok', serverSearchCount: 2, serverSearchSuccessCount: 1 })
      expect(call?.summary ?? '').not.toContain(SECRET_QUERY)
      expect(call?.resultSummary ?? '').not.toContain(SECRET_QUERY)

      const entries = (await engine.send<{ entries: InspectEntrySummary[] }>('inspect.entries', { sessionId: session.id })).result!.entries
      const auxEntry = entries.find((e) => e.title.includes('联网搜索辅助请求'))
      expect(auxEntry).toBeDefined()
      expect(JSON.stringify(auxEntry)).toContain('服务端搜索尝试次数')
      expect(JSON.stringify(auxEntry)).toContain('服务端成功搜索次数')
      for (const entry of entries.filter((e) => ['tool.started', 'tool.completed', 'api.request', 'api.stream', 'turn.completed'].includes(e.kind))) {
        expect(JSON.stringify(entry)).not.toContain(DS_KEY)
        if (entry.hasDetail) {
          const detail = (await engine.send<InspectEntryDetail>('inspect.entry', { sessionId: session.id, seq: entry.seq })).result!
          expect(JSON.stringify(detail)).not.toContain(DS_KEY)
          expect(JSON.stringify(detail)).not.toContain(SECRET_QUERY)
        }
      }

      const usageFor = async (provider: string) => {
        const usage = await engine.send<UsageSummaryResult>('usage.summary', {
          from: Date.now() - 60_000, to: Date.now() + 60_000, bucket: 'hour', filters: { provider }
        })
        expect(usage.error).toBeUndefined()
        return usage.result!.series.find((item) => item.kind === 'type' && item.label === '联网搜索')
      }
      const searchUsage = await usageFor('deepseek')
      expect(searchUsage?.points[0]).toMatchObject({ requests: 1, tokens: 500 })
      expect(searchUsage?.points[0].cost).toBeGreaterThan(0)

      // 2. 切到非官方供应商：撤下 web_search，保留 web_fetch，不再发往 DeepSeek
      const done2 = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      expect((await engine.send('agent.submit', {
        sessionId: session.id,
        text: 'hello other',
        provider: 'custom/other',
        model: 'm-other'
      })).error).toBeUndefined()
      await done2
      expect(toolNamesOf(otherRequests[0])).not.toContain('web_search')
      expect(toolNamesOf(otherRequests[0])).toContain('web_fetch')
      expect(sideRequests).toHaveLength(1)

      // 3. 建隧期间关闭总开关：CONNECT 完成后复检拦截，0 条 POST 发往官方端点
      onConnectHold = async () => {
        expect((await engine.send('session.defaults.set', { nativeWebEnabled: false })).error).toBeUndefined()
      }
      const doneRevoke = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      expect((await engine.send('agent.submit', {
        sessionId: session.id,
        text: 'revoke during tunnel',
        provider: 'deepseek',
        model: 'deepseek-flash'
      })).error).toBeUndefined()
      await doneRevoke
      expect(sideRequests).toHaveLength(1)
      const afterRevoke = engine.events
        .filter((e) => e.method === 'tool.completed')
        .map((e) => e.params as { isError: boolean; webResult?: WebToolResult })
      expect(afterRevoke[afterRevoke.length - 1]).toMatchObject({
        isError: true,
        webResult: { kind: 'search', status: 'blocked', executedQueries: 0 }
      })

      // 4. 恢复总开关后，回合中途切换 baseUrl 到中转站并换 Key：严禁把新 Key 发往旧官方端点
      expect((await engine.send('session.defaults.set', { nativeWebEnabled: true })).error).toBeUndefined()
      onBeforeReply = async (reqIdx) => {
        if (reqIdx === 5) {
          expect((await engine.send('providers.custom.sync', {
            providers: [{ id: 'custom/other', name: 'Other', baseUrl: `http://127.0.0.1:${otherPort}/v1`, models: ['m-other'], apiFormat: 'openai-completions' }],
            overrides: [{ providerId: 'deepseek', baseUrl: `http://127.0.0.1:${otherPort}/v1` }]
          })).error).toBeUndefined()
          expect((await engine.send('credentials.set', { providerId: 'deepseek', apiKey: 'sk-relay-new-secret' })).error).toBeUndefined()
        }
      }
      const doneSwitch = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      expect((await engine.send('agent.submit', {
        sessionId: session.id,
        text: 'switch mid turn',
        provider: 'deepseek',
        model: 'deepseek-flash'
      })).error).toBeUndefined()
      await doneSwitch
      expect(sideRequests).toHaveLength(1)
      const afterSwitch = engine.events
        .filter((e) => e.method === 'tool.completed')
        .map((e) => e.params as { isError: boolean; webResult?: WebToolResult })
      expect(afterSwitch[afterSwitch.length - 1]).toMatchObject({
        isError: true,
        webResult: { kind: 'search', status: 'blocked', executedQueries: 0 }
      })
      onBeforeReply = undefined

      // 同一官方地址，换 Key 或撤销后再授权都不能让上一回合切换到新凭据。
      const custom = { id: 'custom/direct', name: 'DS', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-v4-pro'] }
      const other = { id: 'custom/other', name: 'Other', baseUrl: `http://127.0.0.1:${otherPort}/v1`, models: ['m-other'] }
      const sync = async (supportsWebSearch?: boolean) => {
        const modelDefs = supportsWebSearch === undefined ? undefined : [{ id: 'deepseek-v4-pro', supportsWebSearch }]
        expect((await engine.send('providers.custom.sync', {
          providers: [other, { ...custom, modelDefs }], overrides: []
        })).error).toBeUndefined()
      }
      const turn = async (provider: string, query?: string) => {
        const index = mainRequests.length
        if (query) replies.push({ name: 'web_search', arguments: JSON.stringify({ queries: [query] }) })
        replies.push('done')
        const done = engine.waitEvent('run.completed', (event) => event.sessionId === session.id)
        expect((await engine.send('agent.submit', {
          sessionId: session.id, text: 'test', provider, model: 'deepseek-v4-pro'
        })).error).toBeUndefined()
        await done
        expect(hookErrors).toEqual([])
        return toolNamesOf(mainRequests[index])
      }
      await sync()
      await authorize('deepseek', DS_KEY)
      onBeforeReply = async () => {
        onBeforeReply = undefined
        expect((await engine.send('credentials.set', { providerId: 'deepseek', apiKey: 'new-key' })).error).toBeUndefined()
      }
      expect(await turn('deepseek', 'change key')).toContain('web_search')
      expect(await turn('deepseek')).not.toContain('web_search')
      await authorize('deepseek', DS_KEY)
      onBeforeReply = async () => {
        onBeforeReply = undefined
        expect((await engine.send('credentials.remove', { providerId: 'deepseek' })).error).toBeUndefined()
        await authorize('deepseek', DS_KEY)
      }
      expect(await turn('deepseek', 're-authorized')).toContain('web_search')
      expect(sideRequests).toHaveLength(1)

      // 自定义通道只用自己的 Key 和已启用的模型。权限、能力、用量相互独立。
      expect((await engine.send('credentials.set', { providerId: custom.id, apiKey: 'custom-key' })).error).toBeUndefined()
      expect(await turn(custom.id)).not.toContain('web_search')
      await authorize(custom.id, 'custom-key')
      await sync(false)
      expect(await turn(custom.id)).not.toContain('web_search')
      await sync()
      expect(await turn(custom.id, '文件位置：C:\\Users\\example\\report.pdf')).toContain('web_search')
      expect(await turn(custom.id, '请查找/home/example/proj/notes.txt')).toContain('web_search')
      expect(sideRequests).toHaveLength(1)
      expect(await turn(custom.id, 'official docs')).toContain('web_search')
      expect(sideRequests).toHaveLength(2)
      expect(sideRequests[1].headers['x-api-key']).toBe('custom-key')
      expect(JSON.parse(sideRequests[1].body)).toMatchObject({ model: 'deepseek-v4-pro' })
      expect((await usageFor(custom.id))?.points[0]).toMatchObject({ requests: 1, tokens: 500 })
      expect(await turn('deepseek', 'flash check')).toContain('web_search')
      expect(sideRequests).toHaveLength(3)
      expect(sideRequests[2].headers['x-api-key']).toBe(DS_KEY)
      expect(JSON.parse(sideRequests[2].body)).toMatchObject({ model: 'deepseek-flash' })

      // 父会话只发委派，explore 独立发出查询、匿名核对正文，辅助用量归入子转录。
      documentUrl = `http://127.0.0.1:${otherPort}/doc`
      const start = mainRequests.length
      replies.push(
        { name: 'subagent', arguments: JSON.stringify({
          subagent_type: 'explore', description: '核对发布说明', prompt: '查找并核对原文', background: false
        }) },
        { name: 'web_search', arguments: JSON.stringify({ queries: ['child evidence'] }) },
        { name: 'web_fetch', arguments: JSON.stringify({ url: documentUrl }) },
        'child-done'
      )
      expect(await turn('deepseek')).toContain('subagent')
      const childTools = toolNamesOf(mainRequests[start + 1])
      expect(childTools).toContain('web_search')
      expect(childTools).toContain('web_fetch')
      expect(childTools).not.toContain('bash')
      expect(JSON.stringify(mainRequests[start + 2])).toContain(documentUrl)
      expect(JSON.stringify(mainRequests[start + 3])).toContain('DOCUMENT_READ_MARKER')
      expect(documentReads).toBe(1)
      expect(sideRequests).toHaveLength(4)
      expect(sideRequests[3].body).toContain('child evidence')
      expect(sideRequests[3].body).not.toContain('HISTORY_ONLY_MARKER')
      const total = await usageFor('deepseek')
      expect(total?.points.reduce((sum, point) => sum + point.tokens, 0)).toBe(1500)
      expect(engine.events.filter((e) => e.method === 'approval.request')).toHaveLength(0)

      // 5. 关闭原生联网总开关：两者均撤下
      expect((await engine.send('session.defaults.set', { nativeWebEnabled: false })).error).toBeUndefined()
      const done3 = engine.waitEvent('run.completed', (p) => p.sessionId === session.id)
      expect((await engine.send('agent.submit', {
        sessionId: session.id,
        text: 'hello disabled',
        provider: 'custom/other',
        model: 'm-other'
      })).error).toBeUndefined()
      await done3
      expect(toolNamesOf(otherRequests[1])).not.toContain('web_search')
      expect(toolNamesOf(otherRequests[1])).not.toContain('web_fetch')
    } finally {
      await engine.stop()
      await closeLoopback(mockDeepSeek)
      await closeLoopback(mockChat)
      await closeLoopback(otherModel)
      await closeLoopback(proxy)
    }
  })
})
