/**
 * policy.ts 单元测试（docs/模块/子会话座.md）：工具面求交与恒定禁用集、档位求值的收紧即时与
 * 放宽不追溯、命名与类型解析、深度与状态映射。
 */
import { describe, expect, it } from 'vitest'
import type { SubagentStatus, SubagentStopReason } from '../../../../src/protocol'
import {
  activeLimitMessage,
  allocateAgentName,
  canDelegate,
  changeTurnId,
  childOfChangeTurn,
  FORCED_DISALLOWED_TOOLS,
  matchesToolPattern,
  resolveAgentType,
  type ChildPermissionInput,
  resolveChildPermission,
  resolveChildTools,
  resolveChildToolSurface,
  statusForStopReason,
  strictestMode
} from '../../../../src/host/runtime/subagents/policy'
import type { AgentDefinition } from '../../../../src/host/runtime/subagents/types'

const definition = (overrides: Partial<AgentDefinition>): AgentDefinition => ({
  name: 'x',
  description: 'd',
  source: 'user',
  origin: 'cogent',
  systemPrompt: '正文',
  planOnly: false,
  injectAgentsMd: true,
  unsupportedFields: [],
  diagnostics: [],
  readonly: false,
  ...overrides
})

/** 主会话的真实工具面：内置 7 件 + 宿主工具 + MCP + 页面工具 + 五个委派工具 */
const PARENT_TOOLS = [
  'read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'tool_search', 'skill',
  'report_outputs', 'read_attachment', 'todo_write', 'ask_user', 'enter_plan', 'submit_plan',
  'mcp__github__create_issue', 'app__canvas__render',
  'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent'
]

describe('resolveChildTools · 工具面', () => {
  it('matchesToolPattern：不分大小写，* 全匹配，尾随 * 是前缀选择器', () => {
    expect(matchesToolPattern('Read', 'read')).toBe(true)
    expect(matchesToolPattern('read', 'READ')).toBe(true)
    expect(matchesToolPattern('anything', '*')).toBe(true)
    expect(matchesToolPattern('mcp__github__create_issue', 'mcp__GitHub__*')).toBe(true)
    expect(matchesToolPattern('mcp__gitlab__create_issue', 'mcp__github__*')).toBe(false)
    expect(matchesToolPattern('mcp__github__create_issue', 'mcp__github')).toBe(false)
  })

  it('恒定禁用集在 tools: ["*"] 下也生效；ask_user 与收发消息的四个工具保留', () => {
    const { tools, unknownTools } = resolveChildTools({ parentTools: PARENT_TOOLS, definition: definition({ tools: ['*'] }), includeSubagent: true })
    expect(unknownTools).toEqual([])
    for (const tool of ['read', 'bash', 'write', 'skill', 'mcp__github__create_issue', 'ask_user', 'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent']) {
      expect(tools, tool).toContain(tool)
    }
    for (const tool of ['enter_plan', 'submit_plan', 'report_outputs', 'read_attachment', 'todo_write', 'app__canvas__render']) {
      expect(tools, tool).not.toContain(tool)
    }
    // 禁用集自身逐项有对应工具覆盖，防以后增删条目时断言失去意义
    expect(FORCED_DISALLOWED_TOOLS).toEqual(['enter_plan', 'submit_plan', 'report_outputs', 'read_attachment', 'todo_write', 'app__*'])
  })

  it('深度闸门只收走 subagent：到顶的子会话不能再委派，但仍能给父会话与同树成员发消息', () => {
    const { tools } = resolveChildTools({ parentTools: PARENT_TOOLS, definition: definition({}), includeSubagent: false })
    expect(tools).not.toContain('subagent')
    expect(tools).toEqual(expect.arrayContaining(['send_message', 'list_agents', 'wait_agent', 'interrupt_agent']))
  })

  it('白名单求交：不分大小写、支持前缀选择器；对不上的条目原样返回，交给调用方决定是否报错', () => {
    const { tools, unknownTools } = resolveChildTools({
      parentTools: PARENT_TOOLS,
      definition: definition({ tools: ['Read', 'MCP__github__*', 'nope', 'todo_write'] }),
      includeSubagent: true
    })
    expect(tools).toEqual(['read', 'mcp__github__create_issue'])
    expect(unknownTools).toEqual(['nope', 'todo_write'])
  })

  it('扣除项在继承与白名单两条路径上都生效', () => {
    const inherited = resolveChildTools({ parentTools: PARENT_TOOLS, definition: definition({ disallowedTools: ['Bash', 'mcp__*'] }), includeSubagent: true })
    expect(inherited.tools).not.toContain('bash')
    expect(inherited.tools).not.toContain('mcp__github__create_issue')
    expect(inherited.tools).toContain('write')
    const selected = resolveChildTools({ parentTools: PARENT_TOOLS, definition: definition({ tools: ['read', 'write'], disallowedTools: ['write'] }), includeSubagent: true })
    expect(selected.tools).toEqual(['read'])
    expect(selected.unknownTools).toEqual([])
  })

  it('显式空数组 = 不给工具（纯推理型）；缺省 = 继承', () => {
    expect(resolveChildTools({ parentTools: PARENT_TOOLS, definition: definition({ tools: [] }), includeSubagent: true })).toEqual({ tools: [], unknownTools: [] })
    expect(resolveChildTools({ parentTools: PARENT_TOOLS, definition: definition({}), includeSubagent: true }).tools).toContain('bash')
  })
})

