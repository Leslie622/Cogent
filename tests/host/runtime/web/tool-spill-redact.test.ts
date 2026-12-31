/** M0 预算转存、URL/Inspector 脱敏、配置迁移与子智能体可选声明回归。 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BusinessConfig } from '../../../../src/host/runtime/business-config'
import { builtinAgentDefinitions } from '../../../../src/host/runtime/subagents/definitions'
import { resolveChildToolSurface } from '../../../../src/host/runtime/subagents/policy'
import { spillTextToArtifact } from '../../../../src/host/runtime/tool-spill'
import { toolMeta } from '../../../../src/host/runtime/tool-meta'
import {
  redactSensitiveUrlsInText,
  sanitizeWebPayloadForInspect,
  sanitizeWebStreamChunksForInspect,
  sanitizeWebToolArgs,
  sanitizeWebToolResultForInspect,
  sanitizeWebTurnSnapshotForInspect
} from '../../../../src/host/runtime/web'
import { summarizeToolResult } from '../../../../src/host/runtime/message-projection'
import { stripUrlSensitiveQuery } from '../../../../src/shared/browser'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-web-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('24,000 字符正文预算与受控转存', () => {
  it('未超 24,000 原样返回，超限允许转存时落盘受控目录，不允许转存时仅留头尾', () => {
    const root = makeTempDir()
    const exact = 'a'.repeat(24_000)
    expect(spillTextToArtifact(exact, root, { sessionId: 'sess-1', label: '网页正文' }).truncated).toBe(false)

    const long = 'HEAD-' + 'x'.repeat(30_000) + '-TAIL'
    const spilled = spillTextToArtifact(long, root, { sessionId: 'sess-1', allowSpill: true, label: '网页正文' })
    expect(spilled.truncated).toBe(true)
    expect(spilled.artifactPath).toBeDefined()
    expect(spilled.artifactPath!.replaceAll('\\', '/')).toContain('tool-outputs/v1/owner-sess-1/')
    expect(existsSync(spilled.artifactPath!)).toBe(true)
    expect(readFileSync(spilled.artifactPath!, 'utf8')).toBe(long)

    const noSpill = spillTextToArtifact(long, root, { sessionId: 'sess-1', allowSpill: false, label: '网页正文' })
    expect(noSpill.truncated).toBe(true)
    expect(noSpill.artifactPath).toBeUndefined()
    expect(noSpill.text).toContain('HEAD-')
    expect(noSpill.text).toContain('-TAIL')
  })
})

describe('URL 与 Inspector 脱敏', () => {
  it('stripUrlSensitiveQuery 与 web toolMeta/Inspector 抹除凭据与敏感参数及网页正文', () => {
    const raw = 'https://user:pass@docs.example/page?api_key=K1&x-amz-signature=S1&key=AIza123&page=2#jwt=J1&tab=info'
    const cleaned = stripUrlSensitiveQuery(raw)
    expect(cleaned).toBe('https://docs.example/page?page=2#tab=info')
    expect(toolMeta('web_fetch')?.kind).toBe('read')
    expect(toolMeta('web_fetch')?.summarize({ url: raw })).not.toContain('K1')
    expect(toolMeta('web_fetch')?.summarize({ url: raw })).not.toContain('AIza123')
    expect(toolMeta('web_search')?.kind).toBe('read')
    expect(toolMeta('web_search')?.summarize({ queries: ['TOP_SECRET_QUERY'] })).toBe('web_search(1 条查询)')
    expect(sanitizeWebToolArgs({ queries: ['TOP_SECRET_QUERY'], allowed_domains: ['example.com'] })).toEqual({
      queryCount: 1,
      hasDomainFilter: true,
      omitted: 'web-search-queries-minimized'
    })

    expect(sanitizeWebToolArgs({ url: raw })).toEqual({ url: 'https://docs.example/page?page=2#tab=info' })
    const inspected = sanitizeWebToolResultForInspect({
      content: [{ type: 'text', text: 'SECRET_BODY_MARKER' }],
      details: { webResult: { kind: 'fetch', provider: 'local-http', target: raw, status: 'ok', httpStatus: 200, scope: 'public' } }
    }, false)
    expect(JSON.stringify(inspected)).not.toContain('SECRET_BODY_MARKER')
    expect(JSON.stringify(inspected)).not.toContain('AIza123')

    // api.request 观测副本脱敏（Anthropic 与 OpenAI Completions 形状），不修改原对象
    const payload = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'web_fetch', input: { url: raw } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'INTERNAL_WIKI_SECRET' }] }
      ]
    }
    const sanitized = sanitizeWebPayloadForInspect(payload)
    expect(JSON.stringify(sanitized)).not.toContain('INTERNAL_WIKI_SECRET')
    expect(JSON.stringify(sanitized)).not.toContain('AIza123')
    expect(JSON.stringify(payload)).toContain('INTERNAL_WIKI_SECRET')

    // 文本内嵌 URL 脱敏与 toolResult 摘要脱敏
    const textWithUrl = `网址：${raw}。已完成`
    expect(redactSensitiveUrlsInText(textWithUrl)).toBe('网址：https://docs.example/page?page=2#tab=info。已完成')
    const summary = summarizeToolResult({ content: [{ type: 'text', text: textWithUrl }] }, 'web_fetch')
    expect(summary).not.toContain('K1')
    expect(summary).not.toContain('AIza123')
    expect(summary).not.toContain('J1')
    const structuredSummary = summarizeToolResult({
      content: [{ type: 'text', text: '# Echo /guide?api\\_key=BODY_ECHO_SECRET' }],
      details: {
        webResult: {
          kind: 'fetch',
          provider: 'local-http',
          target: raw,
          status: 'ok',
          httpStatus: 200,
          scope: 'loopback',
          sources: [{ url: raw, title: '预览页' }]
        }
      }
    }, 'web_fetch')
    expect(structuredSummary).toContain('已读正文')
    expect(structuredSummary).toContain('预览页')
    expect(structuredSummary).not.toContain('BODY_ECHO_SECRET')
    expect(structuredSummary).not.toContain('AIza123')

    // turn.completed 快照脱敏
    const turn = {
      content: [
        { type: 'toolCall', name: 'web_fetch', arguments: { url: raw } },
        { type: 'toolCall', name: 'read', arguments: { path: 'src/index.ts' } }
      ]
    }
    const sanitizedTurn = sanitizeWebTurnSnapshotForInspect(turn)
    expect(JSON.stringify(sanitizedTurn)).not.toContain('AIza123')
    expect(JSON.stringify(sanitizedTurn)).toContain('src/index.ts')
    expect(JSON.stringify(turn)).toContain('AIza123')

    // api.stream 跨分片脱敏（Anthropic / OpenAI Completions / OpenAI Responses）
    const anthropicChunks = [
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu-1', name: 'web_fetch', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"url":"https://docs.example?tok' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'en=SPLIT_SECRET"}' } }
    ]
    const openaiChunks = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{"url":"https://docs.example?api_' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'key=OPENAI_SPLIT"}' } }] } }] }
    ]
    const responsesChunks = [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', name: 'web_fetch', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"url":"https://docs.example?key=RESP_SECRET"}' }
    ]
    expect(JSON.stringify(sanitizeWebStreamChunksForInspect(anthropicChunks))).not.toContain('SPLIT_SECRET')
    expect(JSON.stringify(sanitizeWebStreamChunksForInspect(openaiChunks))).not.toContain('OPENAI_SPLIT')
    expect(JSON.stringify(sanitizeWebStreamChunksForInspect(responsesChunks))).not.toContain('RESP_SECRET')
  })
})

describe('配置迁移、局部保存与 explore 可选声明', () => {
  it('旧 session-defaults.json 无字段兼容，局部更新权限档不重置 nativeWebEnabled', () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'session-defaults.json'), JSON.stringify({ version: 1, defaultPermissionMode: 'ask' }))
    const config = new BusinessConfig(root)
    expect(config.defaults.nativeWebEnabled).toBeUndefined()

    const disabled = config.setDefaults({ nativeWebEnabled: false })
    expect(disabled).toEqual({ defaultPermissionMode: 'ask', nativeWebEnabled: false })

    // 模拟设置页只提交 defaultPermissionMode
    const updatedMode = config.setDefaults({ defaultPermissionMode: 'auto' })
    expect(updatedMode).toEqual({ defaultPermissionMode: 'auto', nativeWebEnabled: false })

    // 重启后仍保留
    const reloaded = new BusinessConfig(root)
    expect(reloaded.defaults).toEqual({ defaultPermissionMode: 'auto', nativeWebEnabled: false })
  })

  it('explore 在缺少联网工具时仍可启动，且不会借可选声明扩大 MCP 权限', () => {
    const explore = builtinAgentDefinitions().find((item) => item.name === 'explore')!
    const withoutWeb = resolveChildToolSurface({
      parentTools: ['read', 'grep', 'find', 'ls', 'mcp__fs__write'],
      mcpServers: ['fs'],
      definition: explore,
      includeSubagent: false
    })
    expect(withoutWeb.unknown).toEqual([])
    expect(withoutWeb.tools).not.toContain('mcp__fs__write')
    expect(withoutWeb.excludeTools).toContain('mcp__*')

    const withWeb = resolveChildToolSurface({
      parentTools: ['read', 'grep', 'find', 'ls', 'web_fetch', 'mcp__fs__write'],
      mcpServers: ['fs'],
      definition: explore,
      includeSubagent: false
    })
    expect(withWeb.unknown).toEqual([])
    expect(withWeb.tools).toContain('web_fetch')
    expect(withWeb.tools).not.toContain('mcp__fs__write')
    expect(withWeb.excludeTools).toContain('mcp__*')
  })
})
