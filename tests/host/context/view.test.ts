import { describe, expect, it } from 'vitest'
import { loadContextSnapshot } from '../../../src/host/runtime/context/snapshot'
import { buildContextView, filesOfCommand, toWirePiece } from '../../../src/host/runtime/context/view'
import { toChatMessages } from '../../../src/host/runtime/message-projection'
import type { AgentMessage } from '@earendil-works/pi-agent-core'

const assistant = (content: unknown[], usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }) =>
  ({ role: 'assistant', content, api: 'openai', provider: 'demo', model: 'm', usage, stopReason: 'stop', timestamp: 1 }) as unknown as AgentMessage

const user = (text: string) => ({ role: 'user', content: text, timestamp: 1 }) as unknown as AgentMessage
const hostContinue = (text: string) => ({ role: 'user', content: text, timestamp: 1, cogentHostOrigin: { version: 1, kind: 'continue' } }) as unknown as AgentMessage

describe('filesOfCommand', () => {
  it('只认纯读文件命令', () => {
    expect(filesOfCommand('cat a.ts b.ts')).toEqual(['a.ts', 'b.ts'])
    expect(filesOfCommand('cd src && cat x.ts')).toEqual(['x.ts'])
    expect(filesOfCommand('sed -n 1,80p f.ts')).toEqual(['f.ts'])
    expect(filesOfCommand('head -n 40 f.ts')).toEqual(['f.ts'])
    expect(filesOfCommand('cat a | grep b')).toEqual([])
    expect(filesOfCommand('echo x > y')).toEqual([])
    expect(filesOfCommand('rg foo')).toEqual([])
  })
})