describe('resolveChildToolSurface · MCP 收窄', () => {
  /** 父会话连了两家 MCP 服务，其中一家带资源 */
  const WITH_MCP = [...PARENT_TOOLS, 'mcp__gitlab__list_issues', 'mcp__gitlab__create_issue', 'list_mcp_resources', 'read_mcp_resource']
  const SERVERS = ['github', 'gitlab']
  const surface = (overrides: Partial<Parameters<typeof resolveChildToolSurface>[0]>) =>
    resolveChildToolSurface({ parentTools: WITH_MCP, mcpServers: SERVERS, definition: definition({}), includeSubagent: true, ...overrides })

  it('继承父工具面且父有 MCP：MCP 按精确名进白名单，tool_search 保留，不额外剔除', () => {
    const result = surface({})
    for (const tool of ['mcp__github__create_issue', 'mcp__gitlab__list_issues', 'tool_search', 'read_mcp_resource']) expect(result.tools, tool).toContain(tool)
    expect(result.excludeTools).toEqual(['app__*'])
    expect(result.unknown).toEqual([])
    expect(result.mcpNarrowed).toBe(false)
  })

  it('白名单没点到任何 MCP 工具：整体剔除 mcp__*，并撤下 tool_search（否则延迟工具经它可达）', () => {
    const result = surface({ definition: definition({ tools: ['read', 'grep', 'find', 'ls', 'tool_search'] }) })
    expect(result.tools).toEqual(['read', 'grep', 'find', 'ls'])
    expect(result.excludeTools).toEqual(['app__*', 'mcp__*'])
    expect(result.mcpNarrowed).toBe(true)
    // 白名单点名了 MCP 时 tool_search 留下：它只会搜到白名单内的工具
    const named = surface({ definition: definition({ tools: ['read', 'tool_search', 'mcp__github__*'] }) })
    expect(named.tools).toEqual(['read', 'tool_search', 'mcp__github__create_issue'])
    expect(named.excludeTools).toEqual(['app__*'])
  })

  it('mcpServers 只能收窄：没列到的服务逐个剔除，能触达任意服务的资源三件一并撤下', () => {
    const result = surface({ definition: definition({ mcpServers: ['github'] }) })
    expect(result.tools).toContain('mcp__github__create_issue')
    for (const tool of ['mcp__gitlab__list_issues', 'mcp__gitlab__create_issue', 'list_mcp_resources', 'read_mcp_resource']) {
      expect(result.tools, tool).not.toContain(tool)
    }
    expect(result.tools).toContain('tool_search')
    expect(result.excludeTools).toEqual(['app__*', 'mcp__gitlab__*'])
    expect(result.mcpNarrowed).toBe(true)
  })

  it('mcpServers: []（明确不给任何 MCP）：整体剔除 mcp__*，同时撤下 tool_search 与资源三件', () => {
    const result = surface({ definition: definition({ mcpServers: [] }) })
    expect(result.tools.some((tool) => tool.startsWith('mcp__'))).toBe(false)
    expect(result.tools).not.toContain('tool_search')
    expect(result.tools).not.toContain('read_mcp_resource')
    expect(result.excludeTools).toEqual(['app__*', 'mcp__*'])
    expect(result.mcpNarrowed).toBe(true)
    expect(result.unknown).toEqual([])
  })

  it('mcpServers 点名了没连接的服务：进 unknown，由 bridge 拒绝启动', () => {
    const result = surface({ definition: definition({ mcpServers: ['github', 'linear'] }) })
    expect(result.unknown).toEqual(['linear'])
    // 与白名单的未知工具合并报告，顺序稳定：先工具、后服务
    expect(surface({ definition: definition({ tools: ['read', 'nope'], mcpServers: ['linear'] }) }).unknown).toEqual(['nope', 'linear'])
  })

  it('tool_search 可以缺席：它只在父会话有延迟工具时才注册，定义点了名而此刻没有不算 unknown', () => {
    // 内置 explore 的白名单就带着它——没连 MCP 的父会话里 explore 也得能启动
    const result = resolveChildToolSurface({
      parentTools: ['read', 'bash', 'grep', 'find', 'ls', 'tool_search'],
      mcpServers: [],
      definition: definition({ tools: ['read', 'grep', 'find', 'ls', 'Tool_Search'] }),
      includeSubagent: false
    })
    expect(result.unknown).toEqual([])
    // 父会话有它、但没有 MCP 可搜：照样撤下
    expect(result.tools).toEqual(['read', 'grep', 'find', 'ls'])
    expect(resolveChildToolSurface({ parentTools: ['read'], mcpServers: [], definition: definition({ tools: ['read', 'tool_search', 'nope'] }), includeSubagent: false }).unknown).toEqual(['nope'])
  })

  it('父会话没有 MCP：整体剔除 mcp__*（之后才连上的服务对子会话也不可见），页面工具的恒定剔除仍在', () => {
    const result = resolveChildToolSurface({ parentTools: ['read', 'bash', 'app__canvas__render', 'subagent'], mcpServers: [], definition: definition({}), includeSubagent: false })
    expect(result).toEqual({ tools: ['read', 'bash'], excludeTools: ['app__*', 'mcp__*'], unknown: [], mcpNarrowed: true })
  })
})

