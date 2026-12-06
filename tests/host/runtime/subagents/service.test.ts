/**
 * 子会话座的服务总控（docs/计划/子会话座实现.md §3.1、§3.8–§3.10）：准入与命名、激活与结算、
 * 收件箱与冷恢复、给在跑/空闲子会话投递、中止与寻址、归档/删除级联、重启对账与代送。
 * 装配与运行用假端口（startChild 交回可控的 ChildRun）；碰 pi 的真实装配在 child-bridge 测试里。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, SubagentOrigin, SubagentTurnOrigin, SubagentUsageSummary } from '../../../../src/protocol'
import type { ChildEvent, ChildRunSpec, DelegationCaller, SubagentServicePorts } from '../../../../src/host/runtime/subagents/types'
import type { StoredSubagent } from '../../../../src/host/runtime/subagents/persistence'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'
import { SubagentPersistence } from '../../../../src/host/runtime/subagents/persistence'
import { SubagentService } from '../../../../src/host/runtime/subagents/service'
import type { SkillForkRequest, SkillForkResult } from '../../../../src/host/runtime/skills/tool'

const PARENT = 'parent-1'
const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const usage = (total: number): { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; totalCost: number; totalCostFromProvider: boolean } =>
  ({ input: total - 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: total, totalCost: 0.001, totalCostFromProvider: true })

/** 可驱动的子运行：emit 喂事件，finish 落定 done（服务据此结算） */
interface FakeRun {
  spec: ChildRunSpec
  steers: string[]
  aborted: boolean
  emit: (event: ChildEvent) => void
  finish: (done?: { delivered: boolean; undelivered: string[] }) => void
}

