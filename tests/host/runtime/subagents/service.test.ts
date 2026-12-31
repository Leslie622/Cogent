/**
 * 子会话座的服务总控（docs/计划/子会话座实现.md §3.1、§3.8–§3.10）：准入与命名、激活与结算、
 * 收件箱与冷恢复、给在跑/空闲子会话投递、中止与寻址、归档/删除级联、重启对账与代送、过程直播。
 * 装配与运行用假端口（startChild 交回可控的 ChildRun）；碰 pi 的真实装配在 child-bridge 测试里。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvents, ChatMessage, SubagentOrigin, SubagentTurnOrigin, SubagentUsageSummary } from '../../../../src/protocol'
import type { ChildEvent, ChildRunSpec, DelegationCaller, HostMessageOrigin, SubagentServicePorts } from '../../../../src/host/runtime/subagents/types'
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

/** 可驱动的子运行：emit 逐条喂事件，finish 落定 done（服务据此结算） */
interface FakeRun {
  spec: ChildRunSpec
  steers: string[]
  aborted: boolean
  emit: (...events: ChildEvent[]) => void
  finish: (done?: { delivered: boolean; undelivered: string[] }) => void
}

function setup(options: { failStartTimes?: number; limits?: { maxActivePerSession?: number; maxRunningGlobal?: number } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-subagent-service-'))
  roots.push(root)
  const registry = new AgentRegistry(root)
  const persistence = new SubagentPersistence(join(root, 'subagents'))
  const state = {
    parent: 'active' as 'active' | 'archived' | 'missing',
    busy: false,
    run: undefined as object | undefined,
    startFailures: options.failStartTimes ?? 0,
    /** 子转录的呈现投影（直播起止的快照读它）；Error = 读不出来 */
    transcript: [] as ChatMessage[] | Error
  }
  const log = {
    delivered: [] as Array<{ text: string; origin: SubagentTurnOrigin; usage: SubagentUsageSummary | undefined }>,
    steers: [] as Array<{ text: string; origin: HostMessageOrigin }>,
    noted: [] as SubagentUsageSummary[],
    started: [] as Array<{ origin: SubagentOrigin; background: boolean }>,
    settled: [] as Array<{ origin: SubagentOrigin; status: string; turns: number }>,
    updates: [] as unknown[],
    activity: [] as unknown[],
    stream: [] as AgentEvents['subagents.stream'][],
    changes: [] as Array<{ turnId: string; phase: 'begin' | 'finalize' }>
  }
  const runs: FakeRun[] = []
  const ports: SubagentServicePorts = {
    notify: (_method, params) => { log.updates.push(params) },
    notifyActivity: (params) => { log.activity.push(params) },
    notifyStream: (params) => { log.stream.push(params) },
    parentState: () => state.parent,
    parentBusy: () => state.busy,
    parentRun: () => state.run,
    steerParent: (_sessionId, text, origin) => { log.steers.push({ text, origin }); return Promise.resolve(true) },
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
        emit: (...events) => { for (const event of events) sink(event) },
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
    readChildMessages: () => {
      if (state.transcript instanceof Error) throw state.transcript
      return state.transcript
    },
    noteStarted: (_sessionId, origin, info) => { log.started.push({ origin, background: info.background }) },
    noteSettled: (_sessionId, origin, info) => { log.settled.push({ origin, status: info.status, turns: info.turns }) }
  }
  function settledSteer(run: FakeRun, text: string): boolean {
    run.steers.push(text)
    return true
  }
  const service = new SubagentService({ registry, persistence, ports, ...(options.limits !== undefined && { limits: options.limits }) })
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

  it('活子会话上限：超限直接拒绝、不排队（提示语给出两条出路）；并行数调高时不再被旧静态上限 8 卡死', async () => {
    const harness = setup({ limits: { maxActivePerSession: 1 } })
    await launchBackground(harness)
    const second = await harness.service.launch(harness.rootCaller(), { description: '第二份', prompt: '再来', name: 'second' }, undefined, 'call-2')
    expect(second.isError).toBe(true)
    expect(second.text).toBe('子会话数量已达上限 1，等现有子会话结束，或用现有子会话完成这项工作')

    const scaled = setup()
    scaled.registry.updateConfig({ limits: { maxRunningPerSession: 10 } })
    for (let i = 1; i <= 10; i++) {
      const launched = await scaled.service.launch(scaled.rootCaller(), { description: `任务 ${i}`, prompt: `p-${i}`, name: `w-${i}` }, undefined, `call-${i}`)
      expect(launched.isError).toBeUndefined()
    }
    await vi.waitFor(() => expect(scaled.runs).toHaveLength(10))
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
    expect(delivery.origin).toEqual({ kind: 'subagent', names: ['reviewer'], status: 'completed', summary: '做完了' })
    expect(delivery.usage).toMatchObject({ calls: 1, totalTokens: 10 })

    expect(harness.service.states(PARENT)[0]).toMatchObject({ status: 'completed', activations: 1 })
    expect(harness.log.started[0]).toMatchObject({ background: true })
    expect(harness.log.settled[0]).toMatchObject({ status: 'completed', turns: 1 })
    expect(harness.log.changes.filter((entry) => entry.phase === 'begin')).toHaveLength(1)
  })

  it('同一父会话连续派出多个同类型子智能体时优先错开随机颜色', async () => {
    const harness = setup()
    const a = await harness.service.launch(harness.rootCaller(), { description: 'A', prompt: 'A', subagent_type: 'explore', background: true }, undefined, 'call-a')
    const b = await harness.service.launch(harness.rootCaller(), { description: 'B', prompt: 'B', subagent_type: 'explore', background: true }, undefined, 'call-b')
    expect(a.isError).not.toBe(true)
    expect(b.isError).not.toBe(true)
    const states = harness.service.states(PARENT)
    expect(states).toHaveLength(2)
    expect(states[0].color).toBeDefined()
    expect(states[1].color).toBeDefined()
    expect(states[1].color).not.toBe(states[0].color)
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
    // 被中止的运行记账后状态是 interrupted，可再次激活；工具中止带「已被智能体中止」文案
    run.emit({ type: 'turnEnd', text: '', toolCalls: 0, stopReason: 'aborted', usage: usage(3) })
    run.emit({ type: 'settled', aborted: true })
    run.finish()
    await vi.waitFor(() => expect(harness.service.states(PARENT)[0].status).toBe('interrupted'))
    expect(harness.log.delivered.at(-1)?.text).toContain('已被智能体中止，没有做完')
  })

  it('用户界面停止与工具批次排空：用户停止带禁续跑/禁接管引导，父忙只在 onParentToolBatchEnd 合流', async () => {
    const harness = setup()
    harness.state.busy = true
    const { run } = await launchBackground(harness, { name: 'disk-check' })
    expect(harness.service.interruptFromUser(PARENT, run.spec.childId)).toBe(true)
    await vi.waitFor(() => expect(run.aborted).toBe(true))
    run.emit({ type: 'turnEnd', text: '', toolCalls: 0, stopReason: 'aborted', usage: usage(2) })
    run.emit({ type: 'settled', aborted: true })
    run.finish()
    await vi.waitFor(() => expect(harness.service.states(PARENT)[0].status).toBe('interrupted'))
    // 父忙期间不急着 steer 抢断，也不立即起合成回合
    expect(harness.log.steers).toEqual([])
    expect(harness.log.delivered).toHaveLength(0)

    // 纯文本父回合结束 → flush → 另起合成回合，通知写明用户主动停止并禁止模型代跑
    harness.state.busy = false
    harness.service.onParentRunEnded(PARENT)
    expect(harness.log.delivered).toHaveLength(1)
    expect(harness.log.delivered[0].text).toContain('已被用户主动停止，没有做完')
    expect(harness.log.delivered[0].text).toContain('不要用 send_message 让它继续或重跑，也不要由你自己接手去执行它未完成的工作')

    // 对照：若父回合进入工具批次边界（onParentToolBatchEnd），等待中的通知才经 steer 合流
    harness.state.busy = true
    harness.service.send(harness.childCaller('disk-check', run.spec.childId), { to: 'main', message: '补报进度' }, 'call-m')
    expect(harness.log.steers).toEqual([])
    await harness.service.onParentToolBatchEnd(PARENT)
    expect(harness.log.steers).toHaveLength(1)
    expect(harness.log.steers[0].text).toContain('补报进度')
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
    expect(listed.details).toMatchObject({ running: 1, limit: 6 })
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

    // 结束后不能续聊：模型发消息被拒，list_agents 不再列出它
    const resumed = harness.service.send(harness.rootCaller(), { to: 'skill-1', message: '再来一次' }, 'call-10')
    expect(resumed.isError).toBe(true)
    expect(resumed.text).toContain('一次性的技能执行')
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
      name: 'skill:review', systemPrompt: INSTRUCTIONS, tools: ['read', 'grep', 'find', 'ls', 'tool_search', 'web_fetch', 'web_search'], injectAgentsMd: false, source: 'builtin'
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
    const harness = setup({ limits: { maxActivePerSession: 1 } })
    await startFork(harness)
    const second = await harness.service.runSkill(harness.rootCaller(), request({ skill: 'lint' }), undefined, 'call-2')
    expect(second).toEqual({ kind: 'rejected', reason: '子会话数量已达上限 1，等现有子会话结束，或用现有子会话完成这项工作' })
    // 运行中：list_agents 列出它（可以被中止），运行计数按全部记录算
    const listed = harness.service.list(harness.rootCaller())
    expect(listed.text).toContain('skill-1（skill:review，running）：分叉审查')
    expect(listed.text).toContain('运行中 1（同时执行上限 6），活子会话 1（上限 1）')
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

// ———— 过程直播（subagents.stream）————

describe('过程直播', () => {
  const message = (id: string, role: 'user' | 'assistant', content: string): ChatMessage => ({ id, role, content, timestamp: 1 })
  const toolStart = (callId: string, name = 'read', summary = 'a.ts'): Extract<ChildEvent, { type: 'toolStart' }> => ({ type: 'toolStart', callId, name, summary, kind: 'read' })
  const toolEnd = (callId: string, name = 'read', isError = false): Extract<ChildEvent, { type: 'toolEnd' }> => ({
    type: 'toolEnd', callId, name, isError, summary: '读到 12 行', diff: undefined, fileRefs: [], mcpResult: undefined, subagent: undefined
  })
  /** 某个子会话收到的直播事件（去掉信封） */
  const eventsOf = (harness: Harness, subagentId: string) => harness.log.stream.filter((item) => item.subagentId === subagentId).map((item) => item.event)

  it('一次运行的事件顺序：run.started 带历史快照 → 输入气泡 → 思考与正文增量 → 工具起止 → run.completed 带权威转录', async () => {
    const harness = setup()
    const history = [message('u1', 'user', '上一轮的任务'), message('a1', 'assistant', '上一轮的报告')]
    const full = [...history, message('u2', 'user', '审查 src/a.ts'), message('a2', 'assistant', '结论')]
    harness.state.transcript = history
    const { run } = await launchBackground(harness)
    const childId = run.spec.childId
    const runId = run.spec.changeTurn.turnId
    // 排队、装配到句柄交出都没有直播：run.started 一定是第一条
    expect(harness.log.stream).toEqual([])

    run.emit({ type: 'runStart' })
    expect(harness.log.stream).toEqual([{ sessionId: PARENT, subagentId: childId, event: { method: 'run.started', params: { runId, messages: history } } }])

    // 与 pi 的实际顺序一致：先开轮，首条任务才进转录
    run.emit({ type: 'turnStart' }, { type: 'inputDelivered', text: '审查 src/a.ts', timestamp: 7 })
    run.emit({ type: 'thinkingDelta', delta: '先看' })
    run.emit({ type: 'textDelta', delta: '结论' })
    run.emit(toolStart('c1'))
    // 工具还没有可显示的输出：不发 progress
    run.emit({ type: 'toolProgress', callId: 'c1', text: '' })
    run.emit({ type: 'toolProgress', callId: 'c1', text: 'a.ts:1' })
    run.emit(toolEnd('c1'))
    // 账本专用的事件（轮次起止、审批与提问的挂起起止）没有直播对应
    run.emit({ type: 'turnEnd', text: '结论', toolCalls: 1, stopReason: 'toolUse', usage: usage(5) })
    run.emit({ type: 'interactionStart', kind: 'approval' }, { type: 'interactionEnd' })
    expect(eventsOf(harness, childId).slice(1)).toEqual([
      { method: 'input.delivered', params: { messageId: `${runId}:1`, text: '审查 src/a.ts', timestamp: 7 } },
      { method: 'message.delta', params: { messageId: runId, delta: '先看', kind: 'thinking' } },
      { method: 'message.delta', params: { messageId: runId, delta: '结论', kind: 'text' } },
      { method: 'tool.started', params: { callId: 'c1', name: 'read', kind: 'read', summary: 'a.ts' } },
      { method: 'tool.progress', params: { callId: 'c1', text: 'a.ts:1' } },
      { method: 'tool.completed', params: { callId: 'c1', isError: false, summary: '读到 12 行' } }
    ])

    // 落定时转录已定稿：权威全量随终态下发，替换此前的直播项
    harness.state.transcript = full
    run.emit({ type: 'settled', aborted: false })
    run.finish()
    await vi.waitFor(() => expect(harness.log.settled).toHaveLength(1))
    expect(eventsOf(harness, childId)).toHaveLength(8)
    expect(eventsOf(harness, childId).at(-1)).toEqual({ method: 'run.completed', params: { runId, messages: full } })
  })

  it('工具结束带全组呈现字段：结果摘要、diff、文件引用、MCP 富内容与嵌套子会话的绑定', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness)
    run.emit({ type: 'runStart' })
    run.emit({
      type: 'toolEnd', callId: 'edit-1', name: 'edit', isError: false, summary: '已更新 a.ts', diff: '@@ -1 +1 @@\n-old\n+new',
      fileRefs: [{ path: join(harness.root, 'a.ts') }], mcpResult: { images: [{ data: 'AA==', mimeType: 'image/png' }] },
      subagent: { childSessionId: 'grandchild-1', name: 'agent-2', type: 'general' }
    })
    expect(eventsOf(harness, run.spec.childId).at(-1)).toEqual({
      method: 'tool.completed',
      params: {
        callId: 'edit-1', isError: false, summary: '已更新 a.ts', diff: '@@ -1 +1 @@\n-old\n+new',
        fileRefs: [{ path: join(harness.root, 'a.ts') }], mcpResult: { images: [{ data: 'AA==', mimeType: 'image/png' }] },
        subagent: { childSessionId: 'grandchild-1', name: 'agent-2', type: 'general' }
      }
    })
    // 出错的工具：只有错误标记与摘要，空字段不带
    run.emit({ ...toolEnd('bash-1', 'bash', true), summary: '命令以状态码 1 结束' })
    expect(eventsOf(harness, run.spec.childId).at(-1)).toEqual({ method: 'tool.completed', params: { callId: 'bash-1', isError: true, summary: '命令以状态码 1 结束' } })
  })

  it('运行中投递的消息进了转录也是一条输入气泡：序号在本次激活内递增', async () => {
    const harness = setup()
    const { name, run } = await launchBackground(harness)
    const runId = run.spec.changeTurn.turnId
    run.emit({ type: 'runStart' }, { type: 'inputDelivered', text: '审查 src/a.ts', timestamp: 1 })
    harness.service.send(harness.rootCaller(), { to: name!, message: '补一句' }, 'call-2')
    // pi 在下一步模型请求前送达（bridge 折成 inputDelivered）
    const steered = '[来自智能体 main 的消息]\n补一句'
    run.emit({ type: 'inputDelivered', text: steered, timestamp: 2 })
    expect(eventsOf(harness, run.spec.childId).slice(1)).toEqual([
      { method: 'input.delivered', params: { messageId: `${runId}:1`, text: '审查 src/a.ts', timestamp: 1 } },
      { method: 'input.delivered', params: { messageId: `${runId}:2`, text: steered, timestamp: 2 } }
    ])
  })

  it('终态按结束原因分：出错是 run.failed(error)，用户停止、达轮数上限是 run.failed(aborted) 带说明；都带权威转录', async () => {
    const harness = setup()
    const transcript = [message('u1', 'user', '任务'), message('a1', 'assistant', '做了一半')]
    harness.state.transcript = transcript

    const failed = (await launchBackground(harness, { name: 'failed-one' })).run
    failed.emit({ type: 'runStart' }, { type: 'settled', aborted: false, error: '401 unauthorized' })
    failed.finish({ delivered: false, undelivered: [] })
    await vi.waitFor(() => expect(harness.service.states(PARENT)[0].status).toBe('failed'))
    expect(eventsOf(harness, failed.spec.childId).at(-1)).toEqual({
      method: 'run.failed',
      params: { runId: failed.spec.changeTurn.turnId, reason: 'error', message: '401 unauthorized', messages: transcript }
    })

    const stopped = (await launchBackground(harness, { name: 'stopped-one' })).run
    stopped.emit({ type: 'runStart' })
    expect(harness.service.interruptFromUser(PARENT, stopped.spec.childId)).toBe(true)
    await vi.waitFor(() => expect(stopped.aborted).toBe(true))
    stopped.emit({ type: 'turnEnd', text: '', toolCalls: 0, stopReason: 'aborted', usage: undefined }, { type: 'settled', aborted: true })
    stopped.finish()
    await vi.waitFor(() => expect(eventsOf(harness, stopped.spec.childId).at(-1)?.method).toBe('run.failed'))
    expect(eventsOf(harness, stopped.spec.childId).at(-1)).toEqual({
      method: 'run.failed',
      params: { runId: stopped.spec.changeTurn.turnId, reason: 'aborted', message: '已停止', messages: transcript }
    })

    // 达轮数上限：账本在 turnEnd 上中止
    harness.registry.updateConfig({ limits: { maxTurns: 1 } })
    const limited = (await launchBackground(harness, { name: 'limited-one' })).run
    limited.emit({ type: 'runStart' }, { type: 'turnStart' }, { type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: usage(3) })
    await vi.waitFor(() => expect(limited.aborted).toBe(true))
    limited.emit({ type: 'settled', aborted: true })
    limited.finish()
    await vi.waitFor(() => expect(eventsOf(harness, limited.spec.childId).at(-1)?.method).toBe('run.failed'))
    expect(eventsOf(harness, limited.spec.childId).at(-1)).toMatchObject({
      method: 'run.failed',
      params: { reason: 'aborted', message: '已达轮数上限（1 轮），运行被中止', messages: transcript }
    })

    // 缺省不限轮数（maxTurns=0）并带 30 分钟时长兜底：连续超过 30 轮也不被轮数中止，按超时规格透传
    harness.registry.updateConfig({ limits: { maxTurns: 0, maxDurationMinutes: 25 } })
    const unlimited = (await launchBackground(harness, { name: 'unlimited-one' })).run
    expect(unlimited.spec.limits).toEqual({ foreground: false, maxDurationMs: 25 * 60_000 })
    unlimited.emit({ type: 'runStart' }, { type: 'turnStart' })
    for (let i = 0; i < 35; i++) {
      unlimited.emit({ type: 'turnEnd', text: '', toolCalls: 1, stopReason: 'toolUse', usage: usage(1) })
    }
    expect(unlimited.aborted).toBe(false)
    unlimited.emit({ type: 'turnEnd', text: '全部做完', toolCalls: 0, stopReason: 'stop', usage: usage(5) }, { type: 'settled', aborted: false })
    unlimited.finish()
    await vi.waitFor(() => expect(eventsOf(harness, unlimited.spec.childId).at(-1)?.method).toBe('run.completed'))
  })

  it('没有直播的激活：装配前就失败、排队中被停都不发任何事件', async () => {
    const harness = setup({ failStartTimes: 1 })
    await harness.service.launch(harness.rootCaller(), { description: '审查改动', prompt: '第一份指示', name: 'reviewer' }, undefined, 'call-1')
    await vi.waitFor(() => expect(harness.log.delivered).toHaveLength(1))
    expect(harness.log.stream).toEqual([])

    // 第二个排在执行闸门外，还没装配就被停下
    harness.registry.updateConfig({ limits: { maxRunningPerSession: 1 } })
    await launchBackground(harness, { name: 'worker-1' })
    const launch = harness.service.launch(harness.rootCaller(), { description: '排队的那份', prompt: '等一等', name: 'worker-2' }, undefined, 'call-2')
    const queued = harness.service.states(PARENT).find((state) => state.name === 'worker-2')!
    expect(queued.status).toBe('queued')
    expect(harness.service.interruptFromUser(PARENT, queued.id)).toBe(true)
    await launch
    await vi.waitFor(() => expect(harness.service.states(PARENT).find((state) => state.name === 'worker-2')?.status).toBe('interrupted'))
    expect(eventsOf(harness, queued.id)).toEqual([])
  })

  it('转录读不出来不拦运行：run.started 与终态都不带 messages，直播事件照发', async () => {
    const harness = setup()
    harness.state.transcript = new Error('EACCES: permission denied')
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { run } = await launchBackground(harness)
      const runId = run.spec.changeTurn.turnId
      run.emit({ type: 'runStart' }, { type: 'textDelta', delta: '写' }, { type: 'settled', aborted: false })
      run.finish()
      await vi.waitFor(() => expect(harness.log.settled).toHaveLength(1))
      expect(eventsOf(harness, run.spec.childId)).toEqual([
        { method: 'run.started', params: { runId } },
        { method: 'message.delta', params: { messageId: runId, delta: '写', kind: 'text' } },
        { method: 'run.completed', params: { runId } }
      ])
      expect(harness.service.states(PARENT)[0].status).toBe('completed')
    } finally {
      stderr.mockRestore()
    }
  })

  it('父会话被彻底删除后不再有直播：没有接收方，终态也不发', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness)
    run.emit({ type: 'runStart' })
    expect(eventsOf(harness, run.spec.childId)).toHaveLength(1)
    harness.service.onParentDeleted(PARENT)
    await vi.waitFor(() => expect(run.aborted).toBe(true))
    run.emit({ type: 'textDelta', delta: '晚到' }, { type: 'settled', aborted: true })
    run.finish()
    await vi.waitFor(() => expect(harness.log.settled).toHaveLength(1))
    expect(eventsOf(harness, run.spec.childId)).toHaveLength(1)
  })

  it('再次激活是另一条直播：新的 runId，输入序号从 1 起算', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness)
    run.emit({ type: 'runStart' }, { type: 'inputDelivered', text: '第一轮任务', timestamp: 1 }, { type: 'settled', aborted: false })
    run.finish()
    await vi.waitFor(() => expect(harness.log.settled).toHaveLength(1))
    const firstId = run.spec.changeTurn.turnId

    const resumed = harness.service.send(harness.rootCaller(), { to: 'reviewer', message: '再来' }, 'call-2')
    expect(resumed.text).toContain('已为此开始新的一轮')
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2))
    const second = harness.runs[1]
    second.emit({ type: 'runStart' }, { type: 'inputDelivered', text: '[来自智能体 main 的消息]\n再来', timestamp: 2 })
    const events = eventsOf(harness, second.spec.childId)
    expect(events.at(-2)).toMatchObject({ method: 'run.started' })
    expect((events.at(-2) as { params: { runId: string } }).params.runId).not.toBe(firstId)
    expect(events.at(-1)).toMatchObject({ method: 'input.delivered' })
    expect((events.at(-1) as { params: { messageId: string } }).params.messageId).toMatch(/:1$/)
  })
})

