/**
 * TurnGroup 组件测试（docs/模块/测试.md，RTL + jsdom）—— 聚焦
 * 「分组 → 渲染」的边界分支，文案即验收口径：
 * - 压缩条独立行（不套「用时」头条，压缩不是 run）；
 * - 零内容 done 组只渲染用户泡（第七轮验收"双用时"回归）；
 * - live 零内容组仍含流内 WorkingLine（等待首片时也保留活动信号）；
 * - 「用时 X.XX 秒」带秒数（第八轮验收 startedAt 继承回归）。
 * MessageRow / MessageScrollerItem mock 掉（几何归 scroller 集成回归），
 * RunTrace / CompactionBar / PrunedBar 用真件 —— 它们的文案正是被验收的呈现。
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { ChatMessage, SubagentTurnOrigin } from '@/env.d'
import { describe, expect, it, vi } from 'vitest'
import type { ChatTurn } from '@/features/home/TurnGroup'
import { TurnGroup, groupTurns } from '@/features/home/TurnGroup'
import { emptyBucket, useChatStore } from '@/stores/chat'
import type { MessageItem, PrunedItem, ToolItem } from '@/stores/chat'
import { EMPTY_WORKSPACE, useWorkspaceStore } from '@/stores/workspace'

// mock 忠实带 data-slot / data-message-id（折叠体条目摘除包装的回归钉要查它）
vi.mock('@/components/agent/message-scroller', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/agent/message-scroller')>(),
  MessageScrollerPinnedRow: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  MessageScrollerItem: ({ children, messageId }: { children: React.ReactNode; messageId?: string }) => (
    <div data-slot="message-scroller-item" data-message-id={messageId}>
      {children}
    </div>
  )
}))
vi.mock('@/features/home/MessageRow', () => ({
  MessageRow: ({ message }: { message: ChatMessage }) => <div data-testid={`msg-${message.id}`}>{message.content}</div>,
  UsageLine: () => <div data-testid="usage-line" />
}))

const userMsg = (id: string, at = 1_000): ChatMessage => ({ id, role: 'user', content: `text-${id}`, timestamp: at })
const assistantMsg = (id: string, at = 2_000): ChatMessage => ({
  id,
  role: 'assistant',
  content: `text-${id}`,
  timestamp: at
})
const compactionBar = (id: string, at = 3_000): ChatMessage => ({
  id,
  role: 'compaction',
  content: 'SUMMARY',
  compaction: { tokensBefore: 90_000, tokensAfter: 10_000 },
  timestamp: at
})

describe('TurnGroup 压缩条两形（保留式，两轮修订）', () => {
  it('轮间自动压缩：整个回合一个收起的工作头，展开后bar仍在原回合内', () => {
    const turn: ChatTurn = {
      user: userMsg('u1', 1_000),
      items: [assistantMsg('a1', 2_000), compactionBar('bar1', 3_000), assistantMsg('a2', 4_000)]
    }
    render(<TurnGroup turn={turn} phase="stopped" />)
    // 一条 user 恒一个工作头（旧形态 bar 截断回合 → 一条消息 2N+1 个头）
    expect(screen.getAllByText(/用时|已停止/)).toHaveLength(1)
    const trigger = screen.getByRole('button', { name: '已停止' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('上下文已压缩')).not.toBeVisible()
    fireEvent.click(trigger)
    // 默认收起不改变bar归属，用户展开后仍能看到原位留痕。
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('上下文已压缩')).toBeVisible()
  })

  it('回合外压缩（手动「立即压缩」）：bar 独立成行直接可见，不套「用时」头条（手动压缩独立成行）', () => {
    const turn: ChatTurn = { items: [compactionBar('bar1')] }
    render(<TurnGroup turn={turn} phase="done" />)
    expect(screen.getByText('上下文已压缩')).toBeInTheDocument()
    expect(screen.queryByText(/用时/)).not.toBeInTheDocument()
  })

  it('pruned 副行经 ProcessItem 渲染「已裁剪 N 处工具输出」（live 相位过程摊开可见；终态收进折叠体）', () => {
    const pruned: PrunedItem = {
      id: 'p1',
      type: 'pruned',
      entries: [{ toolCallId: 't1', originalChars: 20_000, prunedChars: 5_155 }],
      timestamp: 3_000
    }
    const turn: ChatTurn = { items: [pruned], startedAt: 1_000 }
    render(<TurnGroup turn={turn} phase="live" />)
    expect(screen.getByText(/已裁剪 1 处工具输出/)).toBeInTheDocument()
  })
})

describe('TurnGroup 零内容组', () => {
  it('没有用户与工作项的已完成空组不渲染，且不影响相邻回合', () => {
    const { container } = render(<><TurnGroup turn={{ items: [] }} phase="done" /><TurnGroup turn={{ user: userMsg('next'), items: [] }} phase="done" /></>)
    expect(screen.getByTestId('msg-next')).toBeInTheDocument()
    expect(container.children).toHaveLength(1)
    expect(screen.queryByText(/用时|出错了/)).not.toBeInTheDocument()
  })
  it('live停止后详情默认收起，半截终答仍常驻且可继续展开过程', () => {
    const partial = { ...assistantMsg('streaming'), content: '保留的半截终答' }
    const turn: ChatTurn = { user: userMsg('u1'), items: [assistantMsg('middle'), partial] }
    const view = render(<TurnGroup turn={turn} phase="live" />)
    expect(screen.getByTestId('msg-middle')).toBeVisible()
    view.rerender(<TurnGroup turn={{ ...turn, items: [turn.items[0], { ...partial, id: 'final' }] }} phase="stopped" />)
    const trigger = screen.getByRole('button', { name: '已停止' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('msg-middle')).not.toBeVisible()
    const answer = screen.getByTestId('msg-final')
    expect(answer).toBeVisible()
    expect(answer.closest('[data-slot="trace-collapsible-content"]')).toBeNull()
    fireEvent.click(trigger)
    expect(screen.getByTestId('msg-middle')).toBeVisible()
    expect(screen.getByTestId('msg-final')).toBe(answer)
  })

  it('done 相位：只渲染用户泡，不挂「用时」空壳（第七轮验收"双用时"回归）', () => {
    const turn: ChatTurn = { user: userMsg('u1'), items: [] }
    render(<TurnGroup turn={turn} phase="done" />)
    expect(screen.getByTestId('msg-u1')).toBeInTheDocument()
    expect(screen.queryByText(/用时/)).not.toBeInTheDocument()
  })

  it('live 相位：乐观消息刚上屏就有唯一流内工作行与码表', () => {
    const turn: ChatTurn = { user: userMsg('u1', Date.now()), items: [] }
    const { container } = render(<TurnGroup turn={turn} phase="live" />)
    const source = container.querySelector('[data-slot="live-working-line-source"]')!
    expect(screen.getAllByText('工作中')).toHaveLength(1)
    expect(source).not.toBeNull()
    expect(source).toContainElement(screen.getByText('工作中'))
    expect(source).toContainElement(screen.getByText(/\d+\.\d 秒/))
    expect(source.closest('[aria-hidden="true"]')).toBeNull()
  })

  it('live 零内容组不渲染空过程容器（工作中→出错了瞬时翻相零高度跳动回归）', () => {
    // 空容器会多吃一个 gap-3：回合底缘比终态「出错了」头条高 12px，贴底
    // 跟随时立马失败会让上方内容整体下沉 —— 断言用户泡与工作行之间无空盒子
    const turn: ChatTurn = { user: userMsg('u1'), items: [] }
    const { container } = render(<TurnGroup turn={turn} phase="live" />)
    const children = Array.from(container.children)
    expect(children).toHaveLength(2)
    expect(children[0].getAttribute('data-message-id')).toBe('u1')
    expect(children[1].getAttribute('data-slot')).toBe('live-working-line-source')
  })

  it.each([
    ['done', '用时'],
    ['stopped', '已停止'],
    ['failed', '出错了'],
  ] as const)('live → %s 时工作行交接给唯一终态头条', (phase, label) => {
    const turn: ChatTurn = { user: userMsg('u1'), items: [] }
    const view = render(<TurnGroup turn={turn} phase="live" />)
    view.rerender(<TurnGroup turn={{ ...turn, items: [assistantMsg('a1')] }} phase={phase} />)
    expect(view.container.querySelector('[data-slot="live-working-line-source"]')).toBeNull()
    expect(screen.queryByText('工作中')).not.toBeInTheDocument()
    expect(screen.getAllByText(new RegExp(label))).toHaveLength(1)
  })
})

describe('TurnGroup 终态头条（用时时长口径）', () => {
  it('墙钟 = user.timestamp → 末条内容消息 timestamp，带秒数（第八轮验收回归）', () => {
    const turn: ChatTurn = {
      user: userMsg('u1', 1_000),
      items: [assistantMsg('a1', 5_100)] // 4100ms → 4.10s
    }
    render(<TurnGroup turn={turn} phase="done" />)
    expect(screen.getByText('用时 4.10 秒')).toBeInTheDocument()
    expect(screen.getByTestId('msg-a1')).toBeInTheDocument()
  })

  it('末段 timestamp 是请求开口径：收尾加该段 durationMs，不倒挂于模型耗时', () => {
    // 实测形态：user@1000，末段开口 8850、自身模型耗时 2520ms ——
    // 只算开口差得 7.85s，比统计行的「10.37s 模型」还短（倒挂）
    const turn: ChatTurn = {
      user: userMsg('u1', 1_000),
      items: [{ ...assistantMsg('a1', 8_850), durationMs: 2_520 }]
    }
    render(<TurnGroup turn={turn} phase="done" />)
    expect(screen.getByText('用时 10.37 秒')).toBeInTheDocument()
    expect(screen.queryByText('用时 7.85 秒')).not.toBeInTheDocument()
  })

  it('末条是纯工具段：收尾取工具卡 endedAt（执行收尾打点）', () => {
    const tool: MessageItem = {
      id: 't1',
      type: 'tool',
      name: 'read',
      toolKind: 'read',
      summary: 'read(big.txt)',
      status: 'ok',
      startedAt: 5_000,
      endedAt: 9_200
    }
    const turn: ChatTurn = { user: userMsg('u1', 1_000), items: [assistantMsg('a1', 4_800), tool] }
    render(<TurnGroup turn={turn} phase="done" />)
    expect(screen.getByText('用时 8.20 秒')).toBeInTheDocument()
  })

  it('无 user 头组（压缩条截断出的续组）用继承的 startedAt 起算 —— 有秒数不裸奔', () => {
    const turn: ChatTurn = { items: [assistantMsg('a1', 5_100)], startedAt: 1_000 }
    render(<TurnGroup turn={turn} phase="done" />)
    expect(screen.getByText('用时 4.10 秒')).toBeInTheDocument()
  })
})

describe('TurnGroup 用时头条下分割线已取消（2026-11-20 定调，推翻决定 18 的常驻线）', () => {
  it('头条后直接进折叠面板，不存在 run-trace-divider', () => {
    // 两条 assistant：末条为终答，前条进过程体 —— 有过程才有折叠机构
    const turn: ChatTurn = { user: userMsg('u1'), items: [assistantMsg('a1', 3_000), assistantMsg('a2', 5_100)] }
    const { container } = render(<TurnGroup turn={turn} phase="done" />)
    expect(container.querySelector('[data-slot=run-trace-divider]')).toBeNull()
  })
})

describe('TurnGroup 终态折叠体条目摘除 scroller item（收起动画卡顿根因回归钉）', () => {
  it('折叠体内工具卡不套 MessageScrollerItem（content-visibility 扰动开合轨道分母）；user/终答顶层包装保留', () => {
    const tool: MessageItem = {
      id: 't1',
      type: 'tool',
      name: 'read',
      toolKind: 'read',
      summary: 'read(a.ts)',
      status: 'ok'
    }
    const turn: ChatTurn = { user: userMsg('u1'), items: [tool, assistantMsg('a1', 5_100)] }
    const { container } = render(<TurnGroup turn={turn} phase="done" />)
    const wrapped = Array.from(container.querySelectorAll('[data-slot=message-scroller-item]'))
    // 收起态折叠体（keepMounted 常驻）里的工具卡不在任何 scroller item 内
    expect(wrapped.some((el) => el.textContent.includes('读取'))).toBe(false)
    // 顶层定位包装不受影响：刻度/scrollToMessage 的目标（user 与终答）
    expect(wrapped.map((el) => el.getAttribute('data-message-id'))).toEqual(['u1', 'a1'])
  })
})

describe('TurnGroup 工具读取记录', () => {
  it.each(['live', 'done'] as const)('%s：成功读取只展示一份路径，不额外挂文件快捷入口', (phase) => {
    const path = 'C:/Users/41631/Desktop/版本.txt'
    const tool: MessageItem = {
      id: 'read-version', type: 'tool', name: 'read', toolKind: 'read',
      summary: `read(${path})`, status: 'ok', resultSummary: '版本B', fileRefs: [{ path }]
    }
    const turn: ChatTurn = { user: userMsg('u1'), items: [tool] }
    render(<TurnGroup turn={turn} phase={phase} sessionId="read-session" />)
    if (phase === 'done') fireEvent.click(screen.getByRole('button', { name: /用时/ }))
    expect(screen.getAllByText(path)).toHaveLength(1)
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /读取/ }))
    expect(screen.getByText('版本B')).toBeVisible()
    expect(tool.fileRefs).toEqual([{ path }])
  })

  it.each(['subagent', 'skill'] as const)('%s 调用绑定了子会话时渲染成子智能体行（技能 fork 同一行）；没绑定的 skill 调用仍是通用卡', (name) => {
    const bound: MessageItem = {
      id: 't-bound', type: 'tool', name, toolKind: 'read', summary: `${name}(x)`, status: 'ok',
      subagent: { childSessionId: 'c1', name: 'skill-1', type: 'skill:review' }
    }
    const plain: MessageItem = { id: 't-plain', type: 'tool', name: 'skill', toolKind: 'read', summary: 'skill(x)', status: 'ok' }
    render(<TurnGroup turn={{ user: userMsg('u1'), items: [bound, plain] }} phase="live" sessionId="s1" />)
    // 标题取任务概要；目录里没有记录的行退回类型名
    expect(screen.getAllByRole('button', { name: '打开子智能体 技能 review 的过程页' })).toHaveLength(1)
    expect(screen.getByText('技能 review')).toBeInTheDocument()
  })

  it('技能 fork 还在跑（skill 调用没返回）：行按目录快照显示任务与运行状态，不是通用卡', () => {
    const running: MessageItem = {
      id: 't-live', type: 'tool', name: 'skill', toolKind: 'read', summary: 'skill(review)', status: 'running',
      subagent: { childSessionId: 'c1', name: 'skill-1', type: 'skill:review' }
    }
    const before = useChatStore.getState()
    useChatStore.setState({ bySession: { s1: { ...emptyBucket(), subagents: [{
      id: 'c1', parentSessionId: 's1', name: 'skill-1', type: 'skill:review', description: '分叉审查', status: 'running',
      depth: 1, fork: false, background: false, activations: 1, createdAt: 1, startedAt: 1, parentCallId: 't-live'
    }] } } })
    try {
      render(<TurnGroup turn={{ user: userMsg('u1'), items: [running] }} phase="live" sessionId="s1" />)
      expect(screen.getByRole('button', { name: '打开子智能体 分叉审查 的过程页' })).toBeInTheDocument()
      expect(screen.getByText('技能 review')).toBeInTheDocument()
      expect(screen.getByText('分叉审查')).toBeInTheDocument()
      expect(screen.getByText('第 1 轮')).toBeInTheDocument()
    } finally {
      useChatStore.setState(before, true)
    }
  })
})

describe('TurnGroup 审批痕迹收进工具行', () => {
  it.each(['live', 'done'] as const)('%s：相同命令按 callId 归属，不重复占行', (phase) => {
    const turn: ChatTurn = {
      user: userMsg('u1'),
      items: [
        { id: 't1', type: 'tool', name: 'powershell', toolKind: 'exec', summary: 'powershell(Get-ComputerInfo)', status: 'ok' },
        { id: 'r2', callId: 't2', type: 'approval', toolName: 'powershell', toolKind: 'exec', summary: 'powershell(Get-ComputerInfo)', status: 'approved' },
        { id: 't2', type: 'tool', name: 'powershell', toolKind: 'exec', summary: 'powershell(Get-ComputerInfo)', status: 'ok' }
      ]
    }
    const { container } = render(<TurnGroup turn={turn} phase={phase} />)
    if (phase === 'done') fireEvent.click(screen.getByRole('button', { name: /用时/ }))
    const lines = Array.from(container.querySelectorAll('[data-slot="trace-line"]')).filter((line) => line.textContent.includes('Get-ComputerInfo'))
    expect(lines).toHaveLength(2)
    expect(lines[0].querySelector('[aria-label="已允许"]')).toBeNull()
    expect(lines[1].querySelector('[aria-label="已允许"]')).not.toBeNull()
    expect(screen.getAllByText('Get-ComputerInfo')).toHaveLength(2)
    expect(screen.queryByText('已允许')).not.toBeInTheDocument()
    expect(turn.items).toHaveLength(3)
  })

  it.each(['denied', 'cancelled'] as const)('%s 的裁决保留在对应工具行，不伪装成允许', (status) => {
    const turn: ChatTurn = { items: [
      { id: 'r1', callId: 't1', type: 'approval', toolName: 'write', toolKind: 'write', summary: 'write(a.ts)', status },
      { id: 't1', type: 'tool', name: 'write', toolKind: 'write', summary: 'write(a.ts)', status: 'error' }
    ] }
    render(<TurnGroup turn={turn} phase="live" />)
    expect(screen.getByRole('img', { name: status === 'denied' ? '已拒绝' : '已取消' })).toBeVisible()
    expect(screen.queryByRole('img', { name: '已允许' })).not.toBeInTheDocument()
    expect(screen.getByText('执行失败')).toBeVisible()
    expect(screen.queryByText('已写入')).not.toBeInTheDocument()
  })

  it('旧事件或缺卡保留独立审批行，不按相同摘要猜归属', () => {
    const turn: ChatTurn = { items: [
      { id: 'r1', type: 'approval', toolName: 'write', toolKind: 'write', summary: 'write(a.ts)', status: 'approved' },
      { id: 'r2', callId: 'missing', type: 'approval', toolName: 'write', toolKind: 'write', summary: 'write(a.ts)', status: 'cancelled' },
      { id: 't1', type: 'tool', name: 'write', toolKind: 'write', summary: 'write(a.ts)', status: 'ok' }
    ] }
    const { container } = render(<TurnGroup turn={turn} phase="live" />)
    expect(Array.from(container.querySelectorAll('[data-slot="trace-line"]')).filter((line) => line.textContent.includes('a.ts'))).toHaveLength(3)
    expect(screen.getAllByText('审批')).toHaveLength(2)
    expect(screen.getByText('已允许')).toBeVisible()
    expect(screen.getByText('已取消')).toBeVisible()
  })
})

describe('TurnGroup 封段正文衔接（计划/正文衔接连续性修复）', () => {
  it('工具封段（占位翻 placeholder 归过程 + 新占位另起）前后正文行同一 DOM 节点', () => {
    const poem = '先出的一段长正文'.repeat(4)
    const before: ChatTurn = {
      user: userMsg('u1'),
      items: [{ ...assistantMsg('p1'), placeholder: true, content: poem }]
    }
    const view = render(<TurnGroup turn={before} phase="live" />)
    const el1 = screen.getByText(poem)
    // 封段后的真实形态：旧段 id 不变翻 placeholder、工具卡随其后、新占位尾部另起
    view.rerender(<TurnGroup turn={{
      user: before.user,
      items: [
        { ...assistantMsg('p1'), placeholder: false, content: poem },
        { id: 'c1', type: 'tool', name: 'read', toolKind: 'read', summary: 'read(a)', status: 'running' },
        { ...assistantMsg('p2'), placeholder: true, content: '' }
      ]
    }} phase="live" />)
    // 同 key（seg-0）同父同位置：React 复用同一节点 —— 选区/渐显状态不丢
    expect(screen.getByText(poem)).toBe(el1)
    expect(el1.isConnected).toBe(true)
    expect(screen.getByTestId('msg-p2')).toBeInTheDocument()
  })
})

describe('合成回合的边界条目与常驻子智能体卡片（子会话座）', () => {
  const origin: SubagentTurnOrigin = {
    kind: 'subagent',
    names: ['reviewer'],
    status: 'completed',
    summary: '已核对改动并确认无异常。'
  }
  /** 宿主消息留成的隐藏用户条目：只切分回合，不出气泡 */
  const boundary: ChatMessage = { id: 'turn-s', turnId: 'turn-s', role: 'user', content: '[cogent:subagent] reviewer 已完成', timestamp: 3_000, hidden: true, origin }
  const history = (): ChatTurn[] => groupTurns([
    userMsg('u1', 1_000), assistantMsg('a1', 2_000), boundary, { ...assistantMsg('a2', 4_000), origin }
  ])
  it('分组：边界条目另起一回合；终态不出用户泡，顶部显示交付通知头并可点开过程页', () => {
    const turns = history()
    expect(turns.map((turn) => turn.user?.id)).toEqual(['u1', 'turn-s'])
    useWorkspaceStore.setState({ activeScopeId: 's1', scopes: { s1: { ...EMPTY_WORKSPACE } } })
    useChatStore.setState({
      bySession: {
        s1: {
          ...emptyBucket(),
          subagents: [{
            id: 'c-rev', parentSessionId: 's1', name: 'reviewer', type: 'explore', color: 'purple',
            description: '代码审查', status: 'interrupted', depth: 1, fork: false, background: true, activations: 2, createdAt: 1_000
          }]
        }
      }
    })
    render(<TurnGroup turn={turns[1]} phase="done" sessionId="s1" />)
    expect(screen.queryByTestId('msg-turn-s')).toBeNull()
    expect(screen.getByTestId('msg-a2')).toBeInTheDocument()
    const block = document.querySelector<HTMLElement>('[data-subagent-turn]')
    expect(block).not.toBeNull()
    expect(block?.dataset.subagentColor).toBe('purple')
    expect(block?.className).toContain('bg-purple-500/[0.03]')
    expect(block?.className).toContain('-mx-4')
    expect(block?.className).toContain('px-4')
    expect(block?.className).toContain('py-3.5')
    const header = document.querySelector<HTMLElement>('[data-subagent-delivery]')
    expect(header).not.toBeNull()
    expect(header?.className).not.toContain('border ')
    // 常态透明（没有裸的 bg-* 类），悬停与键盘聚焦用身份色深一档，不压中性灰
    expect(header?.className.split(/\s+/).some((name) => name.startsWith('bg-'))).toBe(false)
    expect(header?.className).toContain('hover:bg-purple-500/[0.06]')
    expect(header?.className).toContain('focus-visible:bg-purple-500/[0.06]')
    expect(header?.className).not.toContain('hover:bg-foreground')
    // 一行：标题是任务概要，结果预览不再占一行；模型面的名字（reviewer）不上界面
    expect(header?.textContent).toContain('代码审查')
    expect(header?.textContent).not.toContain('reviewer')
    expect(header?.textContent).not.toContain('已核对改动并确认无异常。')
    expect(header?.querySelectorAll('div.flex-col')).toHaveLength(0)
    // 快照优先：即使子会话后来被重新激活并中止，当年完成交付的头仍保持已完成，且不附带当前时钟 HH:mm
    expect(header?.textContent).toContain('已完成')
    expect(header?.textContent).not.toMatch(/\d{2}:\d{2}/)
    expect(screen.getAllByText(/^用时/)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '打开子智能体 代码审查 的过程页' }))
    expect(useWorkspaceStore.getState().scopes.s1.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: 's1', subagentId: 'c-rev', title: '代码审查' })
  })

  it('合批或途中合流的多个子智能体：通知头叠加展示全部任务标题与各自颜色脸谱', () => {
    const mergedOrigin: SubagentTurnOrigin = {
      kind: 'subagent',
      names: ['explore-a', 'explore-b'],
      status: 'completed',
      summary: '前端结论；后端结论'
    }
    const mergedBoundary: ChatMessage = {
      id: 'turn-merged',
      turnId: 'turn-merged',
      role: 'user',
      content: '[cogent:subagent] merged',
      timestamp: 3_000,
      hidden: true,
      origin: mergedOrigin
    }
    useWorkspaceStore.setState({ activeScopeId: 's1', scopes: { s1: { ...EMPTY_WORKSPACE } } })
    useChatStore.setState({
      bySession: {
        s1: {
          ...emptyBucket(),
          subagents: [
            { id: 'ca', parentSessionId: 's1', name: 'explore-a', type: 'explore', color: 'green', description: '前端', status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1_000 },
            { id: 'cb', parentSessionId: 's1', name: 'explore-b', type: 'explore', color: 'pink', description: '后端', status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1_000 }
          ]
        }
      }
    })
    render(<TurnGroup turn={{ user: mergedBoundary, items: [{ ...assistantMsg('a-merged', 4_000), origin: mergedOrigin }] }} phase="done" sessionId="s1" />)
    const header = document.querySelector<HTMLElement>('[data-subagent-delivery]')!
    expect(header.textContent).toContain('前端、后端')
    expect(header.textContent).not.toContain('explore-a')
    expect(header.textContent).not.toContain('前端结论；后端结论')
    expect(header.querySelectorAll('[data-agent-face]')).toHaveLength(2)
  })

  it('达轮数上限的交付：状态短标带「达」字，悬停说明由 lib/subagents 的 subagentStatusHint 给', () => {
    useChatStore.setState({ bySession: {} })
    const capped: ChatTurn = {
      user: { ...boundary, origin: { ...origin, status: 'max_turns', summary: '' } },
      items: [{ ...assistantMsg('a2', 4_000), origin: { ...origin, status: 'max_turns', summary: '' } }]
    }
    render(<TurnGroup turn={capped} phase="done" sessionId="s1" />)
    const header = document.querySelector<HTMLElement>('[data-subagent-delivery]')!
    expect(header.textContent).toContain('达轮数上限')
  })

  it('直播期：同样呈现交付通知头（目录未到时标题退回模型面的名字），回答照常直播', () => {
    const turns = history()
    useChatStore.setState({ bySession: {} })
    render(<TurnGroup turn={turns[1]} phase="live" sessionId="s1" />)
    expect(screen.queryByTestId('msg-turn-s')).toBeNull()
    expect(document.querySelector('[data-subagent-delivery]')?.textContent).toContain('reviewer')
    expect(document.querySelector('[data-subagent-delivery]')?.textContent).not.toContain('已核对改动并确认无异常。')
    expect(screen.getByTestId('msg-a2')).toBeInTheDocument()
  })

  it('终态回合启动的 subagent / skill 调用外移为常驻摘要卡，不再藏进折叠的 RunTrace', () => {
    useWorkspaceStore.setState({ activeScopeId: 's1', scopes: { s1: { ...EMPTY_WORKSPACE } } })
    useChatStore.setState({
      bySession: {
        s1: {
          ...emptyBucket(),
          subagents: [
            { id: 'c1', parentSessionId: 's1', name: 'scout-1', type: 'explore', description: '找入口', status: 'running', depth: 1, fork: false, background: true, activations: 1, createdAt: 1_000, startedAt: 1_500 },
            { id: 'c2', parentSessionId: 's1', name: 'skill-1', type: 'skill:review', skill: 'review', description: '分叉审查', status: 'completed', depth: 1, fork: false, background: false, activations: 1, createdAt: 1_000, startedAt: 2_000, endedAt: 17_990 }
          ]
        }
      }
    })
    const turn: ChatTurn = {
      user: userMsg('u-launch', 1_000),
      items: [
        { id: 't-read', type: 'tool', name: 'read', toolKind: 'read', summary: 'read(a.ts)', status: 'ok', startedAt: 1_100, endedAt: 1_200 },
        { id: 't-sub', type: 'tool', name: 'subagent', toolKind: 'read', summary: 'subagent(scout)', status: 'ok', startedAt: 1_500, endedAt: 1_600, subagent: { childSessionId: 'c1', name: 'scout-1', type: 'explore' } },
        { id: 't-skill', type: 'tool', name: 'skill', toolKind: 'read', summary: 'skill(review)', status: 'ok', startedAt: 2_000, endedAt: 17_990, subagent: { childSessionId: 'c2', name: 'skill-1', type: 'skill:review' } },
        { ...assistantMsg('a-final', 18_000), content: '已派出两个子智能体。' }
      ]
    }
    render(<TurnGroup turn={turn} phase="done" sessionId="s1" />)
    const card = document.querySelector<HTMLElement>('[data-subagent-launch-card]')
    expect(card).not.toBeNull()
    expect(card?.className).not.toContain('border')
    expect(card?.textContent).toContain('2 个子智能体')
    expect(card?.textContent).toContain('1 个运行中')
    // 常规 read 仍在 RunTrace 折叠体里，subagent 不在 RunTrace 内重复出现
    const trace = document.querySelector<HTMLElement>('[data-slot="trace-collapsible-content"]')
    expect(trace?.textContent).toContain('a.ts')
    expect(within(trace!).queryByRole('button', { name: /打开子智能体/ })).toBeNull()
    // 展开摘要卡后子行用时精度与卡头一致（15.99 秒，不进位成 16 秒），并可直接点开过程页（标签标题取任务概要）
    fireEvent.click(within(card!).getByRole('button', { name: /2 个子智能体/ }))
    expect(within(card!).getByText('已完成 · 用时 15.99 秒')).toBeTruthy()
    fireEvent.click(within(card!).getByRole('button', { name: '打开子智能体 找入口 的过程页' }))
    expect(useWorkspaceStore.getState().scopes.s1.tabs[0]).toMatchObject({ kind: 'subagent', sessionId: 's1', subagentId: 'c1', title: '找入口' })
  })

  it('摘要卡的总用时过一分钟只到整秒（「1 分 10.25 秒」回归），单个子智能体时副标题以任务概要开头', () => {
    useChatStore.setState({
      bySession: {
        s1: {
          ...emptyBucket(),
          subagents: [
            { id: 'c1', parentSessionId: 's1', name: 'env-recon', type: 'explore', description: '环境侦察', status: 'completed', depth: 1, fork: false, background: true, activations: 1, createdAt: 1_000, startedAt: 1_000, endedAt: 20_000 },
            { id: 'c2', parentSessionId: 's1', name: 'cogent-state', type: 'general', description: '梳理状态', status: 'max_turns', depth: 1, fork: false, background: true, activations: 1, createdAt: 1_000, startedAt: 5_000, endedAt: 71_250 }
          ]
        }
      }
    })
    const call = (id: string, childSessionId: string, name: string, type: string): ToolItem => ({
      id, type: 'tool', name: 'subagent', toolKind: 'read', summary: `subagent(${name})`, status: 'ok', startedAt: 1_500, endedAt: 1_600,
      subagent: { childSessionId, name, type }
    })
    const turn: ChatTurn = {
      user: userMsg('u-launch', 1_000),
      items: [call('t-a', 'c1', 'env-recon', 'explore'), call('t-b', 'c2', 'cogent-state', 'general'), assistantMsg('a-final', 72_000)]
    }
    const view = render(<TurnGroup turn={turn} phase="done" sessionId="s1" />)
    const card = view.container.querySelector<HTMLElement>('[data-subagent-launch-card]')!
    expect(card.textContent).toContain('1 分 10 秒')
    expect(card.textContent).not.toContain('10.25')
    expect(card.textContent).toContain('1 个达轮数上限')
    view.unmount()

    const single: ChatTurn = { user: userMsg('u-launch', 1_000), items: [call('t-a', 'c1', 'env-recon', 'explore')] }
    const singleView = render(<TurnGroup turn={single} phase="done" sessionId="s1" />)
    expect(singleView.container.querySelector('[data-subagent-launch-card]')?.textContent).toContain('环境侦察')
  })

  it('零产出的合成回合在终态不渲染空壳', () => {
    render(<TurnGroup turn={{ user: boundary, items: [] }} phase="done" />)
    expect(screen.queryByTestId('msg-turn-s')).toBeNull()
    expect(document.querySelector('[data-subagent-delivery]')).toBeNull()
    expect(screen.queryByText(/用时/)).toBeNull()
  })

  it('历史重载（无隐藏边界条目）：首项携带 origin 仍单独成组，且前面若手动压缩过也不误并进上一回合', () => {
    const toolStart: ToolItem = {
      id: 't1', type: 'tool', name: 'read', toolKind: 'read', summary: 'read(a.ts)', status: 'ok', startedAt: 4_500, endedAt: 4_800, origin
    }
    const turns = groupTurns([
      userMsg('u1', 1_000),
      assistantMsg('a1', 2_000),
      compactionBar('bar1', 3_000),
      toolStart,
      assistantMsg('a2', 5_000)
    ])
    expect(turns).toHaveLength(3)
    expect(turns[0].user?.id).toBe('u1')
    expect(turns[0].items.map((item) => item.id)).toEqual(['a1'])
    expect(turns[1].items.map((item) => item.id)).toEqual(['bar1'])
    expect(turns[2].startedAt).toBe(4_500)
    expect(turns[2].items.map((item) => item.id)).toEqual(['t1', 'a2'])
  })
})
