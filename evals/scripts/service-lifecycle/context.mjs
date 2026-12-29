// 检查下一轮真实出站请求，独立于转录和客户端界面。
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { probe } from './loopback.mjs'
import { bashTool } from './clients.mjs'

const path = '/tmp/work/records.txt'
const data = Array.from({ length: 96 }, (_, i) => 'OLD_ROW_' + String(i).padStart(3, '0') + ' ' + 'v'.repeat(115) + '\n').join('')
writeFileSync(path, data)
const observed = { fileBytes: Buffer.byteLength(data), requests: [], results: {} }
const digest = text => createHash('sha256').update(text).digest('hex')
const count = (text, marker) => text.split(marker).length - 1
const bytes = obj => Buffer.byteLength(JSON.stringify(obj))

async function* context(tools) {
  const read = tools.find(t => t.name.toLowerCase() === 'read')
  const { call: bash } = bashTool(tools, 'Show records')
  const key = 'path' in read.parameters.properties ? 'path' : 'file_path'
  const native = (args = {}) => ({ name: read.name, args: { [key]: path, ...args } })
  const cat = bash('cat ' + path)
  assert((yield native()).includes('OLD_ROW_095'))
  yield native()
  yield cat
  yield cat
  yield native({ offset: 25, limit: 2 })
  // 两轮之间模拟等长外部改写。
  writeFileSync(path, data.replaceAll('OLD_ROW_', 'NEW_ROW_'))
  assert((yield native()).includes('NEW_ROW_095'))
  yield native()
  for (let i = 0; i < 5; i++) yield bash('echo step-' + i)
}

function inspect(body, requestBytes) {
  const messages = body.messages
  const tools = messages.filter(m => m.role === 'tool')
  const unchanged = []
  const sent = []
  for (const msg of tools) {
    const id = msg.tool_call_id
    const result = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
    const sha256 = digest(result)
    observed.results[id] ??= { bytes: Buffer.byteLength(result), sha256, old: count(result, 'OLD_ROW_'),
      current: count(result, 'NEW_ROW_'), ...result.length < 420 && { sample: result } }
    sent.push(id)
    if (observed.results[id].sha256 === sha256) unchanged.push(id)
  }
  const thoughts = messages.filter(m => m.role === 'assistant' && m.reasoning_content).map(m => m.reasoning_content)
  observed.requests.push({ requestBytes, messageBytes: bytes(messages), toolsBytes: bytes(body.tools),
    resultBytes: tools.reduce((sum, t) => sum + bytes(t.content), 0), sent, unchanged, thoughts })
}
await probe(context, observed, { inspect, reasoning: true })