describe('resolveChildPermission · 档位', () => {
  const ask = (overrides: Partial<ChildPermissionInput> = {}): ChildPermissionInput => ({
    parentAtStart: 'ask', planAtStart: false, parentNow: 'ask', planNow: false, declaredPlan: false, ...overrides
  })

  it('严序：auto < autonomous < ask', () => {
    expect(strictestMode('auto', 'ask')).toBe('ask')
    expect(strictestMode('auto', 'autonomous')).toBe('autonomous')
    expect(strictestMode('autonomous', 'ask')).toBe('ask')
    expect(strictestMode('auto', 'auto')).toBe('auto')
  })

  it('收紧即时：激活后用户把父会话调严，下一次裁决就按新档位', () => {
    expect(resolveChildPermission(ask({ parentAtStart: 'auto', parentNow: 'ask', declared: 'auto' }))).toEqual({ mode: 'ask', planOnly: false })
  })

  it('放宽不追溯：激活后用户把父会话调宽，在跑的子会话仍按启动时的档位', () => {
    expect(resolveChildPermission(ask({ parentAtStart: 'ask', parentNow: 'auto' }))).toEqual({ mode: 'ask', planOnly: false })
  })

  it('定义声明只能收紧：比父宽的声明不生效，比父严的生效', () => {
    expect(resolveChildPermission(ask({ parentAtStart: 'auto', parentNow: 'auto', declared: 'ask' })).mode).toBe('ask')
    expect(resolveChildPermission(ask({ parentAtStart: 'auto', parentNow: 'auto', declared: 'autonomous' })).mode).toBe('autonomous')
    expect(resolveChildPermission(ask({ declared: 'auto' })).mode).toBe('ask')
  })

  it('计划开关取三者的或，与档位正交', () => {
    expect(resolveChildPermission(ask({ planNow: true })).planOnly).toBe(true)
    expect(resolveChildPermission(ask({ declaredPlan: true })).planOnly).toBe(true)
    expect(resolveChildPermission(ask({ planAtStart: true, parentAtStart: 'auto', parentNow: 'auto' }))).toEqual({ mode: 'auto', planOnly: true })
    expect(resolveChildPermission(ask()).planOnly).toBe(false)
  })
})

describe('allocateAgentName · 命名', () => {
  it('缺省 agent-<序号>，该号被显式占用时顺延', () => {
    expect(allocateAgentName(undefined, new Set(), 3)).toEqual({ ok: true, name: 'agent-3' })
    expect(allocateAgentName(undefined, new Set(['agent-3', 'agent-4']), 3)).toEqual({ ok: true, name: 'agent-5' })
  })

  it('显式名字先归一：去空白、转小写', () => {
    expect(allocateAgentName('  Code-Reviewer ', new Set(), 1)).toEqual({ ok: true, name: 'code-reviewer' })
  })

  it.each<[string, string, Set<string>, RegExp]>([
    ['主智能体的名字', 'main', new Set(), /是主智能体的名字/],
    ['数字开头', '2fast', new Set(), /不合法/],
    ['下划线', 'a_b', new Set(), /不合法/],
    ['超过 32 字符', 'a'.repeat(33), new Set(), /不合法/],
    ['重名（不自动加后缀）', 'reviewer', new Set(['reviewer']), /已被现有子会话占用/]
  ])('拒绝：%s', (_label, requested, taken, pattern) => {
    const result = allocateAgentName(requested, taken, 1)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(pattern)
  })
})

