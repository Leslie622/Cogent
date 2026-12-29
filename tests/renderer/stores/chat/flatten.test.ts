/**
 * chat store 纯逻辑单元测试（docs/模块/测试.md）：段展平 / 终态替换并回
 * （审批锚回 + 压缩条时间序合并 —— run.completed 整段替换吞 pruned/bar
 * = 「已裁剪」行消失的回归钉）/ 发起调用行的子会话实时绑定 / 子会话直播的终态替换。
 * 事件驱动的 store 行为（伪事件序列经 bindEngineEvents）与 projectDefaultMode 见 store.test.ts；
 * IPC 剥壳见 lib/ipc.test.ts。
 */
import type { ChatMessage, SubagentCallRecord, SubagentState, ToolCallRecord } from '@/env.d'
import { describe, expect, it } from 'vitest'
import { appendInput, appendToolStart, bindCallRows, completeTool, flatWithApprovals, flatWithCompaction, flattenSegments, replaceRunTerminal, replaceSubagentTranscript } from '@/stores/chat/flatten'
import type { ApprovalItem, MessageItem, PrunedItem, ToolItem } from '@/stores/chat/types'

// ———— fixture 工厂 ————

const call = (callId: string, name: ToolCallRecord['kind'] = 'read'): ToolCallRecord => ({
  callId,
  name,
  kind: name,
  summary: `${name}(a.ts)`,
  status: 'ok'
})

const segment = (id: string, content: string, toolCalls?: ToolCallRecord[]): ChatMessage => ({
  id,
  role: 'assistant',
  content,
  timestamp: Number(id.replace(/\D/g, '')) || 1,
  ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {})
})

describe('flattenSegments', () => {
  it('纯目录用户消息水合时保留', () => {
    const message: ChatMessage = { id: 'directory-user', role: 'user', content: '', timestamp: 1,
      directories: [{ kind: 'directory', name: '项目', path: 'C:/项目' }] }
    expect(flattenSegments([message])).toEqual([{ ...message, toolCalls: undefined }])
  })
  it('纯附件用户消息在历史水合中保留，不因空正文被过滤', () => {
    const message: ChatMessage = { id: 'file-user', role: 'user', content: '', timestamp: 1, attachments: [{
      id: '11111111-1111-1111-1111-111111111111', name: 'a.pdf', size: 1, mime: 'application/pdf', sha256: 'a'.repeat(64)
    }] }
    expect(flattenSegments([message])).toEqual([{ ...message, toolCalls: undefined }])
  })
  it('每段先落工具卡再落消息本体；纯工具段不落本体（只留卡）', () => {
    const out = flattenSegments([
      segment('a1', '先说两句', [call('t1')]),
      segment('a2', '', [call('t2'), call('t3')]), // 纯工具段
      segment('a3', '收尾')
    ])
    expect(out.map((i) => i.id)).toEqual(['t1', 'a1', 't2', 't3', 'a3'])
    // 卡形状：ToolItem 全字段投影
    const card = out[0] as ToolItem
    expect(card).toMatchObject({ id: 't1', type: 'tool', name: 'read', toolKind: 'read', status: 'ok' })
    // 消息本体剥掉 toolCalls（卡已独立，不双记）
    expect((out[1] as ChatMessage).toolCalls).toBeUndefined()
  })

  it('无正文但有思考的段落保留消息本体（thinking 也要可见）', () => {
    const out = flattenSegments([{ ...segment('a1', ''), thinking: 'hmm' }])
    expect(out).toHaveLength(1)
    expect((out[0] as ChatMessage).thinking).toBe('hmm')
  })

  it('带 origin 的分段：若有工具卡由首张卡继承 origin（纯工具段不丢回合边界），消息本体不重复带', () => {
    const origin = { kind: 'subagent' as const, names: ['reviewer'] }
    const pureTool = flattenSegments([{ ...segment('a1', '', [call('t1'), call('t2')]), origin }])
    expect(pureTool.map((item) => item.id)).toEqual(['t1', 't2'])
    expect((pureTool[0] as ToolItem).origin).toEqual(origin)
    expect((pureTool[1] as ToolItem).origin).toBeUndefined()

    const mixed = flattenSegments([{ ...segment('a1', '我查到了', [call('t1')]), origin }])
    expect((mixed[0] as ToolItem).origin).toEqual(origin)
    expect((mixed[1] as ChatMessage).origin).toBeUndefined()
  })
})

