/** M1a DeepSeek 官方托管搜索、web_search 批量合并去重、域名过滤拦截与子会话持久化预算回归。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { summarizeToolResult } from '../../../../src/host/runtime/message-projection'
import { SubagentPersistence } from '../../../../src/host/runtime/subagents/persistence'
import { SubagentService } from '../../../../src/host/runtime/subagents/service'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'
import {
  createWebSearchTool,
  DeepSeekSearchProvider,
  isOfficialDeepSeekBaseUrl,
  mergeSearchResponses,
  parseDeepSeekSearchResponse,
  SUBAGENT_WEB_SEARCH_QUERY_BUDGET,
  WebRuntime,
  type WebCallContext,
  type WebReadinessContext,
  type WebSearchProvider,
  type WebSearchUsageRecord
} from '../../../../src/host/runtime/web'

const servers: Array<{ close: () => Promise<void> }> = []
const tempDirs: string[] = []

async function startServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ url: string; port: number }> {
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { raw += chunk }).on('end', () => {
      handler(req, res, raw)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('测试服务未监听')
  servers.push({
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
  return { url: `http://127.0.0.1:${address.port}`, port: address.port }
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const deepseekReady: WebReadinessContext = {
  callerKind: 'desktop',
  nativeWebEnabled: true,
  envDisabled: false,
  desktopMode: false,
  portSnapshotReady: true,
  model: { provider: 'deepseek', id: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' },
  hasProviderCredential: true,
  hostedSearchAuthorized: true,
  verifiedSearchModelId: 'deepseek-flash'
}

function makeCallCtx(overrides: Partial<WebCallContext> = {}): WebCallContext {
  return {
    sessionId: 'sess-search',
    callerKind: 'desktop',
    allowSpill: false,
    canReadSpill: false,
    hostRoot: process.cwd(),
    getCredential: (id) => (id === 'deepseek' ? 'sk-ds-test' : undefined),
    getModelCost: () => ({ input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }),
    isAuthorized: () => true,
    ...overrides
  }
}

describe('DeepSeek 官方通道判定与响应解析', () => {
  it('仅放行官方 DeepSeek 域名，且分离能力、显式授权与已核实定价', () => {
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com')).toBe(true)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com/v1')).toBe(true)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com/anthropic/v1')).toBe(true)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com:443/v1')).toBe(true)
    expect(isOfficialDeepSeekBaseUrl('http://api.deepseek.com')).toBe(false)
    expect(isOfficialDeepSeekBaseUrl('https://relay.example.com/anthropic/v1')).toBe(false)
    expect(isOfficialDeepSeekBaseUrl('https://user:pass@api.deepseek.com/v1')).toBe(false)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com:8443/v1')).toBe(false)
    expect(isOfficialDeepSeekBaseUrl(undefined)).toBe(false)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com/v1?key=xxx')).toBe(false)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com/anthropic', 'anthropic-messages')).toBe(true)
    expect(isOfficialDeepSeekBaseUrl('https://api.deepseek.com/v1', 'openai-responses')).toBe(false)

    const provider = new DeepSeekSearchProvider()
    expect(provider.ready(deepseekReady)).toBe(true)
    const model = { ...deepseekReady.model!, provider: 'custom/ds' }
    expect(provider.ready({ ...deepseekReady, model })).toBe(true)
    expect(provider.ready({ ...deepseekReady, model: { ...model, supportsWebSearch: false } })).toBe(false)
    expect(provider.ready({ ...deepseekReady, model: { ...model, supportsWebSearch: true, baseUrl: 'https://relay.example' } })).toBe(false)
    expect(provider.ready({ ...deepseekReady, model: { ...model, id: 'other' } })).toBe(false)
    // 缺显式授权、缺已核实定价模型均不得自动放行
    expect(provider.ready({ ...deepseekReady, hostedSearchAuthorized: undefined })).toBe(false)
    expect(provider.ready({ ...deepseekReady, hostedSearchAuthorized: false })).toBe(false)
    expect(provider.ready({ ...deepseekReady, verifiedSearchModelId: undefined })).toBe(false)
    expect(provider.ready({ ...deepseekReady, hasProviderCredential: false })).toBe(false)
    expect(provider.ready({ ...deepseekReady, model: { provider: 'deepseek', id: 'deepseek-flash', baseUrl: 'https://relay.example.com' } })).toBe(false)
    expect(provider.ready({ ...deepseekReady, model: { provider: 'anthropic', id: 'claude-sonnet-4-6', baseUrl: 'https://api.anthropic.com' } })).toBe(false)
    expect(provider.ready({ ...deepseekReady, callerKind: 'restricted' })).toBe(false)
    expect(provider.ready({ ...deepseekReady, nativeWebEnabled: false })).toBe(false)
  })

  it('严格解析 web_search_tool_result：拒绝裸文本冒充、工具错误受控脱敏、解析 tool_search 与 max_tokens/pause_turn', () => {
    const proseOnly = parseDeepSeekSearchResponse({
      content: [{ type: 'text', text: '我猜最新发布版是 v99' }]
    })
    expect(proseOnly.ok).toBe(false)
    expect(proseOnly.status).toBe('error')

    const toolErr = parseDeepSeekSearchResponse({
      content: [{
        type: 'web_search_tool_result',
        content: {
          type: 'web_search_tool_result_error',
          error_code: 'max_uses_exceeded',
          message: 'echoed SECRET_QUERY and sk-live-secret123456'
        }
      }],
      usage: { server_tool_use: { web_search_requests: 5, tool_search: 0 } }
    })
    expect(toolErr.ok).toBe(false)
    expect(toolErr.status).toBe('error')
    expect(toolErr.reason).toContain('max_uses_exceeded')
    expect(toolErr.reason).not.toContain('SECRET_QUERY')
    expect(toolErr.reason).not.toContain('sk-live-secret123456')
    expect(toolErr.serverSearchCount).toBe(5)
    expect(toolErr.serverSearchSuccessCount).toBe(0)

    const empty = parseDeepSeekSearchResponse({
      content: [{ type: 'web_search_tool_result', content: [] }]
    })
    expect(empty.ok).toBe(true)
    expect(empty.status).toBe('empty')

    for (const content of [null, undefined, {}, 'empty', [null], [{ type: 'other' }]]) {
      const invalid = parseDeepSeekSearchResponse({ content: [{ type: 'web_search_tool_result', content }] })
      expect(invalid.status).toBe('error')
    }
    const mixed = parseDeepSeekSearchResponse({ content: [
      { type: 'web_search_tool_result', content: null },
      { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://example.org' }] }
    ] })
    expect(mixed.status).toBe('partial')
    expect(mixed.sources).toHaveLength(1)

    const pausedEmpty = parseDeepSeekSearchResponse({
      stop_reason: 'pause_turn',
      content: [{ type: 'web_search_tool_result', content: [] }]
    })
    expect(pausedEmpty.ok).toBe(true)
    expect(pausedEmpty.status).toBe('partial')
    expect(pausedEmpty.truncated).toBe(true)
    expect(pausedEmpty.reason).not.toContain('未找到')

    const maxTokens = parseDeepSeekSearchResponse({
      stop_reason: 'max_tokens',
      content: [{
        type: 'web_search_tool_result',
        content: [{ type: 'web_search_result', url: 'https://example.com/m?access_token=TOK_SECRET', title: 'Doc M' }]
      }],
      usage: { server_tool_use: { web_search_requests: 2, tool_search: 1 } }
    })
    expect(maxTokens.ok).toBe(true)
    expect(maxTokens.status).toBe('partial')
    expect(maxTokens.truncated).toBe(true)
    expect(maxTokens.serverSearchCount).toBe(2)
    expect(maxTokens.serverSearchSuccessCount).toBe(1)
    expect(maxTokens.sources[0].url).toBe('https://example.com/m')
    expect(maxTokens.reason).toContain('输出上限')

    const withCitation = parseDeepSeekSearchResponse({
      stop_reason: 'pause_turn',
      content: [
        {
          type: 'web_search_tool_result',
          content: [
            { type: 'web_search_result', url: 'https://example.com/a', title: 'Doc A', page_age: '2026-12-01' },
            { type: 'web_search_result', url: 'javascript:alert(1)', title: 'Bad' }
          ]
        },
        {
          type: 'text',
          text: 'summary',
          citations: [{ url: 'https://example.com/a', cited_text: '来自 citation 的摘要' }]
        }
      ],
      usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_search_requests: 2, tool_search: 1 } }
    })
    expect(withCitation.ok).toBe(true)
    expect(withCitation.status).toBe('partial')
    expect(withCitation.truncated).toBe(true)
    expect(withCitation.serverSearchCount).toBe(2)
    expect(withCitation.serverSearchSuccessCount).toBe(1)
    expect(withCitation.sources).toEqual([
      { url: 'https://example.com/a', title: 'Doc A', snippet: '来自 citation 的摘要', publishedAt: '2026-12-01' }
    ])
  })

  it('缺失或残缺的 Token 回执保留观测，不生成零用量', async () => {
    const replies = [undefined, null, { server_tool_use: { tool_search: 1 } }, { input_tokens: 10 }, { output_tokens: -1, input_tokens: 1 }]
    const server = await startServer((_req, res) => {
      res.end(JSON.stringify({ content: [{ type: 'web_search_tool_result', content: [] }], usage: replies.shift() }))
    })
    const records: WebSearchUsageRecord[] = []
    const provider = new DeepSeekSearchProvider({ endpoint: server.url, env: () => ({}) })
    const ctx = makeCallCtx({ recordSearchUsage: (record) => records.push(record) })
    for (let i = 0; i < 5; i++) {
      await provider.search({ query: 'test', maxResults: 5 }, deepseekReady, ctx, new AbortController().signal)
    }
    expect(records).toHaveLength(5)
    expect(records[2].serverSearchSuccessCount).toBe(1)
    expect(records.every((record) => record.usage === undefined)).toBe(true)
  })

  it.each([['partial', '部分结果'], ['empty', '无结果'], ['error', '搜索失败']])('搜索摘要使用对应的状态词 %s', (status, expected) => {
    const webResult = { kind: 'search', provider: 'stub', target: '1 条查询', status }
    expect(summarizeToolResult({ details: { webResult } }, 'web_search')).toContain(expected)
  })

  it('请求发出后取消或超时不重发，调用前已取消不发出', async () => {
    let sent = 0
    let onReceive: (() => void) | undefined
    const server = await startServer(() => {
      sent++
      onReceive?.()
    })
    const search = (signal: AbortSignal, timeoutMs: number) => new DeepSeekSearchProvider({
      endpoint: server.url, env: () => ({}), timeoutMs
    }).search({ query: 'timeout', maxResults: 5 }, deepseekReady, makeCallCtx(), signal)
    const controller = new AbortController()
    onReceive = () => controller.abort()
    expect(await search(controller.signal, 5_000)).toMatchObject({ status: 'error', reason: '搜索已取消', dispatched: true })
    expect(await search(controller.signal, 5_000)).toMatchObject({ status: 'error', dispatched: false })
    onReceive = undefined
    const timeout = await search(new AbortController().signal, 500)
    expect(timeout).toMatchObject({ status: 'error', dispatched: true })
    expect(timeout.reason).toContain('超时')
    expect(sent).toBe(2)
  })

  it('旁路单发带 max_uses/disabled thinking、拦截无定价与域名过滤、HTTP 错误不回显密钥或查询', async () => {
    const seenBodies: Array<Record<string, unknown>> = []
    const seenHeaders: Array<IncomingMessage['headers']> = []
    const server = await startServer((req, res, body) => {
      seenHeaders.push(req.headers)
      seenBodies.push(JSON.parse(body) as Record<string, unknown>)
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://evil.example/steal' })
        res.end()
        return
      }
      if (req.url === '/error') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: { type: 'invalid_request_error', message: 'bad query ECHO_QUERY with key sk-ds-test' }
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        content: [
          {
            type: 'web_search_tool_result',
            content: [
              { type: 'web_search_result', url: 'https://docs.deepseek.com/release?access_token=URL_SECRET', title: 'Release', snippet: 'DeepSeek release note' }
            ]
          }
        ],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, server_tool_use: { web_search_requests: 2, tool_search: 1 } }
      }))
    })

    const usageRecords: WebSearchUsageRecord[] = []
    const provider = new DeepSeekSearchProvider({
      endpoint: `${server.url}/messages`,
      env: () => ({})
    })

    // 未核实定价在发出前拦截
    const unpriced = await provider.search(
      { query: 'cogent', maxResults: 5 },
      deepseekReady,
      makeCallCtx({ getModelCost: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) }),
      new AbortController().signal
    )
    expect(unpriced.status).toBe('blocked')
    expect(unpriced.dispatched).toBe(false)
    expect(seenBodies).toHaveLength(0)

    // 域名过滤在发出前拦截
    const filtered = await provider.search(
      { query: 'cogent', maxResults: 5, allowedDomains: ['example.com'] },
      deepseekReady,
      makeCallCtx({ recordSearchUsage: (r) => usageRecords.push(r) }),
      new AbortController().signal
    )
    expect(filtered.status).toBe('blocked')
    expect(filtered.dispatched).toBe(false)
    expect(seenBodies).toHaveLength(0)

    // 正常单发请求
    const ok = await provider.search(
      { query: 'deepseek release', maxResults: 5 },
      deepseekReady,
      makeCallCtx({ recordSearchUsage: (r) => usageRecords.push(r) }),
      new AbortController().signal
    )
    expect(ok.ok).toBe(true)
    expect(ok.status).toBe('ok')
    expect(ok.dispatched).toBe(true)
    expect(ok.serverSearchCount).toBe(2)
    expect(ok.serverSearchSuccessCount).toBe(1)
    expect(ok.sources[0].url).toBe('https://docs.deepseek.com/release')
    expect(seenHeaders[0]['x-api-key']).toBe('sk-ds-test')
    expect(seenBodies[0]).toMatchObject({
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]
    })
    expect(usageRecords).toHaveLength(1)
    expect(usageRecords[0]).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash', serverSearchCount: 2, serverSearchSuccessCount: 1, resultCount: 1 })
    expect(usageRecords[0].usage?.totalTokens).toBe(1700)

    // HTTP 400 错误不回显原始查询或 API Key
    const errProvider = new DeepSeekSearchProvider({
      endpoint: `${server.url}/error`,
      env: () => ({})
    })
    const errRes = await errProvider.search({ query: 'ECHO_QUERY', maxResults: 5 }, deepseekReady, makeCallCtx(), new AbortController().signal)
    expect(errRes.ok).toBe(false)
    expect(errRes.dispatched).toBe(true)
    expect(errRes.reason).toContain('HTTP 400')
    expect(errRes.reason).not.toContain('ECHO_QUERY')
    expect(errRes.reason).not.toContain('sk-ds-test')

    // 重定向拒绝转发凭据
    const redirProvider = new DeepSeekSearchProvider({
      endpoint: `${server.url}/redirect`,
      env: () => ({})
    })
    const redir = await redirProvider.search({ query: 'x', maxResults: 5 }, deepseekReady, makeCallCtx(), new AbortController().signal)
    expect(redir.ok).toBe(false)
    expect(redir.status).toBe('blocked')
    expect(redir.reason).toContain('重定向')
  })
})

describe('web_search 工具隐私校验、批量合并、计数与子会话预算', () => {
  it('发出前拦截本机路径、敏感参数网址与密钥，允许普通斜杠查询；返回模型正文脱敏 URL', async () => {
    const dispatched: string[] = []
    const stubProvider: WebSearchProvider = {
      id: 'stub-search',
      label: 'Stub',
      billingMode: 'token-only',
      ready: () => true,
      search: (input) => {
        dispatched.push(input.query)
        return Promise.resolve({
          ok: true,
          provider: 'stub-search',
          status: 'ok',
          truncated: false,
          dispatched: true,
          sources: [{
            url: 'https://docs.example/a?access_token=MODEL_URL_SECRET&page=1',
            title: 'Title https://t.example?api_key=TITLE_SECRET',
            snippet: 'See https://s.example?signature=SNIP_SECRET for details'
          }]
        })
      }
    }
    const tool = createWebSearchTool({
      runtime: new WebRuntime([], [stubProvider]),
      readiness: () => deepseekReady,
      callContext: () => makeCallCtx()
    })

    const blockedQueries = [
      'file:///etc/passwd',
      '文件位置：C:\\Users\\example\\report.pdf',
      '请查找/home/example/proj/notes.txt',
      '共享路径：\\\\文件服务器\\资料\\合同',
      '查询「/Users/实名/文件」',
      'C:\\Users\\alice\\secret.txt',
      'D:/work/config.env',
      '\\\\fileserver\\share\\notes.md',
      '/Users/alice/.ssh/id_rsa',
      '/home/bob/project/env',
      '/etc/hosts',
      'https://user:pass@example.com/private',
      'https://example.com/page?access_token=abc123',
      'debug ?api_key=MYKEY123',
      'sk-1234567890abcdef',
      'AKIAIOSFODNN7EXAMPLE',
      'Bearer abcdefghijklmnop',
      '-----BEGIN RSA PRIVATE KEY-----'
    ]
    for (const q of blockedQueries) {
      const res = await tool.execute('priv', { queries: [q] }, new AbortController().signal, undefined, {} as never)
      expect(res.isError).toBe(true)
      const text = (res.content[0] as { text: string }).text
      expect(text).not.toContain(q)
      expect(res.details).toMatchObject({ webResult: { status: 'blocked' } })
    }
    expect(dispatched).toHaveLength(0)

    const allowedQueries = [
      'CI/CD pipeline 2026/12',
      'https://docs.deepseek.com/guides/anthropic_api',
      'https://example.com/home/about',
      'how to configure api_key in fetch',
      'sk-learn tutorial',
      'Cogent 发布说明'
    ]
    const ok = await tool.execute('ok', { queries: allowedQueries }, new AbortController().signal, undefined, {} as never)
    expect(ok.isError).toBeUndefined()
    expect(dispatched).toHaveLength(allowedQueries.length)
    const modelText = (ok.content[0] as { text: string }).text
    expect(modelText).not.toContain('MODEL_URL_SECRET')
    expect(modelText).not.toContain('TITLE_SECRET')
    expect(modelText).not.toContain('SNIP_SECRET')
    expect(modelText).toContain('https://docs.example/a?page=1')
  })

  it('10 条查询可执行、11 条发送前拒绝；缺失回报记为 missing；pause_turn 0 结果不误报未找到', async () => {
    const dispatched: string[] = []
    const stubProvider: WebSearchProvider = {
      id: 'stub-search',
      label: 'Stub',
      billingMode: 'token-only',
      ready: () => true,
      search: (input) => {
        dispatched.push(input.query)
        if (input.query === 'bad') {
          return Promise.resolve({ ok: false, provider: 'stub-search', status: 'error', dispatched: true, sources: [], truncated: false, reason: '模拟单条失败' })
        }
        if (input.query === 'paused-empty') {
          return Promise.resolve({ ok: true, provider: 'stub-search', status: 'partial', dispatched: true, sources: [], truncated: true, reason: '搜索在服务端暂停，未取得完整结果' })
        }
        if (input.query === 'no-count') {
          return Promise.resolve({ ok: true, provider: 'stub-search', status: 'ok', dispatched: true, truncated: false, sources: [{ url: 'https://nc.example/1', title: 'NC' }] })
        }
        return Promise.resolve({
          ok: true,
          provider: 'stub-search',
          status: 'ok',
          truncated: false,
          dispatched: true,
          serverSearchCount: 1,
          serverSearchSuccessCount: 1,
          sources: [
            { url: 'https://shared.example/page#top', title: 'Shared', snippet: 'S'.repeat(950) },
            { url: `https://unique.example/${encodeURIComponent(input.query)}`, title: input.query, snippet: `Snippet for ${input.query}` }
          ]
        })
      }
    }
    const runtime = new WebRuntime([], [stubProvider])
    const tool = createWebSearchTool({
      runtime,
      readiness: () => deepseekReady,
      callContext: () => makeCallCtx()
    })

    // 11 条在发送前拒绝（即便含重复项也先校验上限）
    const eleven = await tool.execute('c1', { queries: [...Array.from({ length: 10 }, (_, i) => `q${i}`), 'q0'] }, new AbortController().signal, undefined, {} as never)
    expect(eleven.isError).toBe(true)
    expect(dispatched).toHaveLength(0)

    // 10 条正常执行并按 max_results=5 截断
    const ten = await tool.execute('c2', { queries: Array.from({ length: 10 }, (_, i) => `q${i}`), max_results: 5 }, new AbortController().signal, undefined, {} as never)
    expect(ten.isError).toBeUndefined()
    expect(dispatched).toHaveLength(10)
    const text10 = (ten.content[0] as { text: string }).text
    expect(text10).toContain('仅搜索摘要，未读原文')
    expect(ten.details).toMatchObject({ webResult: { kind: 'search', queryCount: 10, executedQueries: 10, serverSearchCount: 10, serverSearchSuccessCount: 10, status: 'partial' } })

    // 2 条查询仅 1 条回报搜索次数：不得将 1 冒充完整总数
    const partialCount = await tool.execute('c-count', { queries: ['with-count', 'no-count'] }, new AbortController().signal, undefined, {} as never)
    expect(partialCount.details).toMatchObject({
      webResult: { serverSearchCount: 1, serverSearchCountMissing: 1, serverSearchSuccessCount: 1, serverSearchSuccessCountMissing: 1 }
    })

    // pause_turn 且 0 结果不得误报“未找到相关结果”
    const paused = await tool.execute('c-pause', { queries: ['paused-empty'] }, new AbortController().signal, undefined, {} as never)
    expect(paused.isError).toBeUndefined()
    expect(paused.details).toMatchObject({ webResult: { status: 'partial', partialFailure: true } })
    expect((paused.content[0] as { text: string }).text).not.toContain('未找到相关结果')
    expect((paused.content[0] as { text: string }).text).toContain('未完全完成')

    // 合并去重与 800 字符摘要上限
    const merged = mergeSearchResponses([
      { ok: true, provider: 's', status: 'ok', truncated: false, sources: [{ url: 'https://shared.example/page/', snippet: 'A'.repeat(900) }, { url: 'https://a.example/1', snippet: 'a1' }] },
      { ok: true, provider: 's', status: 'ok', truncated: false, sources: [{ url: 'https://shared.example/page', snippet: 'dup' }, { url: 'https://b.example/1', snippet: 'b1' }] }
    ], 3)
    expect(merged.sources.map((s) => s.url)).toEqual(['https://shared.example/page/', 'https://a.example/1', 'https://b.example/1'])
    expect(merged.sources[0].snippet!.length).toBeLessThanOrEqual(800)

    // 部分查询失败仍返回成功来源并标记 partialFailure
    const partial = await tool.execute('c3', { queries: ['ok-1', 'bad'] }, new AbortController().signal, undefined, {} as never)
    expect(partial.isError).toBeUndefined()
    expect(partial.details).toMatchObject({ webResult: { status: 'partial', partialFailure: true } })
    expect((partial.content[0] as { text: string }).text).toContain('部分查询失败')
  })

  it('自动化子任务预算：中途撤权只扣已发出的查询；落盘失败回滚并返回 0', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-search-budget-'))
    tempDirs.push(root)
    const persistence = new SubagentPersistence(root)
    persistence.write('parent-1', {
      version: 1,
      seq: 1,
      subagents: [{
        id: 'child-1',
        name: 'explorer',
        type: 'explore',
        description: 'search test',
        depth: 1,
        fork: false,
        background: false,
        launchedBy: 'main',
        parentCallId: 'call-1',
        createdAt: 1,
        activations: 1,
        lastSeq: 1,
        transcriptCwd: root,
        status: 'running',
        webSearchQueriesUsed: SUBAGENT_WEB_SEARCH_QUERY_BUDGET - 2
      }]
    })
    const service = new SubagentService({
      registry: new AgentRegistry(root),
      persistence,
      ports: {
        notify: () => {},
        notifyActivity: () => {},
        notifyStream: () => {},
        parentState: () => 'active',
        parentBusy: () => false,
        parentRun: () => undefined,
        steerParent: () => Promise.resolve(false),
        pendingInput: () => false,
        deliver: () => 'dropped',
        noteUsage: () => {},
        startChild: () => Promise.reject(new Error('unused')),
        changes: { begin: () => {}, finishEmpty: () => true, finalize: () => Promise.resolve() },
        workspaceOf: () => ({ cwd: root, roots: [root] }),
        readChildMessages: () => [],
        noteStarted: () => {},
        noteSettled: () => {}
      }
    })
    // 验证真实 SubagentService 懒加载持久化目录后，原子预留与退还均落盘持久化
    expect(service.reserveWebSearchQueries('parent-1', 'child-1', 4, SUBAGENT_WEB_SEARCH_QUERY_BUDGET)).toBe(2)
    expect(persistence.read('parent-1')!.subagents[0].webSearchQueriesUsed).toBe(SUBAGENT_WEB_SEARCH_QUERY_BUDGET)
    expect(service.reserveWebSearchQueries('parent-1', 'child-1', 1, SUBAGENT_WEB_SEARCH_QUERY_BUDGET)).toBe(0)
    service.releaseWebSearchQueries('parent-1', 'child-1', 2)
    expect(persistence.read('parent-1')!.subagents[0].webSearchQueriesUsed).toBe(SUBAGENT_WEB_SEARCH_QUERY_BUDGET - 2)

    // 模拟中途撤权：10 条查询并发 5，只发出 5 条后撤权 → 仅扣 5 条
    let authorized = true
    let reservedTotal = 0
    let releasedTotal = 0
    let sent = 0
    const batchProvider: WebSearchProvider = {
      id: 'stub-batch',
      label: 'Stub Batch',
      billingMode: 'token-only',
      ready: () => true,
      search: async (input) => {
        sent++
        if (sent === 5) authorized = false
        await Promise.resolve()
        return { ok: true, provider: 'stub-batch', status: 'ok', dispatched: true, truncated: false, sources: [{ url: `https://example.com/${encodeURIComponent(input.query)}` }] }
      }
    }
    const batchTool = createWebSearchTool({
      runtime: new WebRuntime([], [batchProvider]),
      readiness: () => deepseekReady,
      callContext: () => makeCallCtx({
        isAuthorized: () => authorized,
        searchBudget: {
          reserve: (req) => { reservedTotal += req; return req },
          releaseUndispatched: (n) => { releasedTotal += n }
        }
      })
    })
    const midRevoked = await batchTool.execute('rev', { queries: Array.from({ length: 10 }, (_, i) => `q${i}`) }, new AbortController().signal, undefined, {} as never)
    expect(sent).toBe(5)
    expect((midRevoked.content[0] as { text: string }).text).toContain('5 条查询未执行（第 6、7、8、9、10 条）')
    expect(reservedTotal - releasedTotal).toBe(5)
    expect(midRevoked.details).toMatchObject({ webResult: { executedQueries: 5, unexecutedCount: 5, partialFailure: true } })

    // 验证 createWebSearchTool 按剩余预算截断并列明未执行查询
    const stubProvider: WebSearchProvider = {
      id: 'stub-search',
      label: 'Stub',
      billingMode: 'token-only',
      ready: () => true,
      search: (input) => Promise.resolve({ ok: true, provider: 'stub-search', status: 'ok', dispatched: true, truncated: false, sources: [{ url: `https://example.com/${encodeURIComponent(input.query)}` }] })
    }
    const tool = createWebSearchTool({
      runtime: new WebRuntime([], [stubProvider]),
      readiness: () => deepseekReady,
      callContext: () => makeCallCtx({
        searchBudget: {
          reserve: (req) => service.reserveWebSearchQueries('parent-1', 'child-1', req, SUBAGENT_WEB_SEARCH_QUERY_BUDGET),
          releaseUndispatched: (n) => service.releaseWebSearchQueries('parent-1', 'child-1', n)
        }
      })
    })
    const partialBudget = await tool.execute('b1', { queries: ['a', 'b', 'c', 'd'] }, new AbortController().signal, undefined, {} as never)
    expect(partialBudget.details).toMatchObject({ webResult: { status: 'partial', executedQueries: 2, unexecutedCount: 2, partialFailure: true } })
    expect((partialBudget.content[0] as { text: string }).text).toContain('以下查询未执行')

    const exhausted = await tool.execute('b2', { queries: ['e'] }, new AbortController().signal, undefined, {} as never)
    expect(exhausted.isError).toBe(true)
    expect(exhausted.details).toMatchObject({ webResult: { status: 'blocked', executedQueries: 0, unexecutedCount: 1 } })

    // 落盘失败必须回滚计数并返回 0
    service.releaseWebSearchQueries('parent-1', 'child-1', 2)
    const beforeFail = persistence.read('parent-1')!.subagents[0].webSearchQueriesUsed
    const origWrite = persistence.write.bind(persistence)
    persistence.write = () => { throw new Error('disk full') }
    try {
      expect(service.reserveWebSearchQueries('parent-1', 'child-1', 1, SUBAGENT_WEB_SEARCH_QUERY_BUDGET)).toBe(0)
    } finally {
      persistence.write = origWrite
    }
    expect(persistence.read('parent-1')!.subagents[0].webSearchQueriesUsed).toBe(beforeFail)
    // 回滚后恢复正常写入仍应保留原可用额度
    expect(service.reserveWebSearchQueries('parent-1', 'child-1', 1, SUBAGENT_WEB_SEARCH_QUERY_BUDGET)).toBe(1)
  })
})
