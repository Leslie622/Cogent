// The mock supplies only tool decisions. Every result comes back on an actual HTTP request.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { launch, model } from './clients.mjs'

export async function probe(scenario, observed, { inspect = () => {}, reasoning = false, followups = 0, timing = false } = {}) {
  const name = process.argv[2]
  const trace = []
  let steps, finished = false
  let last = []
  const clock = () => performance.now()
  let launched, sent
  const server = createServer(async (req, res) => {
    try {
      if (timing) {
        const received = clock()
        if (sent === undefined) {
          assert.equal(last.length, 0)
          observed.startupMs = received - launched
        } else {
          assert.equal(last.length, 1)
          observed.intervals.push({ id: last[0].id, sent, received })
        }
        res.once('finish', () => { sent = clock() })
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks)
      const body = JSON.parse(raw)
      if (finished) {
        observed.afterStop ??= []
        assert(observed.afterStop.length < followups, 'Unexpected additional request after stop')
        const { role, content } = body.messages.at(-1)
        observed.afterStop.push({ role, preview: JSON.stringify(content)?.slice(0, 360) })
      }
      assert.equal(body.model, model)
      assert.equal(body.reasoning_effort, 'low')
      const tools = body.tools.map(t => t.function)
      steps ??= scenario(tools)
      const outputs = last.map(call => {
        const replies = body.messages.filter(m => m.role === 'tool' && m.tool_call_id === call.id)
        assert.equal(replies.length, 1, 'Expected one reply for ' + call.id)
        const value = replies[0].content
        const result = typeof value === 'string' ? value : JSON.stringify(value)
        trace.push({ ...call, chars: result.length, result: result.length < 600 ? result : [result.slice(0, 160), result.slice(-240)] })
        return result
      })
      inspect(body, raw.length)
      const next = await steps.next(outputs.length === 1 ? outputs[0] : outputs)
      const finish = next.done ? 'stop' : 'tool_calls'
      finished = next.done
      const id = 'call_' + (trace.length + 1 + (observed.afterStop?.length ?? 0))
      const calls = next.done ? [] : [next.value].flat()
      last = calls.map((call, i) => ({ id: 'call_' + (trace.length + i + 1), ...call }))
      const delta = next.done ? { role: 'assistant', content: 'Done.' } : {
        role: 'assistant', tool_calls: last.map((call, index) => ({ index, type: 'function', id: call.id,
          function: { name: call.name, arguments: JSON.stringify(call.args) } }))
      }
      const meta = { id: 'chatcmpl-' + id, model, created: Math.floor(Date.now()/1000) }
      const usage = { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }
      const thought = reasoning && !finished ? { reasoning_content: 'REASON_' + id } : {}
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ...meta, object: 'chat.completion', choices: [{ index: 0, message: { ...thought, ...delta }, finish_reason: finish }], usage }))
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const end = {}
        for (const part of [...(thought.reasoning_content ? [thought] : []), delta, end]) {
          const done = part === end
          const chunk = { ...meta, object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: part, finish_reason: done ? finish : null }], ...(done && { usage }) }
          res.write('data: ' + JSON.stringify(chunk) + '\n\n')
        }
        res.end('data: [DONE]\n\n')
      }
    } catch (e) {
      console.error(name, e, trace.slice(-2))
      process.exit(1)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  if (timing) {
    observed.intervals = []
    launched = clock()
  }
  const child = launch(name, 'http://127.0.0.1:' + server.address().port + '/v1')
  let log = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', buf => { log = (log + buf).slice(-1600) })
  const [code] = await once(child, 'close')
  server.close()
  if (code !== 0 || !finished) throw new Error('client incomplete ' + code + ' ' + log)
  console.log(JSON.stringify({ name, node: process.version, observed, trace }))
}