describe('flatWithApprovals（终态替换的审批锚回）', () => {
  const approval = (id: string, name = 'write'): ApprovalItem => ({
    id,
    type: 'approval',
    toolName: name,
    toolKind: name,
    summary: `${name}(a.ts)`,
    status: 'approved'
  })
  const tool = (id: string, name = 'read'): ToolItem => ({
    id,
    type: 'tool',
    name,
    toolKind: name,
    summary: `${name}(a.ts)`,
    status: 'ok'
  })
  const assistantTail = (id: string): ChatMessage => ({ id, role: 'assistant', content: 'done', timestamp: 5 })

  it('痕迹行锚回名+摘要匹配的卡之前（时序：先裁决后执行）；配不上退尾部', () => {
    const flat: MessageItem[] = [tool('t1'), assistantTail('a1'), tool('t2', 'write')]
    const out = flatWithApprovals(flat, [approval('r1', 'write')])
    expect(out.map((i) => i.id)).toEqual(['t1', 'a1', 'r1', 't2'])
    // 缺卡兜底
    const out2 = flatWithApprovals([tool('t1')], [approval('r9', 'bash')])
    expect(out2.map((i) => i.id)).toEqual(['t1', 'r9'])
  })

  it('kept 空 → 原引用直通', () => {
    const flat: MessageItem[] = [tool('t1')]
    expect(flatWithApprovals(flat, [])).toBe(flat)
  })

  it('相同摘要的卡按 callId 精确锚回；调用缺失时不挪到另一张同名卡', () => {
    const flat = [tool('t1', 'write'), tool('t2', 'write')]
    const trace = { ...approval('r2'), callId: 't2' }
    expect(flatWithApprovals(flat, [trace]).map((item) => item.id)).toEqual(['t1', 'r2', 't2'])
    expect(flatWithApprovals(flat, [{ ...trace, callId: 'missing' }]).map((item) => item.id)).toEqual(['t1', 't2', 'r2'])
  })
})

describe('flatWithCompaction（终态替换的压缩条/副行并回，回归钉）', () => {
  const bar = (id: string, at: number): ChatMessage => ({
    id,
    role: 'compaction',
    content: 'S',
    compaction: { tokensBefore: 1, tokensAfter: 2 },
    timestamp: at
  })
  const pruned = (id: string, at: number): PrunedItem => ({
    id,
    type: 'pruned',
    entries: [{ toolCallId: 't9', originalChars: 9, prunedChars: 5 }],
    timestamp: at
  })

  it('bar 按时间序插回：首个 timestamp 更大的项之前（验收钉：整段替换吞条 = 「已裁剪」行消失）', () => {
    const flat: MessageItem[] = [
      { id: 's1', role: 'assistant', content: '段1', timestamp: 10 },
      { id: 's2', role: 'assistant', content: '段2', timestamp: 50 }
    ]
    const out = flatWithCompaction(flat, [bar('b1', 30)])
    expect(out.map((i) => i.id)).toEqual(['s1', 'b1', 's2'])
  })

  it('工具卡用执行终点（endedAt ?? startedAt）参与时间序', () => {
    const flat: MessageItem[] = [
      { id: 't1', type: 'tool', name: 'read', toolKind: 'read', summary: 's', status: 'ok', startedAt: 5, endedAt: 20 },
      { id: 's2', role: 'assistant', content: '段', timestamp: 40 }
    ]
    // bar(30)：t1 终点 20 < 30 不挡位，s2 40 > 30 → 插 s2 之前
    const out = flatWithCompaction(flat, [bar('b1', 30)])
    expect(out.map((i) => i.id)).toEqual(['t1', 'b1', 's2'])
  })

  it('全部早于 extra → 退尾部；kept 空 → 原引用', () => {
    const flat: MessageItem[] = [{ id: 's1', role: 'assistant', content: 'x', timestamp: 10 }]
    expect(flatWithCompaction(flat, [bar('b1', 99)]).map((i) => i.id)).toEqual(['s1', 'b1'])
    expect(flatWithCompaction(flat, [])).toBe(flat)
  })

  it('bar + pruned 成对并回（completed 手术同款形态）', () => {
    const flat: MessageItem[] = [
      { id: 's1', role: 'assistant', content: '段1', timestamp: 10 },
      { id: 's2', role: 'assistant', content: '段2', timestamp: 50 }
    ]
    const out = flatWithCompaction(flat, [bar('b1', 30), pruned('p1', 30)])
    // pruned 与 bar 同 timestamp：先插 bar，pruned 随后（首个 > 30 仍是 s2）→ 紧随 bar
    expect(out.map((i) => i.id)).toEqual(['s1', 'b1', 'p1', 's2'])
  })
})