describe('resolveAgentType · 类型', () => {
  const agents = [
    definition({ name: 'general', source: 'builtin', readonly: true }),
    definition({ name: 'explore', source: 'builtin', readonly: true }),
    definition({ name: 'reviewer', source: 'user' }),
    definition({ name: 'bundled:pdf:extract', source: 'plugin', pluginId: 'bundled:pdf', readonly: true }),
    definition({ name: 'local:pdf:extract', source: 'plugin', pluginId: 'local:pdf', readonly: true }),
    definition({ name: 'local:lint:check', source: 'plugin', pluginId: 'local:lint', readonly: true })
  ]

  it('缺省 general；精确匹配不分大小写与首尾空白', () => {
    expect(resolveAgentType(undefined, agents)).toEqual({ ok: true, definition: agents[0] })
    expect(resolveAgentType('  Explore ', agents)).toEqual({ ok: true, definition: agents[1] })
    expect(resolveAgentType('BUNDLED:PDF:EXTRACT', agents)).toEqual({ ok: true, definition: agents[3] })
  })

  it('插件裸名在已启用的插件定义里唯一时作为别名；非插件的同名按精确匹配优先', () => {
    expect(resolveAgentType('check', agents)).toEqual({ ok: true, definition: agents[5] })
    expect(resolveAgentType('reviewer', agents)).toEqual({ ok: true, definition: agents[2] })
  })

  it('裸名有歧义时要求限定名，错误里列出全部候选', () => {
    const result = resolveAgentType('extract', agents)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toBe('子智能体类型 "extract" 有歧义，请用限定名：bundled:pdf:extract、local:pdf:extract')
  })

  it('未知类型列出可用类型；一个都没有时明说；带冒号的名字不做别名', () => {
    const unknown = resolveAgentType('translator', agents)
    expect(unknown.ok).toBe(false)
    if (unknown.ok) return
    expect(unknown.error).toBe('未知的子智能体类型 "translator"。可用类型：general、explore、reviewer、bundled:pdf:extract、local:pdf:extract、local:lint:check')
    expect(resolveAgentType('other:check', agents)).toMatchObject({ ok: false })
    expect(resolveAgentType(undefined, [])).toEqual({ ok: false, error: '未知的子智能体类型 "general"。可用类型：（无）' })
  })
})

describe('判定语与映射', () => {
  it('准入超限：直接拒绝、不排队，并给出两条出路', () => {
    expect(activeLimitMessage(8)).toBe('子会话数量已达上限 8，等现有子会话结束，或用现有子会话完成这项工作')
  })

  it('深度闸门：当前深度小于上限才能再委派，上限 0 禁止委派', () => {
    expect(canDelegate(0, 1)).toBe(true)
    expect(canDelegate(1, 1)).toBe(false)
    expect(canDelegate(0, 0)).toBe(false)
    expect(canDelegate(2, 3)).toBe(true)
  })

  it('每次激活一个独立的改动回合，id 带激活序号，且是受管存储认的安全 id', () => {
    expect(changeTurnId('child-1', 2)).toBe('sub-child-1-2')
    expect(changeTurnId('child-1', 3)).not.toBe(changeTurnId('child-1', 2))
    // 改动清单与产物落盘拿它当目录名（changes / outputs 的 storage 与 RPC 都按这个字符集校验）
    expect(changeTurnId('d733e8c2-9f48-457b-845e-2998d353716a', 12)).toMatch(/^[a-zA-Z0-9_-]{1,160}$/)
  })

  it('改动回合 id 还原出子会话 id（文件服务按改动回合定位子转录）；主会话自己的回合不是改动回合', () => {
    expect(childOfChangeTurn(changeTurnId('child-1', 2))).toBe('child-1')
    // 子会话 id 里的连字符（uuid）完整保留：只有结尾的「-序号」被剥掉
    expect(childOfChangeTurn(changeTurnId('a-b-c', 7))).toBe('a-b-c')
    for (const turnId of ['', 'sub-', 'sub--1', 'sub-child-1-x', 'msg-123', 'prefix-sub-child-1-1', 'sub:child-1:1']) {
      expect(childOfChangeTurn(turnId), turnId).toBeUndefined()
    }
  })

  it.each<[SubagentStopReason, SubagentStatus]>([
    ['completed', 'completed'], ['error', 'failed'], ['inactivity', 'failed'], ['max_turns', 'max_turns'],
    ['cancelled', 'interrupted'], ['host_restart', 'interrupted']
  ])('结束原因 %s → %s', (reason, status) => {
    expect(statusForStopReason(reason)).toBe(status)
  })
})