function setup(options: { failStartTimes?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-subagent-service-'))
  roots.push(root)
  const registry = new AgentRegistry(root)
  const persistence = new SubagentPersistence(join(root, 'subagents'))
  const state = {
    parent: 'active' as 'active' | 'archived' | 'missing',
    busy: false,
    run: undefined as object | undefined,
    startFailures: options.failStartTimes ?? 0
  }
  const log = {
    delivered: [] as Array<{ text: string; origin: SubagentTurnOrigin; usage: SubagentUsageSummary | undefined }>,
    noted: [] as SubagentUsageSummary[],
    started: [] as Array<{ origin: SubagentOrigin; background: boolean }>,
    settled: [] as Array<{ origin: SubagentOrigin; status: string; turns: number }>,
    updates: [] as unknown[],
    activity: [] as unknown[],
    changes: [] as Array<{ turnId: string; phase: 'begin' | 'finalize' }>
  }
  const runs: FakeRun[] = []
  const ports: SubagentServicePorts = {
    notify: (_method, params) => { log.updates.push(params) },
    notifyActivity: (params) => { log.activity.push(params) },
    parentState: () => state.parent,
    parentBusy: () => state.busy,
    parentRun: () => state.run,
    steerParent: () => Promise.resolve(true),
    pendingInput: () => false,
    deliver: (_sessionId, text, origin, sent) => { log.delivered.push({ text, origin, usage: sent }); return 'started' },
    noteUsage: (_sessionId, sent) => { log.noted.push(sent) },
    startChild: (spec, sink) => {
      if (state.startFailures > 0) {
        state.startFailures--
        return Promise.reject(new Error('鉴权失败'))
      }
      let resolveDone!: (done: { aborted: boolean; delivered: boolean; undelivered: string[] }) => void
      const done = new Promise<{ aborted: boolean; delivered: boolean; undelivered: string[] }>((resolve) => { resolveDone = resolve })
      const run: FakeRun = {
        spec,
        steers: [],
        aborted: false,
        emit: sink,
        finish: (settled = { delivered: true, undelivered: [] }) => resolveDone({ aborted: run.aborted, ...settled })
      }
      runs.push(run)
      return Promise.resolve({
        childId: spec.childId,
        transcriptFile: undefined,
        steer: (text: string) => Promise.resolve(settledSteer(run, text)),
        abort: () => { run.aborted = true; return Promise.resolve() },
        done
      })
    },
    changes: {
      begin: (_id, turnId) => { log.changes.push({ turnId, phase: 'begin' }) },
      finishEmpty: () => true,
      finalize: (_id, turnId) => { log.changes.push({ turnId, phase: 'finalize' }); return Promise.resolve() }
    },
    workspaceOf: () => ({ cwd: root, roots: [root] }),
    readChildMessages: (): ChatMessage[] => [],
    noteStarted: (_sessionId, origin, info) => { log.started.push({ origin, background: info.background }) },
    noteSettled: (_sessionId, origin, info) => { log.settled.push({ origin, status: info.status, turns: info.turns }) }
  }
  function settledSteer(run: FakeRun, text: string): boolean {
    run.steers.push(text)
    return true
  }
  const service = new SubagentService({ registry, persistence, ports })
  const definitions = registry.snapshot([root]).agents
  const rootCaller = (): DelegationCaller => ({ parentSessionId: PARENT, selfName: 'main', depth: 0, definitions })
  const childCaller = (selfName: string, childId: string, depth = 1): DelegationCaller => ({ parentSessionId: PARENT, selfName, depth, childId, definitions })
  const startCount = () => runs.length
  return { root, registry, persistence, service, state, log, runs, definitions, rootCaller, childCaller, startCount }
}

type Harness = ReturnType<typeof setup>

/** 起一个子会话并等到它真的进了 startChild（执行闸门放行） */
async function launchBackground(harness: Harness, overrides: { name?: string; prompt?: string } = {}) {
  const result = await harness.service.launch(harness.rootCaller(), { description: '审查改动', prompt: overrides.prompt ?? '审查 src/a.ts', name: overrides.name ?? 'reviewer' }, undefined, 'call-1')
  await vi.waitFor(() => expect(harness.runs.at(-1)?.spec.origin.name).toBe(overrides.name ?? 'reviewer'))
  const name = (result.details?.subagent as { name: string } | undefined)?.name
  return { result, run: harness.runs.at(-1)!, name }
}

/** 让一次后台运行正常收尾：一轮正文 + settled + done */
async function completeRun(harness: Harness, run: FakeRun, text = '做完了'): Promise<void> {
  run.emit({ type: 'turnStart' })
  run.emit({ type: 'turnEnd', text, toolCalls: 0, stopReason: 'stop', usage: usage(10) })
  run.emit({ type: 'settled', aborted: false })
  run.finish()
  await vi.waitFor(() => expect(harness.log.settled.length).toBeGreaterThan(0))
}

describe('准入、命名与持久化', () => {
  it('后台启动：回执只给名字与去向，索引先落盘再发布；同名第二次直接拒绝', async () => {
    const harness = setup()
    const first = await launchBackground(harness)
    expect(first.result.text).toContain('后台子智能体已启动')
    expect(first.result.text).toContain('name: reviewer')
    expect(first.result.details?.subagent).toMatchObject({ name: 'reviewer', type: 'general' })
    const stored = harness.persistence.read(PARENT)?.subagents ?? []
    expect(stored.map((entry) => entry.name)).toEqual(['reviewer'])
    expect(stored[0].status).toBe('running')
    expect(stored[0].launchedBy).toBe('main')
    expect(stored[0].parentCallId).toBe('call-1')

    const again = await harness.service.launch(harness.rootCaller(), { description: '第二份', prompt: '再来', name: 'reviewer' }, undefined, 'call-2')
    expect(again.isError).toBe(true)
    expect(again.text).toContain('已被现有子会话占用')
  })

  it('活子会话上限：超限直接拒绝、不排队（提示语给出两条出路）', async () => {
    const harness = setup()
    harness.registry.updateConfig({ limits: { maxActivePerSession: 1 } })
    await launchBackground(harness)
    const second = await harness.service.launch(harness.rootCaller(), { description: '第二份', prompt: '再来', name: 'second' }, undefined, 'call-2')
    expect(second.isError).toBe(true)
    expect(second.text).toBe('子会话数量已达上限 1，等现有子会话结束，或用现有子会话完成这项工作')
  })

  it('深度闸门：上限 0 时没有委派工具，调用也被拒', async () => {
    const harness = setup()
    harness.registry.updateConfig({ limits: { maxDepth: 0 } })
    expect(harness.service.createTools(PARENT)).toEqual([])
    expect(harness.service.agentsSection(PARENT)).toBeNull()
    const rejected = await harness.service.launch(harness.rootCaller(), { description: '任务', prompt: '做' }, undefined, 'call-1')
    expect(rejected.isError).toBe(true)
    expect(rejected.text).toContain('委派深度已达上限 0')
  })
})

describe('激活与结算', () => {
  it('后台收尾：恰好一条通知经队列起合成回合（带来源与用量），状态与观测同步更新', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness)
    await completeRun(harness, run)

    expect(harness.log.delivered).toHaveLength(1)
    const delivery = harness.log.delivered[0]
    expect(delivery.text.startsWith('[cogent:subagent]')).toBe(true)
    expect(delivery.text).toContain('后台子智能体 reviewer 已完成')
    expect(delivery.text).toContain('做完了')
    expect(delivery.origin).toEqual({ kind: 'subagent', names: ['reviewer'] })
    expect(delivery.usage).toMatchObject({ calls: 1, totalTokens: 10 })

    expect(harness.service.states(PARENT)[0]).toMatchObject({ status: 'completed', activations: 1 })
    expect(harness.log.started[0]).toMatchObject({ background: true })
    expect(harness.log.settled[0]).toMatchObject({ status: 'completed', turns: 1 })
    expect(harness.log.changes.filter((entry) => entry.phase === 'begin')).toHaveLength(1)
  })

  it('前台：报告作为工具结果返回（不起合成回合），用量记到工具调用所在的父回合', async () => {
    const harness = setup()
    const promise = harness.service.launch(harness.rootCaller(), { description: '审查', prompt: '读 note.txt', name: 'reviewer', background: false }, undefined, 'call-1')
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1))
    const run = harness.runs[0]
    run.emit({ type: 'turnStart' })
    run.emit({ type: 'turnEnd', text: '报告正文', toolCalls: 0, stopReason: 'stop', usage: usage(20) })
    run.emit({ type: 'settled', aborted: false })
    run.finish()
    const result = await promise
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain('[子会话回传]')
    expect(result.text).toContain('报告正文')
    expect(result.details?.subagent).toMatchObject({ name: 'reviewer', status: 'completed', turns: 1 })
    expect((result.details?.subagent as { usage?: { totalTokens?: number } }).usage?.totalTokens).toBe(20)
    expect(harness.log.delivered).toHaveLength(0)
    expect(harness.log.noted[0]).toMatchObject({ calls: 1, totalTokens: 20 })
  })

  it('未启动就失败：结算通知说明原因，首条消息回收入件箱，下次发送首先送达', async () => {
    const harness = setup({ failStartTimes: 1 })
    // 装配前就失败，startChild 不会交出运行句柄：不用 launchBackground 等运行
    await harness.service.launch(harness.rootCaller(), { description: '审查改动', prompt: '第一份指示', name: 'reviewer' }, undefined, 'call-1')
    await vi.waitFor(() => expect(harness.log.delivered).toHaveLength(1))
    expect(harness.log.delivered[0].text).toContain('这次激活没有启动起来：鉴权失败')
    const stored = harness.persistence.read(PARENT)?.subagents[0]
    expect(stored?.status).toBe('failed')
    expect(stored?.inbox).toEqual(['[来自智能体 main 的消息]\n第一份指示'])

    // 再次发送：空闲子会话开始新的一轮，收件箱里的旧指示排在新消息之前
    harness.service.send(harness.rootCaller(), { to: 'reviewer', message: '继续' }, 'call-2')
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1))
    expect(harness.runs[0].spec.prompt).toBe('[来自智能体 main 的消息]\n第一份指示\n\n[来自智能体 main 的消息]\n继续')
    expect(harness.runs[0].spec.origin.activationSeq).toBe(2)
  })
})