describe('bindCallRows（发起调用行的实时绑定，子会话座）', () => {
  const tool = (id: string, name: string, subagent?: SubagentCallRecord): ToolItem => ({
    id, type: 'tool', name, toolKind: 'read', summary: `${name}()`, status: 'running', ...(subagent !== undefined && { subagent })
  })
  const state = (id: string, parentCallId?: string): SubagentState => ({
    id, parentSessionId: 's1', name: id, type: 'skill:review', description: '', status: 'running', depth: 1, fork: false, background: false, activations: 1, createdAt: 1,
    ...(parentCallId !== undefined && { parentCallId })
  })
  const bound: SubagentCallRecord = { childSessionId: 'c1', name: 'c1', type: 'skill:review' }

  it('运行中的 skill / subagent 调用行按 parentCallId 绑到子会话；不改原列表，其余行原引用', () => {
    const flat: MessageItem[] = [
      tool('call-1', 'skill'),
      { id: 's1', role: 'assistant', content: '正文', timestamp: 1 },
      tool('call-2', 'subagent')
    ]
    const out = bindCallRows(flat, [state('c1', 'call-1'), state('c2', 'call-2')])
    expect(out[0]).toEqual({ ...flat[0], subagent: bound })
    expect(out[1]).toBe(flat[1])
    expect(out[2]).toMatchObject({ type: 'tool', subagent: { childSessionId: 'c2' } })
    expect(flat[0]).not.toHaveProperty('subagent')
  })

  it('历史水合赶上运行中的调用也绑：快照里的 ToolCallRecord 没有 running 一档，运行中的行与已返回的同形', () => {
    const snapshotRow: ToolItem = { ...tool('call-1', 'skill'), status: 'ok' }
    expect(bindCallRows([snapshotRow], [state('c1', 'call-1')])[0]).toMatchObject({ type: 'tool', status: 'ok', subagent: bound })
  })

  it('只绑还没绑的调用行：已绑的不动，别的工具与续聊的 send_message 不在范围', () => {
    const record: SubagentCallRecord = { childSessionId: 'old', name: 'old', type: 'general' }
    const flat: MessageItem[] = [
      tool('call-1', 'subagent', record),
      tool('call-1', 'read'),
      tool('call-1', 'send_message')
    ]
    expect(bindCallRows(flat, [state('c1', 'call-1')])).toBe(flat)
  })

  it('目录里没有带 parentCallId 的子会话、或没有行要改 → 原引用直通（快照到达不换 messages 引用）', () => {
    const flat: MessageItem[] = [tool('call-1', 'skill')]
    expect(bindCallRows(flat, [])).toBe(flat)
    expect(bindCallRows(flat, [state('c1')])).toBe(flat)
    expect(bindCallRows(flat, [state('c1', 'call-other')])).toBe(flat)
  })
})

describe('replaceSubagentTranscript（子会话直播的终态替换，子会话座）', () => {
  const RUN = 'sub-c1-2'
  const user = (id: string, content: string): ChatMessage => ({ id, role: 'user', content, timestamp: 1 })
  const streaming = (content: string): ChatMessage => ({ id: 'placeholder', role: 'assistant', content, timestamp: 2, placeholder: true })

  it('整段换成转录；本次运行的输入气泡按正文对位、保留直播 id（回合 key 不换）；半截占位与运行中的工具卡不再残留', () => {
    const live: MessageItem[] = [
      user('u1', '旧任务'), segment('a1', '旧报告'), user(`${RUN}:1`, '任务一'),
      { id: 'call-1', type: 'tool', name: 'read', toolKind: 'read', summary: 'read(a.ts)', status: 'running' }, streaming('半截')
    ]
    const transcript = [user('u1', '旧任务'), segment('a1', '旧报告'), user('t1', '任务一'), user('t2', '任务二'), segment('a2', '报告')]
    const out = replaceSubagentTranscript(live, transcript, RUN)
    expect(out.map((item) => item.id)).toEqual(['u1', 'a1', `${RUN}:1`, 't2', 'a2'])
    expect(out.some((item) => item.id === 'placeholder' || item.id === 'call-1')).toBe(false)
  })

  it('同一句任务在历史里也出现过：只认本次运行的那一条，历史不动', () => {
    const live: MessageItem[] = [user('u1', '再来一次'), segment('a1', '报告'), user(`${RUN}:1`, '再来一次')]
    const transcript = [user('u1', '再来一次'), segment('a1', '报告'), user('t1', '再来一次'), segment('a2', '新报告')]
    expect(replaceSubagentTranscript(live, transcript, RUN).map((item) => item.id)).toEqual(['u1', 'a1', `${RUN}:1`, 'a2'])
  })

  it('多条输入按先后顺序各对各位；哪一条对不上就整体不改 id（宁可换一次 key，也不猜）', () => {
    const live: MessageItem[] = [user(`${RUN}:1`, '任务一'), user(`${RUN}:2`, '任务二')]
    expect(replaceSubagentTranscript(live, [user('t1', '任务一'), user('t2', '任务二')], RUN).map((item) => item.id)).toEqual([`${RUN}:1`, `${RUN}:2`])
    expect(replaceSubagentTranscript(live, [user('t1', '任务一')], RUN).map((item) => item.id)).toEqual(['t1'])
  })

  it('没有本次运行的输入气泡（刚起就失败）：就是一次整段替换', () => {
    expect(replaceSubagentTranscript([user('u1', '旧任务'), streaming('半截')], [user('u1', '旧任务')], RUN).map((item) => item.id)).toEqual(['u1'])
  })
})

