/**
 * 交互座集成测试（阶段 4c-1/4c-2，docs/模块/交互座.md）—— 断言对象 =
 * customTools 注入链 + todo_write 全链（todos.updated 事件 / 结果回灌 / 新 run
 * 段注入 / session.messages 种子）+ ask_user 全链（question.asked 挂起 /
 * question.respond 作答回灌 / abort 取消收口不永悬 / 重复回答 InvalidParams）。
 * mock 单桩：LLM（OpenAI SSE，18970）。临时 COGENT_HOME 隔离。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import type { AskQuestionParam, SessionMessagesResult, TodoItem } from '../../src/protocol'
import {
  closeLoopback,
  listenLoopback,
  check,
  chunk,
  type EngineHandle,
  initEngine,
  makeTempDir,
  removeDir,
  sse,
  startEngine
} from './_support/harness'

const home = makeTempDir('cogent-interact-home-')
const ws = makeTempDir('cogent-interact-ws-')

// ———— mock LLM：动作队列（请求序 = 动作序，串行驱动确定） ————

type ToolCall = { callId: string; tool: string; args: Record<string, unknown> }
type Action =
  | { type: 'text'; text: string }
  | ({ type: 'toolCall' } & ToolCall)
  | { type: 'batch'; calls: ToolCall[] }
const text = (t: string): Action => ({ type: 'text', text: t })
const ACTIONS: Action[] = [
  // 一轮：todo_write 全量落两件（含 in_progress/pending 两态）
  {
    type: 'toolCall',
    callId: 't1',
    tool: 'todo_write',
    args: {
      todos: [
        { content: '实现存储层', status: 'in_progress' },
        { content: '写测试', status: 'pending' }
      ]
    }
  },
  text('清单已记'), // 二轮（同一 run 内）
  text('继续'), // 三轮（新 run —— before_agent_start 段活算在此轮请求前）
  // S2 一轮：ask_user 挂起（宿主作答后回灌）；二轮收尾
  {
    type: 'toolCall',
    callId: 'a1',
    tool: 'ask_user',
    args: {
      questions: [
        {
          question: '用哪个数据库？',
          header: '存储',
          options: [
            { label: 'SQLite', description: '单文件零运维' },
            { label: 'PostgreSQL', description: '生产级' }
          ]
        }
      ]
    }
  },
  text('收到答案'), // S2 二轮
  // S3 一轮：ask_user 再挂起（测 abort 收口）；此后无动作（run 被 abort）
  {
    type: 'toolCall',
    callId: 'a2',
    tool: 'ask_user',
    args: {
      questions: [
        {
          question: '再问一个？',
          options: [
            { label: '好', description: '' },
            { label: '不', description: '' }
          ]
        }
      ]
    }
  },
  // S4：enter_plan 切档 → 同 run submit_plan 挂起 → 批准后收尾
  {
    type: 'toolCall',
    callId: 'p1',
    tool: 'enter_plan',
    args: {}
  },
  {
    type: 'toolCall',
    callId: 'p2',
    tool: 'submit_plan',
    args: { plan: '## 目标\n实现存储层。\n\n## 步骤\n1. 建 schema\n2. 写迁移' }
  },
  text('S4 收尾'), // S4 批准后的收尾轮（工具结果已含批准文案）
  text('按计划开工'), // S4 的新 run，不能提前消费 S5 的 submit_plan
  // S5：ask 档直接调 submit_plan（非 plan 档拒绝路径）
  {
    type: 'toolCall',
    callId: 'p3',
    tool: 'submit_plan',
    args: { plan: '不该出现的方案' }
  },
  text('S5 收尾'),
  {
    type: 'batch',
    calls: [
      { callId: 'plan-on', tool: 'enter_plan', args: {} },
      { callId: 'plan-write', tool: 'write', args: { path: 'blocked.txt', content: 'unexpected' } },
      { callId: 'plan-exec', tool: 'bash', args: { command: 'echo unexpected' } },
      { callId: 'plan-read', tool: 'read', args: { path: 'input.txt' } }
    ]
  },
  text('S6 收尾')
]
let actionIndex = 0
/** LLM 请求体留存（断言段注入与工具结果回灌） */
const requestBodies: Array<Record<string, unknown>> = []

