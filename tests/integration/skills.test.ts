/**
 * 技能座集成测试（阶段 4b-1，docs/模块/技能座.md）—— 断言对象 =
 * Host 侧接线：skills.save/list 协议方法（同名 project 胜 + 冲突诊断）、
 * skills 段注入系统提示（before_agent_start 活算）、read 工具渐进加载闭环、
 * **同会话**禁用下一轮请求清单消失（回合边界热刷新，sections diff 补丁）、
 * inherit 回落后 /skill: 活展开进用户消息。
 * 技能发现/校验本身是 pi loadSkillsFromDir 的（单测已钉 store 合并语义）。
 *
 * mock 单桩：LLM（OpenAI SSE，18960）。临时 COGENT_HOME 隔离，技能经协议
 * skills.save 写入（顺带覆盖协议路径本身）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import type { SkillListResult } from '../../src/protocol'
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

const home = makeTempDir('cogent-skills-home-')
const ws = makeTempDir('cogent-skills-ws-')

// ———— mock LLM：动作队列（请求序 = 动作序，串行驱动确定） ————

type Action =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; callId: string; tool: string; args: Record<string, unknown> }
const text = (t: string): Action => ({ type: 'text', text: t })
const ACTIONS: Action[] = [
  // S2 一轮：专用 skill 工具按名渐进加载（触发通用变量替换与 <skill_content> 外壳）
  { type: 'toolCall', callId: 'r1', tool: 'skill', args: { name: 'commit-check', args: 'src/host' } },
  text('S2 done'), // S2 二轮
  text('S3 done'), // S3（同会话热禁用后）
  // S4：/skill:commit-check 列出步骤 → 引导模型调用 skill 工具（与手动选 chip 同链）
  { type: 'toolCall', callId: 'r2', tool: 'skill', args: { name: 'commit-check', args: '列出步骤' } },
  text('S4 done'),
  // S5：结构化 skills=['manual-skill'] + 文字 → 显式点名放行 manualOnly 技能走 skill 工具
  { type: 'toolCall', callId: 'r3', tool: 'skill', args: { name: 'manual-skill' } },
  text('S5 done')
]
let actionIndex = 0
/** LLM 请求体留存（断言系统提示段/工具结果回灌/用户消息展开） */
const requestBodies: Array<Record<string, unknown>> = []