describe('投递与寻址', () => {
  it('给在跑的子会话发消息：进 steer 队列，回执「已送达」', async () => {
    const harness = setup()
    const { name } = await launchBackground(harness)
    const receipt = harness.service.send(harness.rootCaller(), { to: name!, message: '补一句' }, 'call-2')
    expect(receipt.isError).toBeUndefined()
    expect(receipt.text).toContain('已送达')
    await vi.waitFor(() => expect(harness.runs[0].steers).toEqual(['[来自智能体 main 的消息]\n补一句']))
    expect(receipt.details).toMatchObject({ delivery: 'steered' })
  })

  it('给空闲的子会话发消息：开始新的一轮（回执「已为此开始新的一轮」），新激活带新序号', async () => {
    const harness = setup()
    const { name, run } = await launchBackground(harness)
    await completeRun(harness, run)
    const receipt = harness.service.send(harness.rootCaller(), { to: name!, message: '再查一处' }, 'call-3')
    expect(receipt.text).toContain('已为此开始新的一轮')
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2))
    expect(harness.runs[1].spec.origin.activationSeq).toBe(2)
    expect(harness.runs[1].spec.fork).toBe(false)
  })

  it('给自己发消息被拒；未知名字给出可用线索', () => {
    const harness = setup()
    const self = harness.service.send(harness.childCaller('reviewer', 'child-x'), { to: 'reviewer', message: 'hi' }, 'call-1')
    expect(self.isError).toBe(true)
    expect(self.text).toContain('不能给自己发消息')
    const unknown = harness.service.send(harness.rootCaller(), { to: 'ghost', message: 'hi' }, 'call-2')
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('没有名为 "ghost" 的智能体')
  })

  it('中止只限自己启动的或自己这一支的下级；根会话是全部子会话的祖先', async () => {
    const harness = setup()
    const { name, run } = await launchBackground(harness)
    const foreign = harness.service.interrupt(harness.childCaller('other', 'child-x'), name!)
    expect(foreign.isError).toBe(true)
    expect(foreign.text).toContain('不能中止它')

    const accepted = harness.service.interrupt(harness.rootCaller(), name!)
    expect(accepted.text).toContain('已请求中止')
    await vi.waitFor(() => expect(run.aborted).toBe(true))
    // 被中止的运行记账后状态是 interrupted，可再次激活
    run.emit({ type: 'turnEnd', text: '', toolCalls: 0, stopReason: 'aborted', usage: usage(3) })
    run.emit({ type: 'settled', aborted: true })
    run.finish()
    await vi.waitFor(() => expect(harness.service.states(PARENT)[0].status).toBe('interrupted'))
  })
})