describe('buildContextView', () => {
  it('按 Cogent 提示词结构拆分，对账到目标总量', () => {
    const system = {
      role: 'system',
      content: [
        'You are Cogent.',
        '<cwd>',
        '/demo',
        '</cwd>',
        '<cogent_outputs>',
        '交付说明',
        '</cogent_outputs>',
        '<skills>',
        '<skill><name>alpha</name><description>demo</description></skill>',
        '</skills>',
        '<workspace_instructions path="/demo/AGENTS.md">',
        '规则正文',
        '</workspace_instructions>'
      ].join('\n'),
      toolsAdded: [{ name: 'read', description: 'read file', parameters: { type: 'object' } }],
      timestamp: 0
    } as unknown as AgentMessage
    const messages: AgentMessage[] = [
      system,
      user('第一问'),
      assistant([
        { type: 'text', text: '看下文件' },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/a.ts' } }
      ]),
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'const a = 1' }], isError: false, timestamp: 2 } as unknown as AgentMessage,
      hostContinue('[cogent:continue] 继续'),
      assistant([{ type: 'text', text: '完成' }])
    ]
    const view = buildContextView({ messages, systemPrompt: (system as unknown as { content: string }).content, tools: [{ name: 'read' }], targetTokens: 1470 })
    const total = view.parts.reduce((sum, part) => sum + part.tokens, 0)
    expect(total).toBe(1470)
    expect(view.turns).toBe(1)
    const kinds = view.parts.map((part) => part.kind)
    expect(kinds).toEqual(expect.arrayContaining(['system', 'tools', 'skills', 'memory', 'files', 'chat']))
    const memory = view.parts.find((part) => part.kind === 'memory')
    expect(memory?.items.some((item) => item.name === 'AGENTS.md')).toBe(true)
    const files = view.parts.find((part) => part.kind === 'files')
    expect(files?.items.some((item) => item.name.endsWith('src/a.ts'))).toBe(true)
    expect(view.pieces.get('files:src/a.ts')?.length).toBe(1)
  })

  it('工具输出走工具结果类', () => {
    const messages: AgentMessage[] = [
      user('跑测试'),
      assistant([{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npx vitest run' } }]),
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 2 } as unknown as AgentMessage
    ]
    const view = buildContextView({ messages, targetTokens: 500 })
    expect(view.parts.find((part) => part.kind === 'results')?.items[0]?.name).toBe('bash')
    expect(view.turns).toBe(1)
  })

  it('图片进文件类且只带元数据', () => {
    const messages: AgentMessage[] = [
      user('看图'),
      assistant([{ type: 'text', text: '收到' }]),
      { role: 'user', content: [{ type: 'text', text: '图片' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }], timestamp: 3 } as unknown as AgentMessage
    ]
    const view = buildContextView({ messages, targetTokens: 200 })
    expect(view.parts.find((part) => part.kind === 'files')?.items.some((item) => item.name === '图片')).toBe(true)
    expect(view.turns).toBe(2)
  })

  it('回复按轮分组：思考与正文带续取地址，没有正文的轮保留空组', () => {
    const messages: AgentMessage[] = [
      user('写一个任务管理器'),
      assistant([
        { type: 'thinking', thinking: '先想一下' },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/a.ts' } }
      ]),
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'const a = 1' }], isError: false, timestamp: 2 } as unknown as AgentMessage,
      hostContinue('[cogent:continue] 继续'),
      assistant([{ type: 'text', text: '做完了' }]),
      user('再加一个枚举'),
      assistant([{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'npm test' } }])
    ]
    const view = buildContextView({ messages, targetTokens: 500 })
    expect(view.replies.map((group) => [group.turn, group.name, group.prompt, group.pieces.map((piece) => piece.role)])).toEqual([
      [1, '第 1 轮', '写一个任务管理器', ['thinking', 'assistant']],
      [2, '第 2 轮', '再加一个枚举', []]
    ])
    expect(view.requestReply).toBeNull()
    // 续写不开新轮：第二次请求的正文仍在第 1 轮；地址指向轮里同一段
    const [firstReply] = view.replies
    expect(firstReply.pieces.map((piece) => piece.ref)).toEqual([
      { kind: 'chat', name: '第 1 轮', piece: 1 },
      { kind: 'chat', name: '第 1 轮', piece: 4 }
    ])
    const turnPieces = view.pieces.get('chat:第 1 轮') ?? []
    expect(turnPieces[1].text).toBe('先想一下')
    expect(turnPieces[4].text).toBe('做完了')
    expect(toWirePiece(firstReply.pieces[0]).ref).toEqual({ kind: 'chat', name: '第 1 轮', piece: 1 })
    // 会话内容里的轮条目就叫「第 N 轮」，轮序号在 turn 上，不另贴 turn 标签
    const chatItems = view.parts.find((part) => part.kind === 'chat')?.items ?? []
    expect(chatItems.map((item) => [item.name, item.turn, item.tag])).toEqual([
      ['第 1 轮', 1, undefined],
      ['第 2 轮', 2, undefined]
    ])
  })

  it('普通用户发送 [cogent:continue] 或 <system-reminder> 原文时正常计为独立对话轮，不按文本前缀或标签吞并', () => {
    const messages: AgentMessage[] = [
      user('[cogent:continue] 用户粘贴的前缀'),
      assistant([{ type: 'text', text: '答一' }]),
      user('<system-reminder>用户粘贴的标签示例</system-reminder>'),
      assistant([{ type: 'text', text: '答二' }])
    ]
    const view = buildContextView({ messages, targetTokens: 400 })
    expect(view.turns).toBe(2)
    expect(view.replies.map((group) => [group.turn, group.prompt])).toEqual([
      [1, '[cogent:continue] 用户粘贴的前缀'],
      [2, '<system-reminder>用户粘贴的标签示例</system-reminder>']
    ])
    expect(view.parts.find((part) => part.kind === 'memory')?.items.some((item) => item.name === '系统提醒')).not.toBe(true)
  })

  it('正文与时间戳完全相同、来源不同的两条消息：snapshot 与上下文视图严格区分真人与宿主消息', () => {
    const realUser = { role: 'user', content: '[cogent:subagent] 同一段材料', timestamp: 1001 } as unknown as AgentMessage
    const hostNotice = {
      role: 'user',
      content: '[cogent:subagent] 同一段材料',
      timestamp: 1001,
      cogentHostOrigin: { version: 1 as const, kind: 'subagent' as const, names: ['explore'] }
    } as unknown as AgentMessage
    const entries = [realUser, hostNotice].map((message, idx) => ({
      type: 'message' as const,
      id: `t${idx}`,
      parentId: idx === 0 ? null : 't0',
      message,
      timestamp: new Date(1001).toISOString()
    }))
    const snapshot = loadContextSnapshot({
      session: {
        summary: { id: 's-collision' },
        pi: {
          sessionManager: { getEntries: () => entries },
          agent: { state: { messages: [realUser, hostNotice], tools: [] } }
        }
      } as never,
      cwd: '.',
      hostRoot: '.',
      toolDeclarations: () => [],
      systemPromptOf: () => ''
    })
    expect([...snapshot.hostOrigins.keys()]).toEqual([1])
    const view = buildContextView({
      messages: snapshot.messages,
      tools: [],
      systemPrompt: '',
      hostOrigins: snapshot.hostOrigins,
      targetTokens: Math.max(snapshot.tokens, 200)
    })
    expect(view.turns).toBe(1)
    expect(toChatMessages([realUser, hostNotice]).map((m) => m.content)).toEqual(['[cogent:subagent] 同一段材料'])
  })

  it('指定请求的回复取该条消息自己的思考与正文', () => {
    const messages: AgentMessage[] = [
      user('问'),
      assistant([{ type: 'text', text: '答一' }]),
      user('再问'),
      assistant([{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '答二' }])
    ]
    const view = buildContextView({ messages, targetTokens: 100, replyMessage: messages[3] })
    expect(view.requestReply?.turn).toBe(2)
    expect(view.requestReply?.pieces.map((piece) => piece.text)).toEqual(['想一想', '答二'])
    // 全部回复仍按轮给全，不因指定了请求而只剩一条
    expect(view.replies.map((group) => group.pieces.map((piece) => piece.text))).toEqual([['答一'], ['想一想', '答二']])
  })

  it('只含空白的思考或正文不成段', () => {
    const messages: AgentMessage[] = [user('问'), assistant([{ type: 'thinking', thinking: ' \n ' }, { type: 'text', text: '' }, { type: 'text', text: '答' }])]
    const view = buildContextView({ messages, targetTokens: 100 })
    expect(view.replies[0]?.pieces.map((piece) => piece.text)).toEqual(['答'])
    expect(view.pieces.get('chat:第 1 轮')?.map((piece) => piece.text)).toEqual(['问', '答'])
  })
})
