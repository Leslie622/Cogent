/**
 * 五个委派工具的宿主侧形状（docs/计划/子会话座实现.md §3.2）：声明镜像、参数摘要与薄封装。
 * 参数越界的拒绝由 pi 的 schema 校验负责（agent-session 的工具管线），这里钉住声明与转交。
 */
import { expect, it, vi } from 'vitest'
import type { ChildToolResult, DelegationCaller } from '../../../../src/host/runtime/subagents/types'
import { createDelegationTools, delegationToolDeclarations, summarizeInterruptAgentArgs, summarizeListAgentsArgs, summarizeSendMassageArgs, summarizeSubagentArgs, summarizeWaitAgentArgs, WAIT_AGENT_DEFAULT_MS } from '../../../../src/host/runtime/subagents/tools'
import { toolDeclarations, toolMeta } from '../../../../src/host/runtime/tool-meta'

const caller: DelegationCaller = { parentSessionId: 'parent-1', selfName: 'main', depth: 0, definitions: [] }
const ok: ChildToolResult = { text: 'ok' }

const makeContext = () => ({
  launch: vi.fn<(caller: DelegationCaller, args: unknown, signal: AbortSignal | undefined, callId: string) => Promise<ChildToolResult>>(() => Promise.resolve(ok)),
  send: vi.fn<(caller: DelegationCaller, args: unknown, callId: string) => ChildToolResult>(() => ok),
  list: vi.fn<(caller: DelegationCaller) => ChildToolResult>(() => ok),
  wait: vi.fn<(caller: DelegationCaller, timeoutMs: number | undefined, signal: AbortSignal | undefined) => Promise<ChildToolResult>>(() => Promise.resolve(ok)),
  interrupt: vi.fn<(caller: DelegationCaller, to: string, callId: string) => ChildToolResult>(() => ok)
})

it('五个工具各有声明、描述与 schema；工具表把全部五个按 read 档登记（计划模式下可用）', () => {
  const declarations = delegationToolDeclarations()
  expect(declarations.map((entry) => entry.name).sort()).toEqual(['interrupt_agent', 'list_agents', 'send_message', 'subagent', 'wait_agent'])
  for (const declaration of declarations) {
    expect(declaration.description.length).toBeGreaterThan(50)
    expect(declaration.parameters).toEqual(expect.objectContaining({ type: 'object' }))
  }
  // 上下文估算的声明镜像与事件侧的工具表同一批名字
  const declared = new Set(toolDeclarations().map((entry) => entry.name))
  for (const name of ['subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent']) {
    expect(declared.has(name)).toBe(true)
    expect(toolMeta(name)?.kind).toBe('read')
  }
})

it('实例把调用方与工具调用 id 原样转交：launch 带 signal，send/interrupt 带 callId，wait 的缺省超时由服务定', async () => {
  const context = makeContext()
  const tools = createDelegationTools(context, () => caller)
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  await byName.get('subagent')!.execute({ description: 'd', prompt: 'p', name: 'reviewer' }, undefined, 'call-a')
  expect(context.launch).toHaveBeenCalledWith(caller, expect.objectContaining({ name: 'reviewer' }), undefined, 'call-a')
  await byName.get('send_message')!.execute({ to: 'reviewer', message: 'hi' }, undefined, 'call-b')
  expect(context.send).toHaveBeenCalledWith(caller, expect.objectContaining({ to: 'reviewer' }), 'call-b')
  await byName.get('list_agents')!.execute({}, undefined, 'call-c')
  expect(context.list).toHaveBeenCalledWith(caller)
  await byName.get('wait_agent')!.execute({}, undefined, 'call-d')
  expect(context.wait).toHaveBeenCalledWith(caller, undefined, undefined)
  await byName.get('interrupt_agent')!.execute({ to: 'reviewer' }, undefined, 'call-e')
  expect(context.interrupt).toHaveBeenCalledWith(caller, 'reviewer', 'call-e')
  // 缺省超时是工具的说明文本，不是在这里填：服务收到 undefined 用 30 秒
  expect(WAIT_AGENT_DEFAULT_MS).toBe(30_000)
})

it('参数摘要一行看清委派了什么（对话行与工具卡头文案）', () => {
  expect(summarizeSubagentArgs({ subagent_type: 'explore', description: '查实现' })).toBe('subagent(explore, 查实现)')
  expect(summarizeSubagentArgs({ description: '查实现' })).toBe('subagent(general, 查实现)')
  expect(summarizeSendMassageArgs({ to: 'reviewer' })).toBe('send_message(发给 reviewer)')
  expect(summarizeListAgentsArgs()).toBe('list_agents()')
  expect(summarizeWaitAgentArgs({ timeout_ms: 60_000 })).toBe('wait_agent(60 秒)')
  expect(summarizeWaitAgentArgs({})).toBe('wait_agent()')
  expect(summarizeInterruptAgentArgs({ to: 'reviewer' })).toBe('interrupt_agent(reviewer)')
})
