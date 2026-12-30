/**
 * 后台 Shell 自动合成回合结算与淘汰回归（真 SessionManager + loopback SSE）。
 * 连续完成 21 次后台作业及自动通知回合后，内存终态记录应 <= 20 且全部结算为 done（无 delivering 滞留）。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { McpRuntimeManager } from '../../../../src/host/runtime/mcp/runtime'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'
import { SkillStore } from '../../../../src/host/runtime/skills/store'

vi.setConfig({ testTimeout: 60_000 })

const PROVIDER = 'custom/shell-delivery-e2e'
const MODEL = 'e2e-model'

interface Step { text?: string; calls?: Array<{ name: string; args: object }> }

let root: string
let ws: string
let hostRoot: string
let server: Server
let runtime: ModelRuntime
let mcpRuntime: McpRuntimeManager
let manager: SessionManager
let script: Step[]
let events: Array<{ method: string; params: unknown }>
let callSeq: number
let sessionId: string
let baseUrl: string
const savedRuntimeResourcesDir = process.env.COGENT_RUNTIME_RESOURCES_DIR

beforeEach(async () => {
  if (process.platform === 'win32') {
    process.env.COGENT_RUNTIME_RESOURCES_DIR = resolve('resources/runtime')
  }
  root = mkdtempSync(join(tmpdir(), 'cogent-shell-delivery-'))
  ws = join(root, 'ws')
  hostRoot = join(root, 'home')
  mkdirSync(ws)
  mkdirSync(hostRoot)
  script = []
  events = []
  callSeq = 0
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (part: Buffer) => { body += part.toString() })
    request.on('end', () => {
      const step = body.includes('"tools"') ? script.shift() : { text: '会话标题' }
      const frame = (delta: object, finish: string | null) => ({
        id: 'shell-delivery', object: 'chat.completion.chunk', created: 0, model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }]
      })
      const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (step?.calls !== undefined) {
        const tool_calls = step.calls.map((call, index) => ({
          index, id: `call-${callSeq++}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) }
        }))
        response.write(`data: ${JSON.stringify(frame({ role: 'assistant', tool_calls }, null))}\n\n`)
        response.write(`data: ${JSON.stringify({ ...frame({}, 'tool_calls'), usage })}\n\n`)
      } else {
        response.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: step?.text ?? '' }, null))}\n\n`)
        response.write(`data: ${JSON.stringify({ ...frame({}, 'stop'), usage })}\n\n`)
      }
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  runtime = await ModelRuntime.create({
    modelsPath: null, modelsStorePath: join(root, 'models-cache.json'), refreshOnCreate: false,
    credentials: { read: () => Promise.resolve(undefined), list: () => Promise.resolve([]), modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined) }
  })
  await runtime.setRuntimeApiKey(PROVIDER, 'test-key')
  const storage = new JsonStorageDriver(hostRoot)
  const mcpConfig = new McpConfigStore(hostRoot)
  mcpRuntime = new McpRuntimeManager({ config: mcpConfig, hostRoot })
  const registry = new AgentRegistry(hostRoot)
  manager = new SessionManager(
    new CredentialRegistry(),
    storage,
    (method, params) => { events.push({ method, params }) },
    new ProjectRegistry(storage),
    new ApprovalRegistry(hostRoot),
    mcpConfig,
    new SkillStore(hostRoot, join(hostRoot, 'agents')),
    new InspectStore(hostRoot),
    runtime,
    hostRoot,
    mcpRuntime,
    undefined,
    undefined,
    registry,
    true
  )
  manager.syncCustomProviders([{
    id: PROVIDER, name: 'Shell 结算回归', baseUrl, models: [],
    modelDefs: [{ id: MODEL, reasoning: false, input: ['text' as const], contextWindow: 128_000, maxTokens: 4_096 }]
  }], [])
  sessionId = manager.create({ cwd: ws, permissionMode: 'auto' }).id
})

afterEach(async () => {
  if (savedRuntimeResourcesDir === undefined) delete process.env.COGENT_RUNTIME_RESOURCES_DIR
  else process.env.COGENT_RUNTIME_RESOURCES_DIR = savedRuntimeResourcesDir
  await manager.shutdown()
  await mcpRuntime.disposeAll()
  server.closeAllConnections()
  await new Promise<void>((done) => { server.close(() => done()) })
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const terminals = () => events.filter((event) => event.method === 'run.completed' || event.method === 'run.failed')
const until = (assert: () => void): Promise<void> => vi.waitFor(assert, { timeout: 15_000 })

it('settles notification state to done and prunes terminal history after 21 synthetic turns', async () => {
  const service = manager.shellService!
  expect(service).toBeDefined()
  for (let i = 0; i < 21; i++) {
    // 明确让作业跨过首回合，避免机器负载影响「随工具结果带入」和「另起回合」的分界。
    const command = `while [ ! -f release-${i} ]; do sleep 0.05; done`
    script.push(
      { calls: [{ name: 'bash', args: { command, run_in_background: true } }] },
      { text: 'STARTED' },
      { text: 'RECEIVED' }
    )
    manager.submitInput({ sessionId, text: `start ${i}`, model: MODEL, provider: PROVIDER }, undefined, true)
    await until(() => expect(terminals().length).toBe(i * 2 + 1))
    writeFileSync(join(ws, `release-${i}`), '')
    await until(() => expect(terminals().length).toBe((i + 1) * 2))
  }
  const states = Array.from((service as unknown as { jobs: Map<string, { notificationState: string }> }).jobs.values())
    .map((job) => job.notificationState)
  expect(states).toEqual(Array(20).fill('done'))
  expect(events.filter(e => e.method === 'run.failed')).toHaveLength(0)
})
