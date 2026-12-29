/** 真 Host + pi + 随包 Bash：干净 PATH 的第三方原文技能执行标准解释器，无系统 Git/Python/Node 依赖。 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { chunk, closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, sse, startEngine } from './_support/harness'

const runtime = resolve('resources/runtime/toolchain/win-x64')
const ready = process.platform === 'win32' && existsSync(join(runtime, 'bash/usr/bin/bash.exe'))

it.skipIf(!ready)('第三方技能不改原文，真实 Bash/标准名兜底可在干净 PATH 完成执行', async () => {
  const home = makeTempDir('cogent-bash-runtime-')
  const workspace = join(home, '工作区 空格'), skillDir = join(workspace, '.cogent/skills/third-party-bash')
  mkdirSync(skillDir, { recursive: true })
  const skillPath = join(skillDir, 'SKILL.md')
  const originalSkill = '---\nname: third-party-bash\ndescription: Test standard Bash skill execution\n---\nRun python3 original.py && node original.cjs using Bash.\n'
  writeFileSync(skillPath, originalSkill)
  writeFileSync(join(workspace, 'original.py'), 'import sys, json, docx, pypdf\nprint("PYTHON=" + sys.executable)\nprint("中文 参数")\n')
  writeFileSync(join(workspace, 'original.cjs'), 'console.log("NODE=" + process.execPath); require("docx");\n')
  const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages?: unknown[] }> = []
  const actions = [
    { name: 'skill', arguments: JSON.stringify({ name: 'third-party-bash' }) },
    { name: 'bash', arguments: JSON.stringify({ command: 'set -eu; test -n "$BASH_VERSION"; test -n "$TMPDIR"; f=$(mktemp /tmp/cogent-host.XXXXXX); trap \'rm -f "$f"\' EXIT; cat > "$f" <<\'COGENT\'\nb\na\nCOGENT\ntest "$(sort -T /tmp "$f" | head -n 1)" = a; find . -maxdepth 0 -type d; git --version; python3 original.py && node original.cjs' }) }
  ]
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8').on('data', (part: string) => { body += part })
    request.on('end', () => {
      requests.push(JSON.parse(body) as typeof requests[number])
      const action = actions.shift()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (action) response.end(sse(chunk({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: action }] })) + sse(chunk({}, 'tool_calls')) + 'data: [DONE]\n\n')
      else response.end(sse(chunk({ content: 'done' })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n')
    })
  })
  const engine = startEngine(home, {
    PATH: [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), join(home, 'Microsoft/WindowsApps')].join(';'),
    COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime'),
    BASH_ENV: join(home, 'forbidden.sh'),
    'BASH_FUNC_python3%%': '() { printf INJECTED_PYTHON; }'
  })
  writeFileSync(join(home, 'forbidden.sh'), 'exit 99\n')
  try {
    const port = await listenLoopback(server)
    await initEngine(engine, { client: 'bash-runtime-test', providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }] })
    const session = (await engine.send<{ id: string }>('session.create', { cwd: workspace, permissionMode: 'auto' })).result!
    expect((await engine.send('agent.submit', { sessionId: session.id, text: 'run third-party-bash', model: 'mock' })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === session.id, 30_000)
    expect(requests[0].tools?.some(tool => tool.function.name === 'bash')).toBe(true)
    expect(requests[0].tools?.some(tool => tool.function.name === 'powershell')).toBe(false)
    const completed = engine.events.filter(event => event.method === 'tool.completed')
    expect(completed).toHaveLength(2)
    expect(completed.every(event => event.params.isError !== true)).toBe(true)
    const result = JSON.stringify(requests.at(-1)?.messages)
    expect(result).toContain('中文 参数')
    expect(result).toContain('PYTHON=')
    expect(result).toContain('NODE=')
    expect(result).not.toContain('INJECTED_PYTHON')
    expect(readFileSync(skillPath, 'utf8')).toBe(originalSkill)
  } finally {
    await engine.stop()
    await closeLoopback(server)
    removeDir(home)
  }
}, 45_000)

it('真实 Host 长命令审批仍针对原文：拒绝不落盘，允许后完整执行且临时文件回收', async () => {
  const home = makeTempDir('cogent-bash-long-home-'), workspace = makeTempDir('cogent-bash-long-workspace-')
  const temporary = join(home, "临时 中文 ' ")
  mkdirSync(temporary)
  const payload = '中文 Ω 引号 " \' $HOME `literal` \\\n' + 'A'.repeat(70_000)
  const allowed = `: ORIGINAL_ALLOWED; read -r value && exit 91; printf STDIN_EOF; cat > '完整 产物.txt' <<'COGENT_EOF'\n${payload}\nCOGENT_EOF\nprintf COMMAND_TAIL`
  const denied = ': ORIGINAL_DENIED; printf rejected > rejected.txt\n# ' + 'padding '.repeat(1200)
  writeFileSync(join(workspace, 'large.log'), 'prefix\n' + 'x'.repeat(300 * 1024 - 3) + 'END\n')
  const actions = [denied, allowed, 'cat large.log']
  const requests: Array<{ messages?: unknown[] }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8').on('data', (part: string) => { body += part })
    request.on('end', () => {
      requests.push(JSON.parse(body) as typeof requests[number])
      const command = actions.shift()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(command === undefined
        ? sse(chunk({ content: 'done' })) + sse(chunk({}, 'stop')) + 'data: [DONE]\n\n'
        : sse(chunk({ tool_calls: [{ index: 0, id: `long-command-${requests.length}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] })) + sse(chunk({}, 'tool_calls')) + 'data: [DONE]\n\n')
    })
  })
  const engine = startEngine(home, { TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    ...(ready && { COGENT_RUNTIME_RESOURCES_DIR: resolve('resources/runtime') }) })
  try {
    const port = await listenLoopback(server)
    await initEngine(engine, { client: 'bash-long-test', providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }] })
    const session = (await engine.send<{ id: string }>('session.create', { cwd: workspace, permissionMode: 'ask' })).result!
    expect((await engine.send('agent.submit', { sessionId: session.id, text: '执行完整长命令', model: 'mock' })).error).toBeUndefined()
    const deniedApproval = await engine.waitEvent('approval.request', params => params.sessionId === session.id)
    expect(deniedApproval.params.summary).toContain('ORIGINAL_DENIED')
    expect(deniedApproval.params.summary).not.toContain('__COGENT_BASH_COMMAND')
    expect((await engine.send('approval.respond', { requestId: deniedApproval.params.requestId, approved: false })).error).toBeUndefined()
    await engine.waitEvent('tool.completed', params => params.sessionId === session.id && params.isError === true)
    expect(existsSync(join(workspace, 'rejected.txt'))).toBe(false)
    expect(readdirSync(temporary).filter(name => name.startsWith('cogent-bash-command-'))).toEqual([])

    const allowedApproval = await engine.waitEvent('approval.request', params => params.sessionId === session.id)
    expect(allowedApproval.params.summary).toContain('ORIGINAL_ALLOWED')
    expect((await engine.send('approval.respond', { requestId: allowedApproval.params.requestId, approved: true })).error).toBeUndefined()
    await engine.waitEvent('tool.completed', params => params.sessionId === session.id && params.isError === false)
    const logApproval = await engine.waitEvent('approval.request', params => params.sessionId === session.id)
    expect(logApproval.params.summary).toContain('cat large.log')
    expect((await engine.send('approval.respond', { requestId: logApproval.params.requestId, approved: true })).error).toBeUndefined()
    await engine.waitEvent('run.completed', params => params.sessionId === session.id, 30_000)
    expect(readFileSync(join(workspace, '完整 产物.txt'), 'utf8')).toBe(payload + '\n')
    expect(readdirSync(temporary).filter(name => name.startsWith('cogent-bash-command-'))).toEqual([])
    const modelHistory = JSON.stringify(requests.at(-1)?.messages)
    const log = readdirSync(temporary).find(file => file.startsWith('pi-bash-') && file.endsWith('.log'))
    expect(log).toBeDefined()
    const captured = readFileSync(join(temporary, log!), 'utf8')
    // 随包 Bash 可能先向 stderr 打印 /tmp 警告，行号以合并后的日志为准。
    expect(captured.endsWith(readFileSync(join(workspace, 'large.log'), 'utf8'))).toBe(true)
    const lineNumber = captured.split('\n').length - 1
    expect(modelHistory).toContain('STDIN_EOFCOMMAND_TAIL')
    expect(modelHistory).not.toContain('__COGENT_BASH_COMMAND')
    expect(modelHistory.includes('x'.repeat(50 * 1024 - 3) + 'END')).toBe(true)
    expect(modelHistory.includes('Showing last 50.0KB of line ' + lineNumber + ' (line is 300.0KB)')).toBe(true)
  } finally { await engine.stop(); await closeLoopback(server); removeDir(home); removeDir(workspace) }
}, 45_000)
