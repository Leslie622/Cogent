/** 真实 Host/pi 转录授权：用户链接、成功工具和产物声明；助手正文不能自证文件授权。 */
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ChatMessage, SessionSummary } from '../../src/protocol'
import type { FileDescriptor } from '../../src/shared/files'
import { findPiTranscriptFile } from '../../src/host/kernel/transcript'
import { chunk, closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine } from './_support/harness'

it('来源来自实际消息/成功工具，renderer自报引用不授信；转录截断撤销旧ID，恢复重启保留合法引用', async () => {
  const home = makeTempDir('cogent-source-home-'), cwd = makeTempDir('cogent-source-ws-'), external = makeTempDir('cogent-source-external-')
  const names = ['user.md', 'assistant.txt', 'tool.txt', 'output.txt', 'code.txt', 'unused.txt', 'failed.txt']
  const paths = Object.fromEntries(names.map(name => [name, join(external, name)]))
  for (const name of names.filter(name => name !== 'failed.txt')) writeFileSync(paths[name], `ACTUAL-BYTES:${name}`)
  const actions: Array<{ tool: string; args: object } | { text: string }> = [
    { tool: 'read', args: { path: paths['tool.txt'] } },
    { tool: 'read', args: { path: paths['failed.txt'] } },
    { tool: 'report_outputs', args: { deliverables: [{ path: paths['output.txt'] }] } },
    { text: `[助手](${paths['assistant.txt'].replaceAll('\\', '/')})\n\n\`[代码](${paths['code.txt'].replaceAll('\\', '/')})\`\n\n[unused]: ${paths['unused.txt'].replaceAll('\\', '/')}` }
  ]
  let call = 0
  const server = createServer((request, response) => {
    request.resume(); request.on('end', () => {
      const action = actions.shift()
      if (action === undefined) { response.writeHead(500); response.end('未预定动作'); return }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('tool' in action ?
        sse(chunk({ tool_calls: [{ index: 0, id: `source-call-${++call}`, type: 'function', function: { name: action.tool, arguments: JSON.stringify(action.args) } }] })) + sse(chunk({}, 'tool_calls')) :
        sse(chunk({ content: action.text })) + sse(chunk({}, 'stop')))
      response.end('data: [DONE]\n\n')
    })
  })
  const port = await listenLoopback(server)
  let engine = startEngine(home)
  const setup = async () => initEngine(engine, { client: 'file-source-test', providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }] })
  try {
    await setup()
    const sessionId = (await engine.send<SessionSummary>('session.create', { cwd, permissionMode: 'auto' })).result!.id
    const user = `[用户](${paths['user.md'].replaceAll('\\', '/')})`
    for (const path of Object.values(paths)) expect((await engine.send('files.resolve', { sessionId, rawTarget: path, references: [{ path }] })).error?.message).toContain('不在已授权')
    expect((await engine.send('agent.submit', { sessionId, text: user, model: 'mock', inputId: 'source-turn' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === sessionId)
    const messages = (await engine.send<{ messages: ChatMessage[] }>('session.messages', { sessionId })).result!.messages
    const turnId = messages.find(message => message.role === 'user')!.turnId!
    const other = (await engine.send<SessionSummary>('session.create', { cwd })).result!.id
    const descriptors: FileDescriptor[] = []
    for (const name of ['user.md', 'tool.txt', 'output.txt']) {
      const result = await engine.send<FileDescriptor>('files.resolve', { sessionId, turnId, rawTarget: paths[name] })
      expect(result.error, `${name}: ${JSON.stringify(result.error)}`).toBeUndefined()
      const descriptor = result.result!; descriptors.push(descriptor)
      const read = await engine.send<{ text: string }>('files.readText', { sessionId, fileId: descriptor.fileId, version: descriptor.version, operationId: crypto.randomUUID() })
      expect(read.result?.text).toBe(`ACTUAL-BYTES:${name}`)
      expect((await engine.send('files.resolve', { sessionId: other, rawTarget: paths[name] })).error?.message).toContain('不在已授权')
    }
    writeFileSync(paths['failed.txt'], 'late file does not retroactively make a failed read successful')
    // 助手正文里的链接、行内代码与引用定义都不能把外部路径变成可读来源。
    for (const name of ['assistant.txt', 'code.txt', 'unused.txt', 'failed.txt']) expect((await engine.send('files.resolve', { sessionId, turnId, rawTarget: paths[name] })).error?.message).toContain('不在已授权')
    const transcript = findPiTranscriptFile(cwd, home, sessionId)!, original = readFileSync(transcript, 'utf8')
    writeFileSync(transcript, original.split('\n')[0] + '\n')
    for (const descriptor of descriptors) {
      const blocked = await engine.send('files.readText', { sessionId, fileId: descriptor.fileId, version: descriptor.version, operationId: crypto.randomUUID() })
      expect(blocked.error?.message).toContain('回合不存在')
    }
    writeFileSync(transcript, original)
    await engine.stop(); engine = startEngine(home); await setup()
    for (const name of ['user.md', 'tool.txt', 'output.txt']) expect((await engine.send('files.resolve', { sessionId, turnId, rawTarget: paths[name] })).error).toBeUndefined()
    expect((await engine.send('files.resolve', { sessionId, turnId, rawTarget: paths['assistant.txt'] })).error?.message).toContain('不在已授权')
  } finally {
    await engine.stop(); await closeLoopback(server)
    for (const path of [home, cwd, external]) removeDir(path)
  }
}, 45_000)
