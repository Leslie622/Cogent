/** 本地回环 OpenAI 兼容 SSE 模拟端点（M0 零 Token 离线验收共用）。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface MockToolCallSpec {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface MockCompletionReply {
  text?: string
  toolCalls?: MockToolCallSpec[]
  finishReason?: 'stop' | 'tool_calls' | 'length'
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    cost?: number
  }
  delayMs?: number
}

export interface MockEndpointRequest {
  url: string
  body: Record<string, unknown>
  rawBody: string
}

export interface MockEndpointHandle {
  baseUrl: string
  requests: MockEndpointRequest[]
  close(): Promise<void>
}

function writeSse(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

function isTitleRequest(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const text = messages
    .map((m) => (typeof m === 'object' && m !== null && 'content' in m ? String((m as { content?: unknown }).content) : ''))
    .join('\n')
  return /标题|title/i.test(text) && /简短|concise|summarize|生成/i.test(text)
}

export async function startMockEndpoint(
  handler: (req: MockEndpointRequest, index: number) => MockCompletionReply | Promise<MockCompletionReply>,
): Promise<MockEndpointHandle> {
  const requests: MockEndpointRequest[] = []
  let seq = 0

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid json' }))
          return
        }
        const entry: MockEndpointRequest = { url: req.url ?? '', body, rawBody }
        requests.push(entry)
        const idx = seq++

        const reply = await handler(entry, idx)
        if (reply.delayMs !== undefined && reply.delayMs > 0) {
          await new Promise((r) => setTimeout(r, reply.delayMs))
        }

        const isStream = body.stream !== false
        const usage = reply.usage ?? { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
        const finishReason = reply.finishReason ?? (reply.toolCalls && reply.toolCalls.length > 0 ? 'tool_calls' : 'stop')

        if (!isStream) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: `mock-${idx}`,
            object: 'chat.completion',
            created: 0,
            model: typeof body.model === 'string' ? body.model : 'mock-model',
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: reply.text ?? (isTitleRequest(body) ? '模拟标题' : 'OK'),
                ...(reply.toolCalls ? {
                  tool_calls: reply.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                } : {}),
              },
              finish_reason: finishReason,
            }],
            usage,
          }))
          return
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })

        if (reply.toolCalls && reply.toolCalls.length > 0) {
          for (let i = 0; i < reply.toolCalls.length; i += 1) {
            const tc = reply.toolCalls[i]!
            writeSse(res, {
              id: `mock-${idx}`,
              object: 'chat.completion.chunk',
              created: 0,
              model: typeof body.model === 'string' ? body.model : 'mock-model',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{
                    index: i,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  }],
                },
                finish_reason: null,
              }],
            })
          }
          writeSse(res, {
            id: `mock-${idx}`,
            object: 'chat.completion.chunk',
            created: 0,
            model: typeof body.model === 'string' ? body.model : 'mock-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage,
          })
        } else {
          const text = reply.text ?? '完成'
          writeSse(res, {
            id: `mock-${idx}`,
            object: 'chat.completion.chunk',
            created: 0,
            model: typeof body.model === 'string' ? body.model : 'mock-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
          })
          writeSse(res, {
            id: `mock-${idx}`,
            object: 'chat.completion.chunk',
            created: 0,
            model: typeof body.model === 'string' ? body.model : 'mock-model',
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage,
          })
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('模拟端点缺少 TCP 监听地址')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) { resolve(); return }
        server.close((err) => (err ? reject(err) : resolve()))
        server.closeAllConnections()
      }),
  }
}