describe('执行闸门与并发边界回归', () => {
  it('全局上限让出名额时推进其他等待中的父会话，不跨会话饿死', async () => {
    const harness = setup({ limits: { maxRunningGlobal: 1 } })
    const { run: first } = await launchBackground(harness, { name: 'a1' })
    const secondLaunch = harness.service.launch({ parentSessionId: 'parent-2', selfName: 'main', depth: 0, definitions: harness.definitions }, { description: '二号工作区', prompt: '执行', name: 'b1' }, undefined, 'call-2')
    await secondLaunch
    expect(harness.runs).toHaveLength(1)
    expect(harness.service.states('parent-2')[0].status).toBe('queued')

    await completeRun(harness, first)
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2))
    expect(harness.runs[1].spec.parentSessionId).toBe('parent-2')
    expect(harness.service.states('parent-2')[0].status).toBe('running')
  })

  it('排队态刚进泵就被中止后立即续聊：旧微任务不串场，globalRunning 与激活数保持唯一', async () => {
    const harness = setup({ limits: { maxRunningGlobal: 1 } })
    harness.registry.updateConfig({ limits: { maxRunningPerSession: 1 } })
    const firstLaunch = harness.service.launch(harness.rootCaller(), { description: '任务一', prompt: 'p1', name: 'worker' }, undefined, 'call-1')
    // 同一同步帧内（pump 已放进 running 并安排 start 微任务，phase 仍为 queued）：中止第 1 次激活并立即续聊第 2 次激活
    expect(harness.service.interrupt(harness.rootCaller(), 'worker').details).toEqual({ accepted: true })
    const resumed = harness.service.send(harness.rootCaller(), { to: 'worker', message: '重来' }, 'call-2')
    expect(resumed.details).toMatchObject({ delivery: 'resumed' })
    await firstLaunch
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1))
    expect(harness.runs[0].spec.origin.activationSeq).toBe(2)
    await completeRun(harness, harness.runs[0])
    // 确认名额未泄漏：再启动下一个时不被全局上限 1 卡死
    const next = await harness.service.launch(harness.rootCaller(), { description: '任务二', prompt: 'p2', name: 'other' }, undefined, 'call-3')
    expect(next.isError).toBeUndefined()
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2))
  })

  it('preStart 严格先于后续运行态 steer 送达，且 steer 拒绝异常进入收件箱不产生未捕获拒绝', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-subagent-steer-'))
    roots.push(root)
    const registry = new AgentRegistry(root)
    const persistence = new SubagentPersistence(join(root, 'subagents'))
    let resolveSteerGate!: (value: boolean) => void
    const steers: string[] = []
    let finishRun!: () => void
    let failNextSteer = false
    const ports: SubagentServicePorts = {
      notify: () => {},
      notifyActivity: () => {},
      notifyStream: () => {},
      parentState: () => 'active',
      parentBusy: () => false,
      parentRun: () => undefined,
      steerParent: () => Promise.resolve(true),
      pendingInput: () => false,
      deliver: () => 'started',
      noteUsage: () => {},
      startChild: (spec) => Promise.resolve({
        childId: spec.childId,
        transcriptFile: undefined,
        steer: (text) => {
          steers.push(text)
          if (failNextSteer) return Promise.reject(new Error('steer 失败'))
          if (steers.length === 1) return new Promise<boolean>((resolve) => { resolveSteerGate = resolve })
          return Promise.resolve(true)
        },
        abort: () => Promise.resolve(),
        done: new Promise((resolve) => { finishRun = () => resolve({ aborted: false, delivered: true, undelivered: [] }) })
      }),
      changes: { begin: () => {}, finishEmpty: () => true, finalize: () => Promise.resolve() },
      workspaceOf: () => ({ cwd: root, roots: [root] }),
      readChildMessages: () => [],
      noteStarted: () => {},
      noteSettled: () => {}
    }
    const service = new SubagentService({ registry, persistence, ports })
    const definitions = registry.snapshot([root]).agents
    const caller: DelegationCaller = { parentSessionId: PARENT, selfName: 'main', depth: 0, definitions }
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      await service.launch(caller, { description: '排序检查', prompt: '首条', name: 'ordered' }, undefined, 'call-1')
      // 装配尚未进 running 前的投递进 preStart
      service.send(caller, { to: 'ordered', message: '第一句' }, 'call-2')
      await vi.waitFor(() => expect(steers).toHaveLength(1))
      // preStart 第一条还在 steer() await 上：此刻再发一句仍应排在它后面（activation.run 尚未公开）
      service.send(caller, { to: 'ordered', message: '第二句' }, 'call-3')
      expect(steers).toHaveLength(1)
      resolveSteerGate(true)
      await vi.waitFor(() => expect(steers).toEqual(['[来自智能体 main 的消息]\n第一句', '[来自智能体 main 的消息]\n第二句']))
      // 运行态 steer 抛 reject 时回收入件箱且无 unhandledRejection
      failNextSteer = true
      service.send(caller, { to: 'ordered', message: '第三句失败' }, 'call-4')
      await vi.waitFor(() => expect(steers).toHaveLength(3))
      finishRun()
      await vi.waitFor(() => expect(service.states(PARENT)[0].status).toBe('completed'))
      expect(persistence.read(PARENT)?.subagents[0].inbox).toEqual(['[来自智能体 main 的消息]\n第三句失败'])
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('settle 在 changes.finalize 异步收尾期间保持互斥，窗内续聊排入延后激活不互相覆盖', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-subagent-finalize-'))
    roots.push(root)
    const registry = new AgentRegistry(root)
    const persistence = new SubagentPersistence(join(root, 'subagents'))
    const delivered: string[] = []
    const runs: Array<{ spec: ChildRunSpec; finish: () => void; emit: (...events: ChildEvent[]) => void }> = []
    let releaseFinalize!: () => void
    const finalizeStarted = vi.fn()
    const finalizeGate = new Promise<void>((resolve) => { releaseFinalize = resolve })
    const ports: SubagentServicePorts = {
      notify: () => {},
      notifyActivity: () => {},
      notifyStream: () => {},
      parentState: () => 'active',
      parentBusy: () => false,
      parentRun: () => undefined,
      steerParent: () => Promise.resolve(true),
      pendingInput: () => false,
      deliver: (_id, text) => { delivered.push(text); return 'started' },
      noteUsage: () => {},
      startChild: (spec, sink) => {
        let done!: (d: { aborted: boolean; delivered: boolean; undelivered: string[] }) => void
        const entry = {
          spec,
          emit: (...events: ChildEvent[]) => { for (const event of events) sink(event) },
          finish: () => done({ aborted: false, delivered: true, undelivered: [] })
        }
        runs.push(entry)
        return Promise.resolve({
          childId: spec.childId,
          transcriptFile: undefined,
          steer: () => Promise.resolve(true),
          abort: () => Promise.resolve(),
          done: new Promise((resolve) => { done = resolve })
        })
      },
      changes: {
        begin: () => {},
        finishEmpty: () => false,
        finalize: () => {
          finalizeStarted()
          return finalizeGate
        }
      },
      workspaceOf: () => ({ cwd: root, roots: [root] }),
      readChildMessages: () => [],
      noteStarted: () => {},
      noteSettled: () => {}
    }
    const service = new SubagentService({ registry, persistence, ports })
    const definitions = registry.snapshot([root]).agents
    const caller: DelegationCaller = { parentSessionId: PARENT, selfName: 'main', depth: 0, definitions }

    await service.launch(caller, { description: '改文件', prompt: '第一次任务', name: 'editor' }, undefined, 'call-1')
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    runs[0].emit(
      { type: 'turnStart' },
      { type: 'runStart' },
      { type: 'textDelta', delta: '第一轮结论' },
      { type: 'turnEnd', text: '第一轮结论', toolCalls: 0, stopReason: 'stop', usage: usage(3) },
      { type: 'settled', aborted: false }
    )
    runs[0].finish()
    await vi.waitFor(() => expect(finalizeStarted).toHaveBeenCalledOnce())

    // finalize 窗口期间：首轮尚未发布终态；此时续聊不会覆写首轮 activation，而是延后到收口后起第二轮
    expect(service.states(PARENT)[0].status).toBe('running')
    expect(service.interruptFromUser(PARENT, runs[0].spec.childId)).toBe(false)
    const queued = service.send(caller, { to: 'editor', message: '继续修第二处' }, 'call-2')
    expect(queued.details).toMatchObject({ delivery: 'queued' })
    expect(runs).toHaveLength(1)
    expect(delivered).toEqual([])

    // 放行 finalize：首轮先落盘并通知父会话，紧接着第二轮激活按原序启动
    releaseFinalize()
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('第一轮结论')
    expect(runs[1].spec.origin.activationSeq).toBe(2)
    expect(runs[1].spec.prompt).toContain('继续修第二处')
    expect(service.states(PARENT)[0].activations).toBe(2)
  })

  it('parentCallId 锁定首次启动调用：续聊与兄弟互发都不改写回退归属', async () => {
    const harness = setup()
    const first = await launchBackground(harness, { name: 'alpha' })
    expect(harness.service.states(PARENT)[0].parentCallId).toBe('call-1')
    await completeRun(harness, first.run)

    // Turn 2 主会话续聊（call-2）：parentCallId 必须保持 call-1
    harness.service.send(harness.rootCaller(), { to: 'alpha', message: '续聊指令' }, 'call-2')
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2))
    expect(harness.service.states(PARENT)[0].parentCallId).toBe('call-1')
    expect(harness.runs[1].spec.origin.parentCallId).toBe('call-1')
    await completeRun(harness, harness.runs[1])

    // 兄弟子会话 beta 发送消息（call-sib）：alpha 的 parentCallId 仍保持 call-1
    const beta = await harness.service.launch(harness.rootCaller(), { description: '兄弟', prompt: 'p', name: 'beta' }, undefined, 'call-beta')
    expect(beta.isError).toBeUndefined()
    await vi.waitFor(() => expect(harness.runs).toHaveLength(3))
    harness.service.send(harness.childCaller('beta', harness.runs[2].spec.childId), { to: 'alpha', message: '兄弟问候' }, 'call-sib')
    await vi.waitFor(() => expect(harness.runs).toHaveLength(4))
    expect(harness.service.states(PARENT).find((s) => s.name === 'alpha')?.parentCallId).toBe('call-1')
    await completeRun(harness, harness.runs[3])

    // 回退 Turn 2（call-2）不得丢弃或删除 Turn 1 启动的 alpha
    expect(harness.service.discardedChildren(PARENT, new Set(['call-2']))).toEqual([])
    expect(harness.service.onParentRewound(PARENT, new Set(['call-2']))).toEqual([])
    expect(harness.service.states(PARENT).map((s) => s.name)).toContain('alpha')
    expect(harness.service.discardedChildren(PARENT, new Set(['call-1'])).map((c) => c.name)).toEqual(['alpha'])
  })

  it('退出与归档窗口内结算不投递根会话、不唤醒子启动方，也不把状态改成 queued', async () => {
    // 场景 A：父会话归档后，二级子会话自然完成 -> 结算落入一级子会话 inbox，不新起激活
    const archivedHarness = setup()
    archivedHarness.registry.updateConfig({ limits: { maxDepth: 2 } })
    const parentChild = await launchBackground(archivedHarness, { name: 'lead' })
    const leaf = await archivedHarness.service.launch(
      archivedHarness.childCaller('lead', parentChild.run.spec.childId),
      { description: '叶子任务', prompt: 'run leaf', name: 'leaf' },
      undefined,
      'call-leaf'
    )
    expect(leaf.isError).toBeUndefined()
    await vi.waitFor(() => expect(archivedHarness.runs).toHaveLength(2))
    const leafRun = archivedHarness.runs[1]
    await completeRun(archivedHarness, parentChild.run)
    archivedHarness.state.parent = 'archived'
    archivedHarness.service.onParentArchived(PARENT, true)
    leafRun.emit({ type: 'turnStart' }, { type: 'turnEnd', text: '叶子完成', toolCalls: 0, stopReason: 'stop', usage: usage(5) }, { type: 'settled', aborted: false })
    leafRun.finish()
    await vi.waitFor(() => expect(archivedHarness.service.states(PARENT).find((s) => s.name === 'leaf')?.status).toBe('interrupted'))
    expect(archivedHarness.runs).toHaveLength(2)
    const leadStored = archivedHarness.persistence.read(PARENT)?.subagents.find((s) => s.name === 'lead')
    expect(leadStored?.status).toBe('completed')
    expect(leadStored?.inbox?.some((item) => item.includes('叶子完成'))).toBe(true)

    // 场景 B：shutdown() 进行中，自然完成的后台子会话不向根会话投递通知
    const shutdownHarness = setup()
    const running = await launchBackground(shutdownHarness, { name: 'closing' })
    const shutdownPromise = shutdownHarness.service.shutdown()
    await vi.waitFor(() => expect(running.run.aborted).toBe(true))
    running.run.emit({ type: 'turnStart' }, { type: 'turnEnd', text: '刚巧做完', toolCalls: 0, stopReason: 'stop', usage: usage(4) }, { type: 'settled', aborted: false })
    running.run.finish()
    await shutdownPromise
    expect(shutdownHarness.log.delivered).toEqual([])
  })

  it('lost-wakeup 竞态：自然完成时未消费的 undelivered 或优雅拒收的 steer 立刻唤醒子会话；主动中止则保留在收件箱', async () => {
    // 场景 A：done.undelivered 在自然完成时返回 -> 自动再起一轮消费
    const h1 = setup()
    const first = await launchBackground(h1, { name: 'depth1' })
    first.run.emit({ type: 'turnStart' }, { type: 'turnEnd', text: '第一轮完成', toolCalls: 0, stopReason: 'stop', usage: usage(5) }, { type: 'settled', aborted: false })
    first.run.finish({ delivered: true, undelivered: ['[来自智能体 depth2 的消息]\n晚到的结算'] })
    await vi.waitFor(() => expect(h1.runs).toHaveLength(2))
    expect(h1.runs[1].spec.prompt).toBe('[来自智能体 depth2 的消息]\n晚到的结算')
    await completeRun(h1, h1.runs[1], '已处理晚到结算')

    // 场景 B：优雅拒收（steer 返回 false）且运行自然完成 -> 自动唤醒
    const root = mkdtempSync(join(tmpdir(), 'cogent-subagent-missed-steer-'))
    roots.push(root)
    const registry = new AgentRegistry(root)
    const persistence = new SubagentPersistence(join(root, 'subagents'))
    const runs: Array<{ spec: ChildRunSpec; emit: (...events: ChildEvent[]) => void; finish: (done?: { delivered: boolean; undelivered: string[] }) => void }> = []
    let rejectNext = true
    const service = new SubagentService({
      registry, persistence,
      ports: {
        notify: () => {}, notifyActivity: () => {}, notifyStream: () => {},
        parentState: () => 'active', parentBusy: () => false, parentRun: () => undefined,
        steerParent: () => Promise.resolve(true), pendingInput: () => false,
        deliver: () => 'started', noteUsage: () => {},
        startChild: (spec, sink) => {
          let done!: (d: { aborted: boolean; delivered: boolean; undelivered: string[] }) => void
          const entry = {
            spec,
            emit: (...events: ChildEvent[]) => { for (const event of events) sink(event) },
            finish: (d: { delivered: boolean; undelivered: string[] } = { delivered: true, undelivered: [] }) => done({ aborted: false, ...d })
          }
          runs.push(entry)
          return Promise.resolve({
            childId: spec.childId, transcriptFile: undefined,
            steer: () => {
              if (rejectNext) { rejectNext = false; return Promise.resolve(false) }
              return Promise.resolve(true)
            },
            abort: () => Promise.resolve(),
            done: new Promise((resolve) => { done = resolve })
          })
        },
        changes: { begin: () => {}, finishEmpty: () => true, finalize: () => Promise.resolve() },
        workspaceOf: () => ({ cwd: root, roots: [root] }),
        readChildMessages: () => [], noteStarted: () => {}, noteSettled: () => {}
      }
    })
    const caller: DelegationCaller = { parentSessionId: PARENT, selfName: 'main', depth: 0, definitions: registry.snapshot([root]).agents }
    await service.launch(caller, { description: '任务', prompt: '首轮', name: 'w' }, undefined, 'call-1')
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    service.send(caller, { to: 'w', message: '收尾瞬间抵达' }, 'call-2')
    runs[0].emit({ type: 'turnStart' }, { type: 'turnEnd', text: '结束', toolCalls: 0, stopReason: 'stop', usage: usage(2) }, { type: 'settled', aborted: false })
    runs[0].finish()
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(runs[1].spec.prompt).toBe('[来自智能体 main 的消息]\n收尾瞬间抵达')

    // 场景 C：被主动中止时，undelivered 留在 inbox，不得擅自重启
    const h3 = setup()
    const cancelled = await launchBackground(h3, { name: 'stopped' })
    h3.service.interruptFromUser(PARENT, cancelled.run.spec.childId)
    await vi.waitFor(() => expect(cancelled.run.aborted).toBe(true))
    cancelled.run.emit({ type: 'settled', aborted: true })
    cancelled.run.finish({ delivered: true, undelivered: ['[来自智能体 main 的消息]\n中止时未消费'] })
    await vi.waitFor(() => expect(h3.service.states(PARENT)[0].status).toBe('interrupted'))
    expect(h3.runs).toHaveLength(1)
    expect(h3.persistence.read(PARENT)?.subagents[0].inbox).toEqual(['[来自智能体 main 的消息]\n中止时未消费'])
  })

  it('stopParentForDelete 等待运行中子会话收尾后再删盘；回退中拒绝新准入', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness, { name: 'draining' })
    let resolved = false
    const deleting = harness.service.stopParentForDelete(PARENT, 5_000).then(() => { resolved = true })
    await vi.waitFor(() => expect(run.aborted).toBe(true))
    // 子会话尚未落定时，磁盘目录不能提前删除
    expect(resolved).toBe(false)
    expect(harness.persistence.read(PARENT)?.subagents).toHaveLength(1)
    run.emit({ type: 'settled', aborted: true })
    run.finish()
    await deleting
    expect(harness.persistence.read(PARENT)).toBeUndefined()

    // 回退窗口内准入被拒绝
    const root = mkdtempSync(join(tmpdir(), 'cogent-subagent-rewind-'))
    roots.push(root)
    const registry = new AgentRegistry(root)
    const persistence = new SubagentPersistence(join(root, 'subagents'))
    const rewinding = { value: true }
    const service = new SubagentService({
      registry, persistence,
      ports: {
        notify: () => {}, notifyActivity: () => {}, notifyStream: () => {},
        parentState: () => 'active', parentBusy: () => rewinding.value, isParentRewinding: () => rewinding.value,
        parentRun: () => undefined, steerParent: () => Promise.resolve(true), pendingInput: () => false,
        deliver: () => 'started', noteUsage: () => {},
        startChild: () => Promise.reject(new Error('不应启动')),
        changes: { begin: () => {}, finishEmpty: () => true, finalize: () => Promise.resolve() },
        workspaceOf: () => ({ cwd: root, roots: [root] }),
        readChildMessages: () => [], noteStarted: () => {}, noteSettled: () => {}
      }
    })
    const caller: DelegationCaller = { parentSessionId: PARENT, selfName: 'main', depth: 0, definitions: registry.snapshot([root]).agents }
    const rejected = await service.launch(caller, { description: '回退中', prompt: 'p', name: 'x' }, undefined, 'call-r')
    expect(rejected.isError).toBe(true)
    expect(rejected.text).toContain('回退对话')
  })

  it('子会话重试状态写入目录快照并在恢复或落定后清除', async () => {
    const harness = setup()
    const { run } = await launchBackground(harness, { name: 'retrying' })
    const retry = {
      sessionId: run.spec.childId,
      itemId: 'retry:op1:r1',
      operationId: 'op1',
      requestId: 'r1',
      revision: 1,
      scope: 'subagent' as const,
      retryIndex: 1,
      maxRetries: 3,
      retryDelayMs: 1500,
      category: 'rate_limit' as const,
      status: 'waiting' as const,
      canRetryNow: false as const,
      updatedAt: 10
    }
    run.emit({ type: 'retryChanged', state: retry })
    expect(harness.service.states(PARENT)[0].retries).toEqual([retry])
    expect(harness.service.states(PARENT).find((s) => s.id === run.spec.childId)?.retries).toEqual([retry])

    run.emit({ type: 'retryChanged', state: { ...retry, revision: 2, status: 'recovered', retryDelayMs: undefined } })
    expect(harness.service.states(PARENT)[0].retries).toBeUndefined()
    run.emit({ type: 'settled', aborted: false })
    run.finish()
  })
})