describe('归档、删除与对账', () => {
  it('归档：在跑的子会话被停下，新的启动与投递被拒；恢复后挂起的通知送出', async () => {
    const harness = setup()
    const { name, run } = await launchBackground(harness)
    harness.state.parent = 'archived'
    harness.service.onParentArchived(PARENT, true)
    await vi.waitFor(() => expect(run.aborted).toBe(true))
    const rejected = harness.service.send(harness.rootCaller(), { to: name!, message: 'hi' }, 'call-2')
    expect(rejected.isError).toBe(true)
    expect(rejected.text).toContain('已归档')

    // 收尾后通知挂起（不送达），恢复父会话时补送
    run.emit({ type: 'settled', aborted: true })
    run.finish()
    await vi.waitFor(() => expect(harness.log.settled).toHaveLength(1))
    expect(harness.log.delivered).toHaveLength(0)
    harness.state.parent = 'active'
    harness.service.onParentArchived(PARENT, false)
    expect(harness.log.delivered).toHaveLength(1)
  })

  it('彻底删除：在跑的子会话被停下，子目录整个清掉', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness)
    expect(harness.persistence.read(PARENT)?.subagents).toHaveLength(1)
    harness.service.onParentDeleted(PARENT)
    await vi.waitFor(() => expect(run.aborted).toBe(true))
    expect(harness.persistence.read(PARENT)).toBeUndefined()
    expect(harness.service.states(PARENT)).toEqual([])
  })

  it('重启对账：残留的 running 置 lost；失联说明只在下一回合首次模型请求前送一次', () => {
    const harness = setup()
    const stored: StoredSubagent = {
      id: 'child-1', name: 'reviewer', type: 'general', description: '审查', depth: 1,
      fork: false, background: true, launchedBy: 'main', parentCallId: 'call-1', createdAt: 1,
      activations: 1, lastSeq: 1, transcriptCwd: harness.root, status: 'running', startedAt: 2
    }
    harness.persistence.write(PARENT, { version: 1, seq: 1, subagents: [stored] })
    harness.service.reconcile()
    expect(harness.persistence.read(PARENT)?.subagents[0]).toMatchObject({ status: 'lost', stopReason: 'host_restart' })
    const prefix = harness.service.takeHostPrefix(PARENT)
    expect(prefix).toHaveLength(1)
    // 失联说明没有来源：落盘时不写来源条目
    expect(prefix[0]?.origin).toBeUndefined()
    expect(prefix[0]?.text).toContain('宿主上次没有正常退出')
    expect(prefix[0]?.text).toContain('reviewer')
    expect(harness.service.takeHostPrefix(PARENT)).toEqual([])
  })

  it('前缀代送的结算通知带来源与原样用量：历史投影据它还原接收回合的子会话用量', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness)
    await completeRun(harness, run)
    const usage = { calls: 1, input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 }
    // 合成回合没等到回答就失败：通知交还队列，只在下一回合首次模型请求前再送
    harness.service.requeueHostMessage(PARENT, '宿主消息正文', ['reviewer'], usage)
    expect(harness.log.noted).not.toContainEqual(usage)
    const prefix = harness.service.takeHostPrefix(PARENT)
    expect(prefix).toEqual([{ text: '宿主消息正文', origin: { names: ['reviewer'], usage } }])
    // 用量记到接收它的那个回合
    expect(harness.log.noted).toContainEqual(usage)
  })
})