describe('flatten：可视化引用随工具结果同形投影', () => {
  const htmlRender = { version: 1 as const, renderId: '0f0e0d0c-0b0a-0908-0706-050403020100', title: '销量', sha256: 'a'.repeat(64), height: 480 }

  it('历史回查：ToolCallRecord 上的引用落到工具卡', () => {
    const items = flattenSegments([segment('100', '', [{ ...call('c1'), name: 'html_render', htmlRender }])])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: 'c1', type: 'tool', htmlRender })
  })

  it('流式事件：tool.completed 把引用落到运行中的卡', () => {
    const list = completeTool(appendToolStart([], { callId: 'c1', name: 'html_render', kind: 'read', summary: 'html_render()' }), { callId: 'c1', isError: false, summary: '已发布', htmlRender })
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ status: 'ok', resultSummary: '已发布', htmlRender })
  })

  it('失败的结果、旧转录都没有引用', () => {
    const failed = completeTool(appendToolStart([], { callId: 'c1', name: 'html_render', kind: 'read', summary: 'html_render()' }), { callId: 'c1', isError: true, summary: '未发布' })
    expect(failed[0]).not.toHaveProperty('htmlRender')
    expect(flattenSegments([segment('100', '', [call('c2', 'read')])])[0]).not.toHaveProperty('htmlRender')
  })
})

