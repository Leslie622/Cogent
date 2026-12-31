/** 真实目录链接驱动公开审批桥；等待用户裁决期间换根/换目标不能把许可转给新位置。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createEditTool, createWriteTool, ModelRuntime, type AgentSession } from '@earendil-works/pi-coding-agent'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { PermissionMode, ProtocolEvents } from '../../../../src/protocol'
import { createPiSession, type PiSessionOptions } from '../../../../src/host/kernel/pi-session-factory'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { SkillStore } from '../../../../src/host/runtime/skills/store'
import { BrowserRun } from '../../../../src/host/runtime/browser-control/run'

vi.mock('../../../../src/host/kernel/pi-session-factory', () => ({
  createPiSession: vi.fn(), PI_AGENT_DIR_NAME: 'pi', readPiTranscript: vi.fn()
}))

let root: string, workspace: string, outside: string
let manager: SessionManager, registry: ApprovalRegistry, options: PiSessionOptions
let requests: ProtocolEvents['approval.request'][]
let events: Record<string, unknown[]>
let release: () => void
const linkDirectory = (target: string, path: string): void => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-approval-path-')))
  workspace = join(root, 'workspace'); outside = join(root, 'outside')
  mkdirSync(workspace); mkdirSync(outside)
  requests = []; events = {}
  const waiting = new Promise<void>(resolve => { release = resolve })
  const pi = { model: builtinModels().getModel('anthropic', 'claude-sonnet-4-6'), thinkingLevel: 'off',
    agent: { state: { messages: [] }, subscribe: () => () => {} }, systemPrompt: 'test',
    sessionManager: { getEntries: () => [] },
    prompt: () => waiting, abort: () => Promise.resolve(), dispose: () => {},
    extensionRunner: { emit: () => Promise.resolve() } }
  vi.mocked(createPiSession).mockImplementation(value => {
    options = value
    return Promise.resolve({ session: pi as unknown as AgentSession, createdNew: false,
      piSessionManager: undefined as unknown as Awaited<ReturnType<typeof createPiSession>>['piSessionManager'] })
  })
  const storage = new JsonStorageDriver(root)
  registry = new ApprovalRegistry(root)
  const runtime = await ModelRuntime.create({ credentials: {
    read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
    modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined)
  } })
  const credentials = new CredentialRegistry(); credentials.set('anthropic', 'test-key')
  manager = new SessionManager(credentials, storage, (method, params) => {
    (events[method] ??= []).push(params)
    if (method === 'approval.request') requests.push(params as ProtocolEvents['approval.request'])
  }, new ProjectRegistry(storage), registry, new McpConfigStore(root),
  new SkillStore(root, join(root, 'agents')), new InspectStore(root), runtime, root)
})

afterEach(async () => {
  release()
  await manager.shutdown()
  rmSync(root, { recursive: true, force: true })
  vi.clearAllMocks()
})

async function start(cwd = workspace, permissionMode: PermissionMode = 'ask') {
  const session = manager.create({ cwd, permissionMode })
  manager.submit(session.id, '审批路径测试')
  await vi.waitFor(() => expect(createPiSession).toHaveBeenCalled())
  return session.id
}

it.each(['ask', 'auto', 'autonomous'] as const)('%s 在工具入口拒绝 pi 不按 URI 解析的大写 scheme，不发布审批或执行', async mode => {
  await start(workspace, mode)
  registry.add([workspace], 'write')
  const uri = pathToFileURL(join(workspace, 'target.txt')).href.replace(/^file/, 'FILE')
  const writes: string[] = []
  // 真实 pi 工具解析配合可控写操作：Windows 也能证明两种解析得到了不同目标。
  const writer = createWriteTool(workspace, { operations: {
    mkdir: () => Promise.resolve(),
    writeFile: path => { writes.push(path); return Promise.resolve() }
  } })
  await writer.execute('upstream-parser', { path: uri, content: 'test' })
  expect(writes[0]).not.toBe(join(workspace, 'target.txt'))
  writes.length = 0
  const verdict = await options.approval.decide('write', 'write-call', { path: uri }, undefined)
  if (!verdict.block) await writer.execute('write-call', { path: uri, content: 'test' })
  expect(verdict.block).toBe(true)
  expect(verdict.reason).toContain('file://')
  expect(writes).toEqual([])
  expect(await options.approval.decide('edit', 'edit-call', { path: uri }, undefined)).toMatchObject({ block: true })
  expect(await options.approval.decide('read', 'read-call', { path: uri }, undefined)).toMatchObject({ block: true })
  expect(requests).toHaveLength(0)
})

it('edit 回退目标与 pi 真实写入、审批摘要一致，挂起期间候选变化拒绝沿用旧授权', async () => {
  const fullwidth = join(workspace, '会議\u3000メモ.md')
  const ascii = join(workspace, '会議 メモ.md')
  writeFileSync(ascii, 'before\n')
  await start()
  const editor = createEditTool(workspace)

  // 1) 回退选中普通空格文件：摘要和 targetPath 显示实际目标，返回绑定 editTarget，放行后真实写入同一文件
  const okPending = options.approval.decide('edit', 'edit-fallback', { path: '会議\u3000メモ.md', edits: [{ oldText: 'before', newText: 'after' }] }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0].summary).toContain('会議 メモ.md')
  expect(requests[0].targetPath).toBe(ascii)
  expect(requests[0].outsideRoots).toBeUndefined()
  manager.respondApproval(requests[0].requestId, true)
  expect(await okPending).toMatchObject({ block: false, editTarget: { candidate: ascii, status: 'present' } })
  await editor.execute('edit-fallback', { path: '会議\u3000メモ.md', edits: [{ oldText: 'before', newText: 'after' }] })
  expect(readFileSync(ascii, 'utf8')).toBe('after\n')
  expect(existsSync(fullwidth)).toBe(false)

  // 2) 等待期间出现更高优先原拼写文件：拒绝沿用旧授权
  const shadowed = options.approval.decide('edit', 'edit-shadow', { path: '会議\u3000メモ.md', oldText: 'after', newText: 'shadow' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  writeFileSync(fullwidth, 'higher-priority\n')
  expect(() => manager.respondApproval(requests[1].requestId, true)).toThrow('目标路径已变化')
  manager.respondApproval(requests[1].requestId, false)
  expect((await shadowed).block).toBe(true)

  // 3) 等待期间已选原拼写文件消失：拒绝沿用旧授权
  const removed = options.approval.decide('edit', 'edit-removed', { path: '会議\u3000メモ.md', oldText: 'higher', newText: 'gone' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(3))
  rmSync(fullwidth)
  expect(() => manager.respondApproval(requests[2].requestId, true)).toThrow('目标路径已变化')
  manager.respondApproval(requests[2].requestId, false)
  expect((await removed).block).toBe(true)

  // 4) 等待期间回退文件被删：拒绝沿用旧授权
  const fallbackGone = options.approval.decide('edit', 'edit-fallback-gone', { path: '会議\u3000メモ.md', oldText: 'after', newText: 'gone' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(4))
  rmSync(ascii)
  expect(() => manager.respondApproval(requests[3].requestId, true)).toThrow('目标路径已变化')
  manager.respondApproval(requests[3].requestId, false)
  expect((await fallbackGone).block).toBe(true)

  // 5) file:// 编码全角空格：仅普通空格文件存在时 edit 回退并匹配 pi 真实写入，write 仍只认原拼写
  writeFileSync(ascii, 'url-before\n')
  const fullwidthUrl = pathToFileURL(fullwidth).href
  const urlPending = options.approval.decide('edit', 'edit-url-fallback', { path: fullwidthUrl, edits: [{ oldText: 'url-before', newText: 'url-after' }] }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(5))
  expect(requests[4].summary).toContain('会議 メモ.md')
  expect(requests[4].targetPath).toBe(ascii)
  manager.respondApproval(requests[4].requestId, true)
  expect(await urlPending).toMatchObject({ block: false, editTarget: { candidate: ascii, status: 'present' } })
  await editor.execute('edit-url-fallback', { path: fullwidthUrl, edits: [{ oldText: 'url-before', newText: 'url-after' }] })
  expect(readFileSync(ascii, 'utf8')).toBe('url-after\n')
  expect(existsSync(fullwidth)).toBe(false)

  const writer = createWriteTool(workspace)
  const writeUrlPending = options.approval.decide('write', 'write-url-exact', { path: fullwidthUrl, content: 'exact' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(6))
  expect(requests[5].targetPath).toBe(fullwidth)
  manager.respondApproval(requests[5].requestId, true)
  expect(await writeUrlPending).toEqual({ block: false })
  await writer.execute('write-url-exact', { path: fullwidthUrl, content: 'exact' })
  expect(readFileSync(fullwidth, 'utf8')).toBe('exact')
  expect(readFileSync(ascii, 'utf8')).toBe('url-after\n')

  // 6) 回退到指向根外的目录链接内文件：即使已有工作区规则仍标记 outsideRoots 且拒绝保存工作区规则
  writeFileSync(join(outside, 'target.md'), 'outside\n')
  linkDirectory(outside, join(workspace, '会議 フォルダ'))
  registry.add([workspace], 'edit')
  const escaped = options.approval.decide('edit', 'edit-escape', { path: '会議\u3000フォルダ/target.md', oldText: 'outside', newText: 'hack' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(7))
  expect(requests[6].outsideRoots).toBe(true)
  expect(requests[6].summary).toContain('会議 フォルダ')
  expect(() => manager.respondApproval(requests[6].requestId, true, undefined, 'workspace')).toThrow('只能裁决本次')
  manager.respondApproval(requests[6].requestId, false)
  expect((await escaped).block).toBe(true)
})

it.skipIf(process.platform === 'win32')('POSIX 的 FILE: 链接不能把大写 URI 的根内许可转给根外，正常小写 URI 仍可执行', async () => {
  linkDirectory(outside, join(workspace, 'FILE:'))
  await start()
  registry.add([workspace], 'write')
  const target = join(workspace, 'target.txt'), uri = pathToFileURL(target).href
  const writer = createWriteTool(workspace)
  const verdict = await options.approval.decide('write', 'uppercase', { path: uri.replace(/^file/, 'FILE') }, undefined)
  if (!verdict.block) await writer.execute('uppercase', { path: uri.replace(/^file/, 'FILE'), content: 'escaped' })
  expect(verdict.block).toBe(true)
  expect(existsSync(join(outside, workspace, 'target.txt'))).toBe(false)
  expect(await options.approval.decide('write', 'lowercase', { path: uri }, undefined)).toEqual({ block: false })
  await writer.execute('lowercase', { path: uri, content: 'inside' })
  expect(existsSync(target)).toBe(true)
})

it('真实位置未变的新文件可保存工作区规则，后续同根写入无需重复审批', async () => {
  await start()
  const verdict = options.approval.decide('write', 'first', { path: 'new/deep/file.txt' }, undefined)
  expect(requests).toHaveLength(1)
  manager.respondApproval(requests[0].requestId, true, undefined, 'workspace')
  expect(await verdict).toEqual({ block: false })
  expect(registry.allows([workspace], 'write')).toBe(true)
  expect(await options.approval.decide('write', 'second', { path: 'new/deep/other.txt' }, undefined)).toEqual({ block: false })
  expect(requests).toHaveLength(1)
})

it('根外链接即使已有工作区许可仍需本次审批，拒绝保存但允许本次裁决', async () => {
  const path = join(workspace, 'escape')
  linkDirectory(outside, path)
  const sid = await start()
  registry.add([workspace], 'write')
  const verdict = options.approval.decide('write', 'call', { path: join(path, 'new', 'file.txt') }, undefined)
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ sessionId: sid, outsideRoots: true })
  expect(() => manager.respondApproval(requests[0].requestId, true, undefined, 'workspace')).toThrow('只能裁决本次')
  manager.respondApproval(requests[0].requestId, true)
  expect(await verdict).toEqual({ block: false })
})

it('审批等待期间目标链接由根内切到根外，允许或持久裁决均不能执行新目标', async () => {
  const inside = join(workspace, 'inside'), link = join(workspace, 'target')
  mkdirSync(inside); linkDirectory(inside, link)
  await start()
  const verdict = options.approval.decide('write', 'call', { path: join(link, 'new.txt') }, undefined)
  expect(requests[0].outsideRoots).toBeUndefined()
  rmSync(link); linkDirectory(outside, link)
  expect(() => manager.respondApproval(requests[0].requestId, true, undefined, 'workspace')).toThrow('目标路径已变化')
  expect(() => manager.respondApproval(requests[0].requestId, true)).toThrow('目标路径已变化')
  expect(existsSync(join(root, 'approvals.json'))).toBe(false)
  manager.respondApproval(requests[0].requestId, false)
  expect((await verdict).block).toBe(true)
})

it('审批等待期间同一根别名换目标，执行类不能把工作区规则保存给新根', async () => {
  const alias = join(root, 'alias')
  linkDirectory(workspace, alias)
  await start(alias)
  const verdict = options.approval.decide('bash', 'call', { command: 'echo test' }, undefined)
  expect(requests).toHaveLength(1)
  rmSync(alias); linkDirectory(outside, alias)
  expect(() => manager.respondApproval(requests[0].requestId, true, undefined, 'workspace')).toThrow('只能裁决本次')
  expect(existsSync(join(root, 'approvals.json'))).toBe(false)
  manager.respondApproval(requests[0].requestId, false)
  expect((await verdict).block).toBe(true)
})

it('裁决或中止收尾后移除 signal 的 abort 监听，挂起项不再残留', async () => {
  await start()
  const controller = new AbortController()
  const before = getEventListeners(controller.signal, 'abort').length
  const pending = options.approval.decide('write', 'c1', { path: join(workspace, 'x.txt') }, controller.signal)
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(getEventListeners(controller.signal, 'abort').length).toBe(before + 1)
  manager.respondApproval(requests[0].requestId, true)
  await pending
  expect(getEventListeners(controller.signal, 'abort').length).toBe(before)
  const second = new AbortController()
  const pendingAgain = options.approval.decide('write', 'c2', { path: join(workspace, 'y.txt') }, second.signal)
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  second.abort()
  expect(await pendingAgain).toEqual({ block: true, reason: '已中止' })
  expect(getEventListeners(second.signal, 'abort').length).toBe(0)
  expect(() => manager.respondApproval(requests[1].requestId, true)).toThrow()
})

it('已中止的 signal 不再登记审批、提问与计划：直接以中止收尾，不弹任何面板', async () => {
  await start()
  const controller = new AbortController(); controller.abort()
  expect(await options.approval.decide('write', 'late', { path: join(workspace, 'late.txt') }, controller.signal)).toEqual({ block: true, reason: '已中止' })
  const ask = options.customTools?.find(tool => tool.name === 'ask_user')
  const plan = options.customTools?.find(tool => tool.name === 'submit_plan')
  expect(ask).toBeDefined(); expect(plan).toBeDefined()
  await ask!.execute('ask-late', { questions: [{ question: '继续？', options: [{ label: '是' }] }] }, controller.signal, undefined, {} as never)
  await plan!.execute('plan-late', { plan: '# 计划' }, controller.signal, undefined, {} as never)
  expect(requests).toHaveLength(0)
  expect(events['question.asked']).toBeUndefined()
  expect(events['plan.requested']).toBeUndefined()
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0)
})

it('浏览器工具权限矩阵：非桌面拦截、计划优先、不继承工作区规则与拒绝持久授权', async () => {
  await start(workspace, 'ask')
  // 非桌面会话直接拒绝
  expect(await options.approval.decide('browser_observe', 'nd1', { target: 'visible' }, undefined))
    .toEqual({ block: true, reason: '本轮没有桌面网页授权' })
  expect((await options.approval.decide('browser_exec', 'u1', { summary: 'test' }, undefined)).block).toBe(true)
  expect(requests).toHaveLength(0)

  const session = manager.create({ cwd: workspace, permissionMode: 'ask' })
  registry.add([workspace], 'exec')
  registry.add([workspace], 'read')
  const browser = new BrowserRun((_runId, op) => Promise.resolve(op.type === 'prepare'
    ? { state: 'prepared', permit: 'p', summary: '读取可见内容', scope: 's-' + op.command.kind }
    : { state: 'done', data: '{}' }), () => {})
  manager.submitInput({ sessionId: session.id, inputId: 'in-1', text: '浏览器权限测试' }, {
    browser, restrict: () => {}, query: () => Promise.resolve('disabled'), project: m => m, close: () => {}
  })
  await vi.waitFor(() => expect(createPiSession).toHaveBeenCalledTimes(2))

  // ask 档下 read 与 exec 均询问，不继承工作区规则，拒绝 always: workspace
  const readPending = options.approval.decide('browser_observe', 'b1', { target: 'visible' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(() => manager.respondApproval(requests[0].requestId, true, undefined, 'workspace')).toThrow('长期授权')
  manager.respondApproval(requests[0].requestId, true)
  expect(await readPending).toEqual({ block: false })

  const actPending = options.approval.decide('browser_act', 'b2', { target: 'visible', action: 'display' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  manager.respondApproval(requests[1].requestId, false, '先停下')
  expect((await actPending).block).toBe(true)

  // autonomous 档：只读放行，操作与脚本执行均询问
  manager.setPermission(session.id, 'autonomous')
  expect(await options.approval.decide('browser_observe', 'b3', { target: 'visible' }, undefined)).toEqual({ block: false })
  const autoAct = options.approval.decide('browser_act', 'b4', { target: 'visible', action: 'display' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(3))
  manager.respondApproval(requests[2].requestId, true)
  expect(await autoAct).toEqual({ block: false })
  const autoEval = options.approval.decide('browser_evaluate', 'b4e', { target: 'visible', expression: 'document.title' }, undefined)
  await vi.waitFor(() => expect(requests).toHaveLength(4))
  manager.respondApproval(requests[3].requestId, true)
  expect(await autoEval).toEqual({ block: false })

  // auto 档：只读、操作与脚本执行均放行
  manager.setPermission(session.id, 'auto')
  expect(await options.approval.decide('browser_act', 'b5', { target: 'visible', action: 'display' }, undefined)).toEqual({ block: false })
  expect(await options.approval.decide('browser_evaluate', 'b5e', { target: 'visible', expression: '1+1' }, undefined)).toEqual({ block: false })

  // 计划模式优先于 auto：只读放行，操作与脚本执行均拦截
  manager.setPlanMode(session.id, true)
  expect(await options.approval.decide('browser_observe', 'b6', { target: 'visible' }, undefined)).toEqual({ block: false })
  expect((await options.approval.decide('browser_act', 'b7', { target: 'visible', action: 'display' }, undefined)).block).toBe(true)
  expect((await options.approval.decide('browser_evaluate', 'b7e', { target: 'visible', expression: '1+1' }, undefined)).block).toBe(true)
})
