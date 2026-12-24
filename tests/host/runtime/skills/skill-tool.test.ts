/**
 * skill-tool.ts 与 SkillStore.loadForExecution 单元测试：
 * 专用 skill 工具执行、disable-model-invocation 拦截、100KB 字节截断、
 * 附属资源列举与通用变量替换；`context: fork` 经注入的执行入口转给子会话座。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_SKILL_BYTES, SkillStore } from '../../../../src/host/runtime/skills/store'
import { createSkillTool, skillToolDeclaration, summarizeSkillArgs, type SkillForkResult, type SkillToolBridge } from '../../../../src/host/runtime/skills/tool'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const newDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-skill-tool-'))
  dirs.push(dir)
  return dir
}

describe('skill-tool & loadForExecution', () => {
  it('工具声明与参数摘要符合预期', () => {
    const decl = skillToolDeclaration()
    expect(decl.name).toBe('skill')
    expect(decl.description).toContain('<available_skills>')
    expect(decl.description).toContain('context: fork')
    expect(summarizeSkillArgs({ name: 'commit-check' })).toBe('skill(commit-check)')
    expect(summarizeSkillArgs({})).toBe('skill()')
  })

  it('通过 skill 工具加载正文、替换路径变量、附带资源清单并拦截 manualOnly', async () => {
    const root = newDir()
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const store = new SkillStore(root, join(root, 'agents'))

    store.save(
      'user',
      undefined,
      'deploy-check',
      '部署检查',
      '运行脚本：python ${CLAUDE_SKILL_DIR}/scripts/run.py --target $1 --proj ${COGENT_PROJECT_DIR}'
    )
    mkdirSync(join(root, 'skills', 'deploy-check', 'scripts'), { recursive: true })
    writeFileSync(join(root, 'skills', 'deploy-check', 'scripts', 'run.py'), 'print("ok")\n')

    store.save('user', undefined, 'manual-only', '仅手动技能', '手动正文', { manualOnly: true })

    const tool = createSkillTool({
      load: (name, args) =>
        store.loadForExecution(name, {
          cwdOrRoots: [ws],
          projectDir: ws,
          sessionId: 'sess-1',
          args,
          requireModelInvocable: true
        })
    })

    const res = await tool.execute('call-1', { name: 'deploy-check', args: 'staging' }, undefined, undefined, {} as never)
    const text = res.content[0].type === 'text' ? res.content[0].text : ''
    expect(text).toContain('<skill_content name="deploy-check">')
    expect(text).toContain(`python ${join(root, 'skills', 'deploy-check')}/scripts/run.py --target staging --proj ${ws}`)
    expect(text).toContain('Bundled files:')
    expect(text).toContain('- scripts/run.py')
    expect(text).toContain('</skill_content>')

    // 模型调用路径严禁加载 disable-model-invocation 技能
    await expect(
      tool.execute('call-2', { name: 'manual-only' }, undefined, undefined, {} as never)
    ).rejects.toThrow(/仅手动调用/)
  })

  it('超 100KB 正文按 UTF-8 字节边界安全截断并附截断提示', () => {
    const root = newDir()
    const store = new SkillStore(root, join(root, 'agents'))
    // 多字节中文重复超出 100KB
    const huge = '中'.repeat(Math.ceil(MAX_SKILL_BYTES / 2))
    store.save('user', undefined, 'huge-skill', '大技能', huge)

    const loaded = store.loadForExecution('huge-skill', { requireModelInvocable: true })
    expect(loaded.truncated).toBe(true)
    expect(loaded.content).toContain('[Skill content truncated]')
    expect(loaded.content).not.toContain('\uFFFD')
  })

  describe('context: fork', () => {
    /** 手放一枚用户级技能：声明 fork 并沿用 explore 的工具面 */
    const placeForkSkill = (root: string): SkillStore => {
      const dir = join(root, 'skills', 'review-fork')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), [
        '---',
        'name: review-fork',
        'description: 分叉审查',
        'context: fork',
        'agent: explore',
        '---',
        '',
        '审查 $ARGUMENTS，只读不改。',
        ''
      ].join('\n'))
      return new SkillStore(root, join(root, 'agents'))
    }
    const loadOf = (store: SkillStore) => (name: string, args: string | undefined) =>
      store.loadForExecution(name, { sessionId: 'sess-1', args, requireModelInvocable: true })
    type ToolResult = Awaited<ReturnType<ReturnType<typeof createSkillTool>['execute']>>
    /** 工具结果唯一的文本块（先确认只有一块且是文本） */
    const textOf = (res: ToolResult): string => {
      expect(res.content).toHaveLength(1)
      expect(res.content[0]).toMatchObject({ type: 'text' })
      return res.content[0].type === 'text' ? res.content[0].text : ''
    }
    type ForkFn = NonNullable<SkillToolBridge['fork']>
    const REPORT: SkillForkResult = {
      kind: 'report',
      text: '[子会话回传] 审查完毕',
      subagent: {
        childSessionId: 'child-1', name: 'skill-1', type: 'skill:review-fork', status: 'completed', turns: 2, durationMs: 1200,
        usage: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10 }, truncated: false
      }
    }

    it('frontmatter 的 context 与 agent 进加载结果：正文里的 $ARGUMENTS 已替换，描述随行', () => {
      const store = placeForkSkill(newDir())
      expect(store.list().skills.find((skill) => skill.name === 'review-fork')).toMatchObject({ fork: true, description: '分叉审查' })
      const loaded = loadOf(store)('review-fork', 'src/auth')
      expect(loaded).toMatchObject({ fork: true, forkAgent: 'explore', description: '分叉审查' })
      expect(loaded.content).toContain('审查 src/auth，只读不改。')
    })

    it('没有执行入口（未装配子会话座）时照常在当前会话加载', async () => {
      const tool = createSkillTool({ load: loadOf(placeForkSkill(newDir())) })
      const text = textOf(await tool.execute('call-1', { name: 'review-fork', args: 'src/auth' }, undefined, undefined, {} as never))
      expect(text).toContain('<skill_content name="review-fork">')
      expect(text).not.toContain('context: fork')
    })

    it('有执行入口：正文与参数交出去，子会话的报告即工具结果，details.subagent 绑定子会话', async () => {
      const fork = vi.fn<ForkFn>(() => Promise.resolve(REPORT))
      const res = await createSkillTool({ load: loadOf(placeForkSkill(newDir())), fork }).execute('call-7', { name: 'review-fork', args: 'src/auth' }, undefined, undefined, {} as never)
      expect(fork).toHaveBeenCalledTimes(1)
      const [request, signal, callId] = fork.mock.calls[0]
      expect(request).toMatchObject({ skill: 'review-fork', description: '分叉审查', task: 'src/auth', agent: 'explore' })
      expect(request.instructions).toContain('审查 src/auth，只读不改。')
      expect(signal).toBeUndefined()
      expect(callId).toBe('call-7')
      expect(textOf(res)).toBe('[子会话回传] 审查完毕')
      expect(res.isError).toBeUndefined()
      expect(res.details).toMatchObject({ name: 'review-fork', resourceCount: 0, subagent: { childSessionId: 'child-1', name: 'skill-1', type: 'skill:review-fork', status: 'completed' } })
    })

    it('没做完的报告带 isError；没给任务时 task 是空串、agent 缺省时不带', async () => {
      const root = newDir()
      const dir = join(root, 'skills', 'lint-fork')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), ['---', 'name: lint-fork', 'description: 分叉检查', 'context: fork', '---', '', '检查。', ''].join('\n'))
      const fork = vi.fn<ForkFn>(() => Promise.resolve({
        kind: 'report', text: '以下是被停下之前取回的部分输出。', isError: true,
        subagent: { childSessionId: 'child-2', name: 'skill-1', type: 'skill:lint-fork', status: 'interrupted', turns: 1, durationMs: 50, truncated: false }
      }))
      const res = await createSkillTool({ load: loadOf(new SkillStore(root, join(root, 'agents'))), fork }).execute('call-8', { name: 'lint-fork' }, undefined, undefined, {} as never)
      const [request] = fork.mock.calls[0]
      expect(request).toMatchObject({ skill: 'lint-fork', description: '分叉检查', task: '' })
      expect(request).not.toHaveProperty('agent')
      expect(res.isError).toBe(true)
      expect(textOf(res)).toContain('部分输出')
    })

    it('委派不可用：技能改在当前会话加载，正文后附说明；没跑起来：原因作错误结果', async () => {
      const unavailable = await createSkillTool({
        load: loadOf(placeForkSkill(newDir())),
        fork: () => Promise.resolve({ kind: 'unavailable', reason: '委派已关闭' })
      }).execute('call-1', { name: 'review-fork', args: 'src' }, undefined, undefined, {} as never)
      expect(unavailable.isError).toBeUndefined()
      const inSession = textOf(unavailable)
      expect(inSession).toContain('</skill_content>')
      expect(inSession).toContain('[注：技能「review-fork」声明 context: fork（应在独立子会话里执行），但当前子智能体委派不可用（委派已关闭），已改为在当前会话加载。按技能说明继续执行。]')

      const rejected = await createSkillTool({
        load: loadOf(placeForkSkill(newDir())),
        fork: () => Promise.resolve({ kind: 'rejected', reason: '子会话数量已达上限 1' })
      }).execute('call-2', { name: 'review-fork' }, undefined, undefined, {} as never)
      expect(rejected.isError).toBe(true)
      expect(textOf(rejected)).toBe('技能「review-fork」没能在子会话里执行：子会话数量已达上限 1')
    })
  })
})