describe('flatten：跨轮次复用 toolCallId 不错配工具卡与子会话绑定', () => {
  const userMsg = (id: string, content: string): ChatMessage => ({ id, role: 'user', content, timestamp: 1 })
  it('completeTool 仅更新当前运行内最新匹配的工具卡，不覆盖前一回合的引用', () => {
    let list: MessageItem[] = [userMsg('u1', '第一轮')]
    list = appendToolStart(list, { callId: 'dup', name: 'read', kind: 'read', summary: 'read("first.txt")' })
    list = completeTool(list, { callId: 'dup', isError: false, summary: 'first', fileRefs: [{ path: '/ws/first.txt' }] })
    list = appendInput(list, userMsg('u2', '第二轮'))
    list = appendToolStart(list, { callId: 'dup', name: 'read', kind: 'read', summary: 'read("second.txt")' })
    list = completeTool(list, { callId: 'dup', isError: false, summary: 'second', fileRefs: [{ path: '/ws/second.txt' }] })

    const tools = list.filter((item): item is Extract<MessageItem, { type: 'tool' }> => item.type === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0].fileRefs).toEqual([{ path: '/ws/first.txt' }])
    expect(tools[0].resultSummary).toBe('first')
    expect(tools[1].fileRefs).toEqual([{ path: '/ws/second.txt' }])
    expect(tools[1].resultSummary).toBe('second')
  })

  it('bindCallRows 从尾部绑定，不误绑到先前同名未绑定的调用', () => {
    const subagent = {
      id: 'child-1',
      parentSessionId: 'p1',
      name: 'worker',
      type: 'general',
      description: 'job',
      status: 'running' as const,
      depth: 1,
      fork: false,
      background: false,
      activations: 1,
      createdAt: 1,
      parentCallId: 'dup'
    }
    const list: MessageItem[] = [
      userMsg('u1', '第一轮'),
      { id: 'dup', type: 'tool', name: 'subagent', toolKind: 'exec', summary: 'old', status: 'error' },
      userMsg('u2', '第二轮'),
      { id: 'dup', type: 'tool', name: 'subagent', toolKind: 'exec', summary: 'new', status: 'running' }
    ]
    const bound = bindCallRows(list, [subagent])
    expect(bound[1].type === 'tool' && bound[1].subagent).toBeUndefined()
    expect(bound[3].type === 'tool' && bound[3].subagent?.childSessionId).toBe('child-1')
  })

  it('bindCallRows 遇到已绑定同一子会话的卡时消费记录，不再绑到更早的失败调用', () => {
    const subagent = {
      id: 'child-1',
      parentSessionId: 'p1',
      name: 'worker',
      type: 'general',
      description: 'job',
      status: 'running' as const,
      depth: 1,
      fork: false,
      background: false,
      activations: 1,
      createdAt: 1,
      parentCallId: 'dup'
    }
    const list: MessageItem[] = [
      userMsg('u1', '第一轮'),
      { id: 'dup', type: 'tool', name: 'subagent', toolKind: 'exec', summary: 'old', status: 'error' },
      userMsg('u2', '第二轮'),
      { id: 'dup', type: 'tool', name: 'subagent', toolKind: 'exec', summary: 'new', status: 'ok', subagent: { childSessionId: 'child-1', name: 'worker', type: 'general' } }
    ]
    const bound = bindCallRows(list, [subagent])
    expect(bound).toBe(list)
    expect(bound[1].type === 'tool' && bound[1].subagent).toBeUndefined()
  })

  it('flatWithApprovals：同 callId 的两条审批各自锚定对应工具卡，不挤在同一张卡上', () => {
    const flat: MessageItem[] = [
      { id: 'dup', type: 'tool', name: 'edit', toolKind: 'edit', summary: 'edit(1)', status: 'error' },
      { id: 'dup', type: 'tool', name: 'edit', toolKind: 'edit', summary: 'edit(2)', status: 'ok' }
    ]
    const kept: ApprovalItem[] = [
      { id: 'a1', callId: 'dup', type: 'approval', toolName: 'edit', toolKind: 'edit', summary: 'edit(1)', status: 'denied' },
      { id: 'a2', callId: 'dup', type: 'approval', toolName: 'edit', toolKind: 'edit', summary: 'edit(2)', status: 'approved' }
    ]
    const merged = flatWithApprovals(flat, kept)
    expect(merged.map((m) => m.id)).toEqual(['a1', 'dup', 'a2', 'dup'])
  })

  it('replaceRunTerminal：同回合两张卡复用 callId 且仅第一张有审批时，审批仍锚定第一张卡', () => {
    const live: MessageItem[] = [
      userMsg('u1', '写两个文件'),
      { id: 'a1', callId: 'dup', type: 'approval', toolName: 'write', toolKind: 'write', summary: 'write(ONE.txt)', status: 'approved' },
      { id: 'dup', type: 'tool', name: 'write', toolKind: 'write', summary: 'write(ONE.txt)', status: 'ok' },
      { id: 'dup', type: 'tool', name: 'write', toolKind: 'write', summary: 'write(TWO.txt)', status: 'ok' }
    ]
    const segments: ChatMessage[] = [
      segment('s1', 'done', [
        { callId: 'dup', name: 'write', kind: 'write', summary: 'write(ONE.txt)', status: 'ok' },
        { callId: 'dup', name: 'write', kind: 'write', summary: 'write(TWO.txt)', status: 'ok' }
      ])
    ]
    const replaced = replaceRunTerminal(live, segments)
    expect(replaced.map((m) => (m.type === 'approval' ? `approval:${m.summary}` : m.type === 'tool' ? `tool:${m.summary}` : m.type === undefined ? m.role : m.type))).toEqual([
      'user',
      'approval:write(ONE.txt)',
      'tool:write(ONE.txt)',
      'tool:write(TWO.txt)',
      'assistant'
    ])
  })

  it('bindCallRows：先成功委派再发生同 callId 断流未执行调用时，未执行卡不被绑到已成功的子会话', () => {
    const subagent = {
      id: 'child-1',
      parentSessionId: 'p1',
      name: 'worker',
      type: 'general',
      description: 'job',
      status: 'completed' as const,
      depth: 1,
      fork: false,
      background: false,
      activations: 1,
      createdAt: 1,
      parentCallId: 'dup'
    }
    const list: MessageItem[] = [
      userMsg('u1', '第一次'),
      { id: 'dup', type: 'tool', name: 'subagent', toolKind: 'exec', summary: 'ok', status: 'ok', subagent: { childSessionId: 'child-1', name: 'worker', type: 'general' } },
      userMsg('u2', '第二次'),
      { id: 'dup', type: 'tool', name: 'subagent', toolKind: 'exec', summary: 'aborted', status: 'error', resultSummary: '未执行（回答中断）' }
    ]
    const bound = bindCallRows(list, [subagent])
    expect(bound).toBe(list)
    expect(bound[3].type === 'tool' && bound[3].subagent).toBeUndefined()
  })
})