describe('列出与等待', () => {
  it('list_agents：根会话在自己那一行标 self，运行计数与上限一并返回', async () => {
    const harness = setup()
    await launchBackground(harness)
    const listed = harness.service.list(harness.rootCaller())
    expect(listed.text).toContain('根会话')
    expect(listed.text).toContain('reviewer')
    expect(listed.text).toContain('运行中 1')
    expect(listed.details).toMatchObject({ running: 1, limit: 4 })
    expect(harness.log.delivered).toHaveLength(0)
    expect(harness.log.started[0].background).toBe(true)
  })

  it('wait_agent：已有待送达的输入立即返回（timedOut=false）；没有就等到超时', async () => {
    const harness = setup()
    const { name, run } = await launchBackground(harness)
    // 给在跑的子会话投一条消息 → 它的下一次 wait 立即返回
    harness.service.send(harness.rootCaller(), { to: name!, message: '看这里' }, 'call-2')
    const immediate = await harness.service.wait(harness.childCaller(name!, run.spec.childId), 30_000, undefined)
    expect(immediate.details).toEqual({ timedOut: false })
    const timeout = await harness.service.wait(harness.rootCaller(), 5, undefined)
    expect(timeout.details).toEqual({ timedOut: true })
  })
})

describe('技能 fork（技能座 context: fork）', () => {
  const INSTRUCTIONS = '<skill_content name="review">审查改动</skill_content>'
  const request = (overrides: Partial<SkillForkRequest> = {}): SkillForkRequest =>
    ({ skill: 'review', description: '分叉审查', instructions: INSTRUCTIONS, task: '看 src/auth', ...overrides })
  /** 起一次技能 fork 并等到它进了 startChild */
  const startFork = async (harness: Harness, input: Partial<SkillForkRequest> = {}, callId = 'call-9') => {
    const promise = harness.service.runSkill(harness.rootCaller(), request(input), undefined, callId)
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1))
    return { promise, run: harness.runs[0] }
  }
  const finish = (run: FakeRun, text = '审查结论'): void => {
    run.emit({ type: 'turnStart' })
    run.emit({ type: 'turnEnd', text, toolCalls: 0, stopReason: 'stop', usage: usage(10) })
    run.emit({ type: 'settled', aborted: false })
    run.finish()
  }
  const reportOf = (result: SkillForkResult): Extract<SkillForkResult, { kind: 'report' }> => {
    if (result.kind !== 'report') throw new Error(`应当返回报告，实际是 ${result.kind}`)
    return result
  }

  it('前台一次性执行：正文作 system prompt、参数作任务、不再委派；报告作结果回去，用量记到调用方回合，不发结算通知', async () => {
    const harness = setup()
    const { promise, run } = await startFork(harness)
    expect(run.spec).toMatchObject({
      definition: { name: 'skill:review', description: '分叉审查', systemPrompt: INSTRUCTIONS, source: 'builtin', injectAgentsMd: true },
      launchedBy: 'main',
      prompt: '[来自智能体 main 的消息]\n请按技能 review 的说明完成下面的任务。\n\n任务：\n看 src/auth',
      fork: false,
      tools: [],
      agentsSection: null,
      depth: 1
    })
    expect(run.spec.limits.foreground).toBe(true)
    expect(harness.persistence.read(PARENT)?.subagents[0]).toMatchObject({
      name: 'skill-1', type: 'skill:review', skill: 'review', background: false, parentCallId: 'call-9', status: 'running'
    })
    // 运行中的快照带发起调用的 id：skill 调用要等子会话结束才返回，渲染层据它在返回前把行绑到这个子会话
    expect(harness.service.states(PARENT)[0]).toMatchObject({ name: 'skill-1', type: 'skill:review', skill: 'review', background: false, parentCallId: 'call-9', status: 'running' })
    expect(harness.log.started[0]).toMatchObject({ background: false, origin: { name: 'skill-1', type: 'skill:review' } })

    finish(run)
    const report = reportOf(await promise)
    expect(report.text).toContain('审查结论')
    expect(report.text).toContain('[子会话回传]')
    // 一次性的子会话：报告里不说「可以继续指挥它」
    expect(report.text).not.toContain('继续指挥')
    expect(report.isError).toBeUndefined()
    expect(report.subagent).toMatchObject({ name: 'skill-1', type: 'skill:review', status: 'completed', turns: 1 })
    expect(harness.log.noted[0]).toMatchObject({ calls: 1, totalTokens: 10 })
    expect(harness.log.delivered).toHaveLength(0)

    // 结束后不能续聊：模型发消息被拒，用户直发报错，list_agents 不再列出它
    const resumed = harness.service.send(harness.rootCaller(), { to: 'skill-1', message: '再来一次' }, 'call-10')
    expect(resumed.isError).toBe(true)
    expect(resumed.text).toContain('一次性的技能执行')
    expect(() => harness.service.sendFromUser(PARENT, run.spec.childId, '再来一次')).toThrow('一次性的技能执行')
    expect(harness.runs).toHaveLength(1)
    expect(harness.service.list(harness.rootCaller()).text).not.toContain('skill-1')
  })

  it('agent 点名的类型提供工具面、模型与权限约束，正文仍是技能说明；解析不出就拒绝，不静默换类型', async () => {
    const harness = setup()
    harness.registry.updateConfig({ limits: { maxDepth: 3 } })
    const rejected = await harness.service.runSkill(harness.rootCaller(), request({ agent: 'ghost' }), undefined, 'call-1')
    if (rejected.kind !== 'rejected') throw new Error(`点名的类型不存在应当拒绝，实际是 ${rejected.kind}`)
    expect(rejected.reason).toContain('技能 "review" 的 agent "ghost" 不可用')
    expect(harness.persistence.read(PARENT)).toBeUndefined()

    const { promise, run } = await startFork(harness, { agent: 'explore' }, 'call-2')
    expect(run.spec.definition).toMatchObject({
      name: 'skill:review', systemPrompt: INSTRUCTIONS, tools: ['read', 'grep', 'find', 'ls', 'tool_search'], injectAgentsMd: false, source: 'builtin'
    })
    // 深度未到上限也不再委派：技能 fork 是一次性的工作者，不会成为任何子会话的启动方
    expect(run.spec.tools).toEqual([])
    expect(run.spec.agentsSection).toBeNull()
    finish(run, '只读结论')
    expect(reportOf(await promise).subagent).toMatchObject({ status: 'completed' })
  })

  it('委派关闭或深度已满：不执行，回 unavailable 让技能在当前会话加载', async () => {
    const harness = setup()
    harness.registry.updateConfig({ limits: { maxDepth: 0 } })
    expect(await harness.service.runSkill(harness.rootCaller(), request(), undefined, 'call-1')).toEqual({ kind: 'unavailable', reason: '委派已关闭' })
    harness.registry.updateConfig({ limits: { maxDepth: 1 } })
    const nested = await harness.service.runSkill(harness.childCaller('agent-1', 'child-x', 1), request(), undefined, 'call-2')
    expect(nested).toEqual({ kind: 'unavailable', reason: '委派深度已达上限 1' })
    expect(harness.runs).toHaveLength(0)
  })

  it('活子会话已达上限：拒绝并给出出路；运行中的技能 fork 占着计数、可被中止；父会话不在时拒绝', async () => {
    const harness = setup()
    harness.registry.updateConfig({ limits: { maxActivePerSession: 1 } })
    await startFork(harness)
    const second = await harness.service.runSkill(harness.rootCaller(), request({ skill: 'lint' }), undefined, 'call-2')
    expect(second).toEqual({ kind: 'rejected', reason: '子会话数量已达上限 1，等现有子会话结束，或用现有子会话完成这项工作' })
    // 运行中：list_agents 列出它（可以被中止），运行计数按全部记录算
    const listed = harness.service.list(harness.rootCaller())
    expect(listed.text).toContain('skill-1（skill:review，running）：分叉审查')
    expect(listed.text).toContain('运行中 1（同时执行上限 4），活子会话 1（上限 1）')
    expect(harness.service.interrupt(harness.rootCaller(), 'skill-1').text).toContain('已请求中止')
    await vi.waitFor(() => expect(harness.runs[0].aborted).toBe(true))

    harness.state.parent = 'missing'
    expect(await harness.service.runSkill(harness.rootCaller(), request(), undefined, 'call-3')).toEqual({ kind: 'rejected', reason: '父会话已不存在' })
  })

  it('重启对账：残留的技能 fork 按中断收口，不进失联说明；skill 标记随索引落盘与读回', () => {
    const harness = setup()
    harness.persistence.write(PARENT, {
      version: 1, seq: 1,
      subagents: [{
        id: 'child-2', name: 'skill-1', type: 'skill:review', description: '分叉审查', depth: 1, fork: false, background: false,
        launchedBy: 'main', parentCallId: 'call-9', createdAt: 1, activations: 1, lastSeq: 1, transcriptCwd: harness.root,
        status: 'running', startedAt: 2, skill: 'review'
      }]
    })
    harness.service.reconcile()
    const stored = harness.persistence.read(PARENT)?.subagents[0]
    expect(stored).toMatchObject({ status: 'interrupted', stopReason: 'host_restart', skill: 'review' })
    expect(stored?.lostNoticePending).toBeUndefined()
    expect(harness.service.takeHostPrefix(PARENT)).toEqual([])
  })
})