const server: Server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    requestBodies.push(JSON.parse(body) as Record<string, unknown>)
    const action = ACTIONS[actionIndex++] ?? text('fallback')
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    if (action.type === 'toolCall') {
      res.write(
        sse(
          chunk({
            tool_calls: [
              { index: 0, id: action.callId, type: 'function', function: { name: action.tool, arguments: JSON.stringify(action.args) } }
            ]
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

const submitAndDone = async (sessionId: string, text: string, skills?: string[]): Promise<void> => {
  await engine.send('agent.submit', { sessionId, text, model: 'mock', ...(skills !== undefined && { skills }) })
  await engine.waitEvent('run.completed', (p) => p.sessionId === sessionId, 30_000)
}

describe('技能座集成（协议方法 + 段注入 + read 闭环 + 回合热刷新 + 活展开）', () => {
  beforeAll(async () => {
    const port = await listenLoopback(server)
    await initEngine(engine, {
      client: 'skills-smoke',
      providers: [{ id: 'custom/mock', name: 'Mock', baseUrl: `http://127.0.0.1:${port}/v1`, models: ['mock'] }]
    })
  }, 60_000)

  afterAll(async () => {
    await engine.stop()
    await closeLoopback(server)
    for (const dir of [home, ws]) removeDir(dir)
  })

  it('场景流一条到底', async () => {
    // ———— S1 协议方法往返：同名两级 + 冲突诊断 ————
    const saveUser = await engine.send('skills.save', {
      scope: 'user',
      name: 'commit-check',
      description: '用户版描述',
      body: '用户版正文'
    })
    check('1. skills.save user 级写入', saveUser.result?.ok === true, JSON.stringify(saveUser.error ?? saveUser.result))
    const saveProject = await engine.send('skills.save', {
      scope: 'project',
      cwd: ws,
      name: 'commit-check',
      description: '项目版描述',
      body: '提交前三步：lint、typecheck、test；目录=${CLAUDE_SKILL_DIR}；参数=$ARGUMENTS'
    })
    check('2. skills.save project 级写入', saveProject.result?.ok === true, JSON.stringify(saveProject.error ?? saveProject.result))
    const list = await engine.send<SkillListResult>('skills.list', { cwd: ws })
    const winner = list.result?.skills[0]
    check(
      '3. 合并视图：同名 project 胜 + 冲突诊断',
      list.result?.skills.length === 1 &&
        winner?.scope === 'project' &&
        winner.description === '项目版描述' &&
        winner.enabled === true &&
        list.result.errors.some((e) => e.includes('commit-check')),
      JSON.stringify(list.result)
    )
    const userList = await engine.send<SkillListResult>('skills.list', {})
    check(
      '4. 缺省视图：仅 user 目录（用户版）',
      userList.result?.skills.length === 1 && userList.result.skills[0].description === '用户版描述',
      JSON.stringify(userList.result)
    )
    // 非法载荷 → InvalidParams 错误帧（名字规则在 store 的 pi 同款校验）
    const bad = await engine.send('skills.save', { scope: 'user', name: 'BAD NAME', description: 'd', body: 'b' })
    check('5. 非法名字显式拒绝（-32602）', bad.error?.code === -32602, JSON.stringify(bad.error))

    // 生态兼容目录（.agents/skills，zcode 等工具装的）：手放后只读发现 + eco 标记
    // （引擎 eco 根 = homedir()/.agents，harness 已把 HOME 指进临时 home → 天然隔离）
    mkdirSync(join(home, '.agents', 'skills', 'eco-tool'), { recursive: true })
    writeFileSync(
      join(home, '.agents', 'skills', 'eco-tool', 'SKILL.md'),
      '---\nname: eco-tool\ndescription: 生态工具\n---\n\n生态正文\n'
    )
    const ecoList = await engine.send<SkillListResult>('skills.list', {})
    const ecoEntry = ecoList.result?.skills.find((s) => s.name === 'eco-tool')
    check(
      '5b. 生态目录发现：.agents/skills 技能进列表（eco 标记 + user 作用域 + 启用）',
      ecoEntry?.eco === true && ecoEntry.scope === 'user' && ecoEntry.enabled === true,
      JSON.stringify(ecoList.result)
    )

    // ———— S2 段注入 + read 渐进加载闭环 ————
    const s2 = (await engine.send('session.create', { cwd: ws })).result?.id
    if (s2 === undefined) throw new Error('session.create 失败')
    await submitAndDone(s2, 'S2 用技能干活')
    const r0 = JSON.stringify(requestBodies[0] ?? {})
    check(
      '6. 首轮系统提示含 <available_skills>：project 胜者 + 生态技能均入选',
      r0.includes('<available_skills>') && r0.includes('项目版描述') && r0.includes('commit-check') && r0.includes('eco-tool'),
      r0.slice(0, 200)
    )
    const toolEnd = await engine.waitEvent('tool.completed', (p) => p.sessionId === s2 && p.callId === 'r1', 30_000).catch(() => undefined)
    const projectSkillDir = join(ws, '.cogent', 'skills', 'commit-check')
    check(
      '7. 专用 skill 工具渐进加载（read 档免审批直执行，输出 <skill_content>）',
      toolEnd !== undefined &&
        toolEnd.params.isError === false &&
        (toolEnd.params.summary ?? '').includes('提交前三步') &&
        (toolEnd.params.summary ?? '').includes('skill_content'),
      toolEnd === undefined ? 'tool.completed 未到' : JSON.stringify(toolEnd.params.summary)
    )
    const r1 = JSON.stringify(requestBodies[1] ?? {})
    const escapedDir = JSON.stringify(projectSkillDir).slice(1, -1)
    check(
      '8. 工具结果回灌二轮（含 <skill_content>、${CLAUDE_SKILL_DIR} 与 $ARGUMENTS 替换结果）',
      r1.includes('提交前三步') && r1.includes('skill_content') && r1.includes(escapedDir) && r1.includes('参数=src/host'),
      r1.slice(0, 400)
    )

    // ———— S3 同会话热禁用：下一轮请求该技能从清单消失（sections diff 补丁） ————
    await engine.send('skills.setEnabled', { scope: 'project', cwd: ws, name: 'commit-check', value: 'disabled' })
    await submitAndDone(s2, 'S3 再看清单')
    // 只看 system 角色消息：历史里的 read 工具结果天然含技能 frontmatter，
    // 技能名出现在工具历史不算刷新失败。生态技能 eco-tool 仍启用 —— 段还在
    // 且含它，恰好证明「消失的是被禁者」而非整段被掀（整段清除的空墓碑
    // 语义由 skill-prompt.test.ts 的空集返回 null 钉）
    const r2 = requestBodies[2] as { messages?: Array<{ role: string }> } | undefined
    const systemText = JSON.stringify((r2?.messages ?? []).filter((m) => m.role === 'system'))
    check(
      '9. 热刷新：同会话下一轮系统提示无 commit-check（生态技能仍在，段未被整掀）',
      !systemText.includes('commit-check') && systemText.includes('eco-tool') && systemText.includes('你是 Cogent'),
      systemText.slice(0, 200)
    )

    // ———— S4 inherit 回落 + /skill: 走专用 skill 工具闭环 ————
    await engine.send('skills.setEnabled', { scope: 'project', cwd: ws, name: 'commit-check', value: 'inherit' })
    const relist = await engine.send<SkillListResult>('skills.list', { cwd: ws })
    check(
      '10. inherit 清覆盖：回落 user 名单（启用）',
      relist.result?.skills.find((s) => s.name === 'commit-check')?.enabled === true,
      JSON.stringify(relist.result?.skills)
    )
    await submitAndDone(s2, '/skill:commit-check 列出步骤')
    const r3 = requestBodies[3] as { messages?: Array<{ role: string }> } | undefined
    const s4UserText = JSON.stringify((r3?.messages ?? []).filter((m) => m.role === 'user'))
    check(
      '11. /skill: 改写为显式调用 skill 工具指令并携带用户任务',
      s4UserText.includes('First call the `skill` tool with name `commit-check`') && s4UserText.includes('列出步骤'),
      s4UserText.slice(-300)
    )
    const toolEnd2 = await engine.waitEvent('tool.completed', (p) => p.sessionId === s2 && p.callId === 'r2', 30_000).catch(() => undefined)
    check(
      '11b. /skill: 经 skill 工具返回保留换行的 <skill_content> 供 UI 技能卡展示',
      toolEnd2 !== undefined &&
        toolEnd2.params.isError === false &&
        (toolEnd2.params.summary ?? '').includes('\n') &&
        (toolEnd2.params.summary ?? '').includes('参数=列出步骤'),
      toolEnd2 === undefined ? 'tool.completed 未到' : JSON.stringify(toolEnd2.params.summary)
    )

    // ———— S5 结构化 skills chip + 文字：放行 manualOnly 技能走 skill 工具 ————
    await engine.send('skills.save', {
      scope: 'user',
      name: 'manual-skill',
      description: '仅手动触发的技能',
      body: '手动技能正文内容',
      manualOnly: true
    })
    await submitAndDone(s2, '你能做什么？', ['manual-skill'])
    const r5 = requestBodies[5] as { messages?: Array<{ role: string }> } | undefined
    const s5UserText = JSON.stringify((r5?.messages ?? []).filter((m) => m.role === 'user'))
    check(
      '11c. 结构化 skills + 文字：生成显式 skill 工具指令并附带用户问题',
      s5UserText.includes('First call the `skill` tool with name `manual-skill`') && s5UserText.includes('你能做什么？'),
      s5UserText.slice(-300)
    )
    const toolEnd3 = await engine.waitEvent('tool.completed', (p) => p.sessionId === s2 && p.callId === 'r3', 30_000).catch(() => undefined)
    check(
      '11d. 用户显式点名放行 manualOnly 技能经 skill 工具加载成功',
      toolEnd3 !== undefined &&
        toolEnd3.params.isError === false &&
        (toolEnd3.params.summary ?? '').includes('手动技能正文内容'),
      toolEnd3 === undefined ? 'tool.completed 未到' : JSON.stringify(toolEnd3.params.summary)
    )

    const inspect = await engine.send<{ entries: Array<{ kind: string; title: string }> }>('inspect.entries', { sessionId: s2 })
    const loadedEntries = (inspect.result?.entries ?? []).filter((e) => e.kind === 'skill.loaded')
    check(
      '12. inspect 审计记录 skill.loaded（模型调用 + /skill: + 结构化 chip 共 3 条）',
      loadedEntries.length >= 3 &&
        loadedEntries.some((e) => e.title.includes('commit-check')) &&
        loadedEntries.some((e) => e.title.includes('manual-skill')),
      JSON.stringify(loadedEntries)
    )
  }, 180_000)
})