/** 每次请求分到的动作类型（调试错位用） */
const actionLog: string[] = []
const server: Server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    requestBodies.push(JSON.parse(body) as Record<string, unknown>)
    const action = ACTIONS[actionIndex++] ?? text('fallback')
    actionLog.push(action.type === 'toolCall' ? `${action.type}:${action.tool}` : action.type)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    if (action.type !== 'text') {
      const calls = action.type === 'batch' ? action.calls : [action]
      res.write(
        sse(
          chunk({
            tool_calls: calls.map(({ callId, tool, args }, index) => ({
              index, id: callId, type: 'function', function: { name: tool, arguments: JSON.stringify(args) }
            }))
          })
        )
      )
      res.write(sse(chunk({}, 'tool_calls')))
    } else {
      res.write(sse(chunk({ content: action.text })))
      res.write(sse(chunk({}, 'stop', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })))
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

// ———— 引擎驱动 ————

const engine: EngineHandle = startEngine(home)

describe('交互座集成（customTools 注入 + todo_write 全链）', () => {
  beforeAll(async () => {
    const port = await listenLoopback(server)
    await initEngine(engine, {
      client: 'interact-smoke',
      providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }]
    })
  }, 60_000)

  afterAll(async () => {
    await engine.stop()
    await closeLoopback(server)
    for (const dir of [home, ws]) removeDir(dir)
  })

  it('场景流一条到底', async () => {
    const sessionId = (await engine.send('session.create', { cwd: ws })).result?.id
    if (sessionId === undefined) throw new Error('session.create 失败')
    await engine.send('agent.submit', { sessionId, text: '开始干活', model: 'mock' })

    // 1. 工具执行成功（customTools 白名单放行 + read 档免审批直执行）
    const toolEnd = await engine.waitEvent('tool.completed', (p) => p.sessionId === sessionId && p.callId === 't1', 30_000)
    check(
      '1. todo_write 执行成功',
      toolEnd.params.isError === false && (toolEnd.params.summary ?? '').includes('任务清单已更新'),
      JSON.stringify(toolEnd.params)
    )

    // 2. 北向事件：全量清单快照（会话状态浮窗的数据源）
    const todosEvent = await engine.waitEvent('todos.updated', (p) => p.sessionId === sessionId, 30_000)
    const updated = todosEvent.params.todos as TodoItem[]
    check(
      '2. todos.updated 携带全量清单',
      updated.length === 2 && updated[0]?.content === '实现存储层' && updated[0]?.status === 'in_progress',
      JSON.stringify(todosEvent.params)
    )

    // 3. 同 run 二轮请求：工具结果回灌（段不在此轮 —— before_agent_start 是
    //    run 级钩子（_prepareRun），run 中途的 todo_write 要到下一个 run 才进段；
    //    本轮模型上下文里已有全量工具结果，不需要段）
    await engine.waitEvent('run.completed', (p) => p.sessionId === sessionId, 30_000)
    const r1 = requestBodies[1] as { messages?: Array<{ role: string }> } | undefined
    check('3. 工具结果回灌二轮（循环闭合）', JSON.stringify(r1?.messages ?? []).includes('任务清单已更新'))

    // 4. 新 run：cogent_todos 段进系统提示（before_agent_start 活算 + sections diff）
    await engine.send('agent.submit', { sessionId, text: '继续干活', model: 'mock' })
    await engine.waitEvent(
      'run.completed',
      (p) => p.sessionId === sessionId,
      30_000
    )
    const r2 = requestBodies[2] as { messages?: Array<{ role: string }> } | undefined
    const systemText = JSON.stringify((r2?.messages ?? []).filter((m) => m.role === 'system'))
    check(
      '4. 新 run 系统提示含 cogent_todos 段（权威状态跨 run 持久）',
      systemText.includes('任务清单（当前权威状态）') && systemText.includes('实现存储层'),
      systemText.slice(0, 300)
    )

    // 5. session.messages 带 todos 种子（StoredSession 持久化 → 会话状态浮窗打开会话）
    const messages = await engine.send<SessionMessagesResult>('session.messages', { sessionId })
    check(
      '5. session.messages 带 todos 种子',
      messages.result?.todos?.length === 2 && messages.result.todos[0]?.content === '实现存储层',
      JSON.stringify(messages.result?.todos)
    )

    // ———— S2 ask_user：挂起 → question.asked → 宿主作答 → 答案回灌 ————
    await engine.send('agent.submit', { sessionId, text: '动手前先问我', model: 'mock' })
    const asked = await engine.waitEvent('question.asked', (p) => p.sessionId === sessionId, 30_000)
    const askedQuestions = asked.params.questions as AskQuestionParam[]
    check(
      '6. question.asked 携带问题全文（选项/描述）',
      askedQuestions[0]?.question === '用哪个数据库？' && askedQuestions[0]?.options[0]?.label === 'SQLite',
      JSON.stringify(asked.params)
    )
    const respond = await engine.send('question.respond', {
      requestId: asked.params.requestId,
      answers: ['PostgreSQL']
    })
    check('7. question.respond 配对成功', respond.result?.ok === true, JSON.stringify(respond.error ?? respond.result))
    await engine.waitEvent('run.completed', (p) => p.sessionId === sessionId, 30_000)
    // S2 二轮请求（第 5 个请求体：S1 两轮 + run2 一轮 + S2 首轮之后）携带答案
    // 文本（工具结果回灌闭环）。JSON 串里的引号是 \"，断言片段先按同规则转义
    //（skills 测试同款手法）
    const r3 = requestBodies[4] as { messages?: Array<{ role: string }> } | undefined
    const answerFragment = JSON.stringify('"用哪个数据库？"="PostgreSQL"').slice(1, -1)
    check(
      '8. 答案回灌下一轮（"用哪个数据库？"="PostgreSQL"）',
      JSON.stringify(r3?.messages ?? []).includes(answerFragment),
      JSON.stringify((r3?.messages ?? []).map((m) => ({ role: m.role, head: JSON.stringify(m).slice(0, 260) })))
    )

    // ———— S3 abort 收口：挂起中点停止 → cancelled 结果 → run.failed（不永悬）————
    await engine.send('agent.submit', { sessionId, text: '再问一次', model: 'mock' })
    // 超时诊断附动作序列（mock 分发错位时一眼可辨）
    await engine.waitEvent('question.asked', (p) => p.sessionId === sessionId, 30_000).catch((e: Error) => {
      throw new Error(`${e.message}；动作序列=${actionLog.join(',')}`)
    })
    await engine.send('agent.abort', { sessionId })
    const failed = await engine.waitEvent('run.failed', (p) => p.sessionId === sessionId, 30_000).catch(() => undefined)
    check('9. abort 后 run 明确中止且带完整分段快照（挂起提问已取消，不永悬）',
      failed !== undefined && failed.params.reason === 'aborted' && Array.isArray(failed.params.messages),
      JSON.stringify(failed?.params ?? 'run.failed 未到'))

    // 重复回答已收口的请求 → InvalidParams（防静默成功）
    const stale = await engine.send('question.respond', { requestId: asked.params.requestId, answers: ['SQLite'] })
    check('10. 已收口的提问再答 → InvalidParams', stale.error?.code === -32602, JSON.stringify(stale.error))

    // ———— S4 plan 闭环（正交开关）：enter_plan 开开关 → submit_plan 挂起 → 批准关开关 + 段注入 ————
    await engine.send('agent.submit', { sessionId, text: '先规划再干', model: 'mock' })
    const planRequested = await engine.waitEvent('plan.requested', (p) => p.sessionId === sessionId, 30_000)
    check(
      '11. enter_plan 幂等开开关 + plan.requested 携带方案全文',
      (planRequested.params.plan as string).includes('实现存储层'),
      JSON.stringify(planRequested.params.plan).slice(0, 200)
    )
    const planVerdict = await engine.send('plan.respond', {
      requestId: planRequested.params.requestId,
      approved: true
    })
    check('12. 批准（关开关）成功', planVerdict.result?.ok === true, JSON.stringify(planVerdict.error ?? planVerdict.result))
    await engine.waitEvent('run.completed', (p) => p.sessionId === sessionId, 30_000)
    // 批准断言：工具结果含批准文案；批准后新 run 的系统提示含 cogent_plan 段
    //（权限档全程未动 —— 正交开关不碰 permissionMode，缺省 ask 通告保持）
    const s4Bodies = requestBodies.slice(6, 9)
    const s4All = JSON.stringify(s4Bodies)
    const approvedFragment = JSON.stringify('用户已批准你的计划').slice(1, -1)
    check(
      '13. 批准结果回灌（含已批准文案）',
      s4All.includes(approvedFragment),
      s4All.slice(0, 200)
    )
    const afterEnterBody = JSON.stringify(requestBodies[7] ?? {})
    const afterApproveBody = JSON.stringify(requestBodies[8] ?? {})
    check(
      '13b. 回合内 enter_plan / submit_plan 切换经 append-only <system-reminder> 同步覆盖旧段',
      afterEnterBody.includes('宿主状态更新（非用户发言）') &&
        afterEnterBody.includes('只读限制') &&
        afterApproveBody.includes('计划模式已关闭') &&
        afterApproveBody.includes('实现存储层'),
      afterApproveBody.slice(0, 260)
    )
    await engine.send('agent.submit', { sessionId, text: '按计划开工', model: 'mock' })
    await engine.waitEvent('run.completed', (p) => p.sessionId === sessionId, 30_000)
    const afterPlan = requestBodies.at(-1) as { messages?: Array<{ role: string }> } | undefined
    const afterSystem = JSON.stringify((afterPlan?.messages ?? []).filter((m) => m.role === 'system'))
    check(
      '14. 批准后新 run：cogent_plan 段 + ask 档通告（档位未动）',
      afterSystem.includes('已批准的计划') && afterSystem.includes('变更前确认'),
      afterSystem.slice(0, 300)
    )
    // 会话摘要：档位保持缺省 ask、计划开关已关（plan.respond 返回值也带，验事件侧一致性）
    const listed = await engine.send('session.list', {})
    const summary = (listed.result as Array<{ id: string; permissionMode?: string; planEnabled?: boolean }> | undefined)?.find(
      (s) => s.id === sessionId
    )
    check(
      '15. 会话摘要：档位保持 ask + 开关已关',
      (summary?.permissionMode ?? 'ask') === 'ask' && summary?.planEnabled !== true,
      JSON.stringify(summary)
    )

    // ———— S5 开关未开拒绝：ask 档直接调 submit_plan → isError 指引 ————
    //（S4 批准已关开关，档位从未动过）
    await engine.send('agent.submit', { sessionId, text: '直接提方案', model: 'mock' })
    const rejected = await engine.waitEvent(
      'tool.completed',
      (p) => p.sessionId === sessionId && p.callId === 'p3',
      30_000
    )
    check(
      '16. 未开计划调 submit_plan → isError 指引文案',
      rejected.params.isError === true && (rejected.params.summary ?? '').includes('未开启计划模式'),
      JSON.stringify(rejected.params)
    )
    await engine.waitEvent('run.completed', (p) => p.sessionId === sessionId, 30_000)

    // S6：同一条助手消息中，enter_plan 后的工具必须按已开启的只读状态裁决。
    writeFileSync(join(ws, 'input.txt'), 'PLAN_READ_OK')
    const autoId = (await engine.send('session.create', { cwd: ws, permissionMode: 'auto' })).result?.id
    if (autoId === undefined) throw new Error('创建 auto 会话失败')
    await engine.send('agent.submit', { sessionId: autoId, text: '进入计划模式，只读调研', model: 'mock' })
    await engine.waitEvent('run.completed', (p) => p.sessionId === autoId, 30_000)
    const events = engine.events.filter(e => e.params.sessionId === autoId)
    const completed = (id: string) => events.find(e => e.method === 'tool.completed' && e.params.callId === id)?.params
    check('17. 同批开启计划成功', completed('plan-on')?.isError === false)
    for (const id of ['plan-write', 'plan-exec']) {
      const result = completed(id)
      check(`18. 同批 ${id} 被计划模式拦截`, result?.isError === true && result.summary?.includes('计划模式'), JSON.stringify(result))
    }
    check('19. 不弹审批、不写文件', !events.some(e => e.method === 'approval.request') && !existsSync(join(ws, 'blocked.txt')))
    check('20. 同批读取仍成功', completed('plan-read')?.isError === false && JSON.stringify(requestBodies.at(-1)).includes('PLAN_READ_OK'))
  }, 180_000)
})
