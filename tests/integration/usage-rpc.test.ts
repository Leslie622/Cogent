/** usage.sessions 与 usage.summary 的 RPC 参数形状：会话列表没有 bucket。 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { makeTempDir, removeDir, startEngine, type EngineHandle } from './_support/harness'
import { PROTOCOL_VERSION } from '../../src/protocol'

let root: string
let engine: EngineHandle

beforeAll(async () => {
  root = makeTempDir('cogent-usage-rpc-')
  engine = startEngine(root)
  await engine.send('initialize', { client: 'usage-rpc', protocolVersion: PROTOCOL_VERSION })
})

afterAll(async () => {
  await engine.stop()
  removeDir(root)
})

it('usage.sessions 不需要 bucket，summary 仍校验 bucket', async () => {
  const now = Date.now()
  const summary = await engine.send('usage.summary', { from: now - 86_400_000, to: now, bucket: 'hour', filters: {} })
  expect(summary.error).toBeUndefined()
  const sessions = await engine.send('usage.sessions', { from: now - 86_400_000, to: now, filters: {} })
  expect(sessions.error).toBeUndefined()
  expect(sessions.result).toMatchObject({ sessions: [], pending: 0, overview: { count: 0 } })
  const bad = await engine.send('usage.summary', { from: now - 86_400_000, to: now, bucket: 'bad', filters: {} })
  expect(bad.error?.message).toContain('bucket')
})
