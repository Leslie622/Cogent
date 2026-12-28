/**
 * 用量页的控件接线：分段控件走 shadcn Tabs、筛选只列已配置 key 的供应商/模型、
 * 下拉显示中文「全部」标签、CSV 导出已移除；热力图有月份刻度与悬停浮卡。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ModelSummary, UsageSessionsResult, UsageSummaryResult } from '@/env.d'
import { UsageSection } from '@/features/settings/usage/UsageSection'
import { useEngineStore } from '@/stores/engine'
import { useProjectStore } from '@/stores/project'

const bridge = window.cogent
const engineBefore = useEngineStore.getState()
const projectBefore = useProjectStore.getState()

const model = (provider: string, id: string, name: string): ModelSummary => ({
  id,
  name,
  provider,
  reasoning: false,
  thinkingLevels: ['off'],
  contextWindow: 100_000,
  maxTokens: 8_000
})

const summary: UsageSummaryResult = {
  from: 0,
  to: 1,
  bucket: 'day',
  totals: {
    requests: 0, failures: 0, stopped: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    tokens: 0, cost: 0, unpriced: 0, timed: 0, ttftSum: 0, speed: null
  },
  buckets: [],
  series: [],
  models: [],
  days: [],
  pending: 0
}

it('范围选择第一次点日期不关闭，第二次点完才关', async () => {
  const user = userEvent.setup()
  render(<UsageSection />)
  await waitFor(() => expect(window.cogent.engineRequest).toHaveBeenCalledWith('usage.summary', expect.anything()))
  await user.click(screen.getByRole('tab', { name: '自定义' }))
  await waitFor(() => expect(document.querySelector('[data-day]')).not.toBeNull())
  const days = [...document.querySelectorAll<HTMLElement>('[data-day]:not([data-outside]) button')]
  expect(days.length).toBeGreaterThan(2)
  await user.click(days[0])
  expect(document.querySelector('[data-day]')).not.toBeNull()
  await user.click(days[1])
  await waitFor(() => expect(document.querySelector('[data-day]')).toBeNull())
})

it('排名行按总量排序后取色，与图表系列一致，hover 用项目标准底色', async () => {
  const t0 = new Date(2026, 11, 7, 10).getTime()
  const bucket = (t: number, tokens: number): UsageSummaryResult['buckets'][number] => ({
    t, requests: 1, failures: 0, stopped: 0, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0,
    tokens, cost: 0, unpriced: 0, timed: 0, ttftSum: 0, speed: null
  })
  const colored: UsageSummaryResult = {
    ...summary,
    from: t0,
    to: t0 + 3_600_000,
    bucket: 'hour',
    totals: { ...summary.totals, requests: 2, input: 110, tokens: 110 },
    buckets: [bucket(t0, 10), bucket(t0 + 3_600_000, 100)],
    series: [
      { key: 'model:small', label: 'small', kind: 'model', points: [{ t: t0, tokens: 10, cost: 0, requests: 1 }] },
      { key: 'model:large', label: 'large', kind: 'model', points: [{ t: t0 + 3_600_000, tokens: 100, cost: 0, requests: 1 }] }
    ]
  }
  window.cogent = {
    ...bridge,
    engineRequest: vi.fn((method: string) => Promise.resolve(method === 'usage.summary' ? colored : { sessions: [], pending: 0 })) as unknown as typeof window.cogent.engineRequest
  }
  render(<UsageSection />)
  const label = await screen.findByText('large')
  const row = label.parentElement?.parentElement
  expect(row).not.toBeNull()
  const dot = row?.querySelector('span')
  expect(dot?.getAttribute('style')).toContain('var(--chart-1)')
  expect(row).toHaveClass('hover:bg-muted')
})

beforeEach(() => {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('min-width: 960px'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn()
  }))
  useEngineStore.setState({
    models: [model('anthropic', 'claude-sonnet', 'Claude Sonnet'), model('openai', 'gpt-5', 'GPT-5')],
    keyConfigured: { anthropic: true, openai: false },
    customProviders: []
  })
  useProjectStore.setState({ projects: [] })
  window.cogent = {
    ...bridge,
    engineRequest: vi.fn((method: string) => {
      if (method === 'usage.summary') return Promise.resolve(summary)
      if (method === 'usage.sessions') return Promise.resolve({ sessions: [], pending: 0 })
      return Promise.resolve({})
    }) as unknown as typeof window.cogent.engineRequest
  }
})

afterEach(() => {
  window.cogent = bridge
  useEngineStore.setState(engineBefore)
  useProjectStore.setState(projectBefore)
  cleanup()
})

it('分段控件用 Tabs，筛选只列已配置的供应商与模型，且不再有导出按钮', async () => {
  const user = userEvent.setup()
  render(<UsageSection />)
  await waitFor(() => expect(window.cogent.engineRequest).toHaveBeenCalledWith('usage.summary', expect.anything()))

  expect(screen.queryByRole('button', { name: /导出/ })).not.toBeInTheDocument()
  expect(screen.queryByText(/主对话、压缩摘要/)).not.toBeInTheDocument()
  expect(screen.queryByText(/前 7 个系列/)).not.toBeInTheDocument()
  expect(screen.queryByText(/条长 =/)).not.toBeInTheDocument()
  expect(screen.queryByText('按模型')).not.toBeInTheDocument()
  expect(screen.queryByRole('tab', { name: '缓存命中率' })).not.toBeInTheDocument()
  expect(screen.getByRole('tab', { name: '统计' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByRole('tab', { name: '今天' })).toHaveAttribute('aria-selected', 'true')

  const custom = screen.getByRole('tab', { name: '自定义' })
  await user.click(custom)
  expect(custom).toHaveAttribute('aria-selected', 'true')
  await waitFor(() => expect(document.querySelector('[data-day]')).not.toBeNull())
  expect(screen.getAllByRole('combobox')).toHaveLength(3)
  expect(screen.getAllByText(/\d{4}年\d{1,2}月/)).toHaveLength(2)
  expect(screen.queryByText(/January|February|March|April|May|June|July|August|September|October|November|December/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '昨天' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '最近 7 天' })).not.toBeInTheDocument()
  await user.click(custom)
  await waitFor(() => expect(document.querySelector('[data-day]')).toBeNull())
  expect(screen.getByRole('tab', { name: '今天' })).toHaveAttribute('aria-selected', 'true')

  const provider = screen.getByRole('combobox', { name: '供应商' })
  expect(provider).toHaveTextContent('全部供应商')
  // 「全部」是范围不是厂商：触发器与选项都不挂图标，只有具体供应商带品牌标。
  expect(provider.querySelector('[data-slot="select-value"] svg')).toBeNull()
  await user.click(provider)
  await waitFor(() => expect(provider).toHaveAttribute('aria-expanded', 'true'))
  const providers = within(await screen.findByRole('listbox'))
  expect(providers.getByRole('option', { name: '全部供应商' })).toBeVisible()
  expect(providers.getByRole('option', { name: '全部供应商' }).querySelector('svg:not(.lucide-check)')).toBeNull()
  expect(providers.getByRole('option', { name: 'Anthropic' }).querySelector('svg:not(.lucide-check)')).not.toBeNull()
  expect(providers.getByRole('option', { name: 'Anthropic' })).toBeVisible()
  expect(providers.queryByRole('option', { name: 'OpenAI' })).not.toBeInTheDocument()
  await user.keyboard('{Escape}')

  const modelSelect = screen.getByRole('combobox', { name: '模型' })
  expect(modelSelect).toHaveTextContent('全部模型')
  expect(modelSelect.querySelector('[data-slot="select-value"] svg')).toBeNull()
  await user.click(modelSelect)
  await waitFor(() => expect(modelSelect).toHaveAttribute('aria-expanded', 'true'))
  const models = within(await screen.findByRole('listbox'))
  expect(models.getAllByRole('option')).toHaveLength(2)
  expect(models.getByRole('option', { name: 'Claude Sonnet' })).toBeVisible()
  // 模型选项带所属供应商品牌标；「全部模型」不带。
  expect(models.getByRole('option', { name: '全部模型' }).querySelector('svg:not(.lucide-check)')).toBeNull()
  expect(models.getByRole('option', { name: 'Claude Sonnet' }).querySelector('svg:not(.lucide-check)')).not.toBeNull()
})

it('会话页切换仍走 Tabs，热力图有月份/星期刻度并可悬停查看当天明细', async () => {
  const user = userEvent.setup()
  render(<UsageSection />)
  await waitFor(() => expect(window.cogent.engineRequest).toHaveBeenCalledWith('usage.summary', expect.anything()))

  expect(screen.getByText('使用热力图')).toBeVisible()
  expect(screen.getAllByText('周一').length).toBeGreaterThan(0)
  expect(screen.getAllByText(/月$/).length).toBeGreaterThan(0)

  const cell = screen.getAllByLabelText(/token/)[0]
  fireEvent.mouseEnter(cell)
  expect(await screen.findByText(/\d+年\d+月\d+日 周/)).toBeVisible()

  await user.click(screen.getByRole('tab', { name: '会话' }))
  expect(screen.getByRole('tab', { name: '会话' })).toHaveAttribute('aria-selected', 'true')
  await waitFor(() => expect(window.cogent.engineRequest).toHaveBeenCalledWith('usage.sessions', expect.anything()))
  expect(await screen.findByText('当前范围没有会话')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '查看全部会话' }))
  await waitFor(() => expect(screen.getByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true'))
})

it('会话看板展示 KPI、项目/模型点击筛选、按时段、最耗会话、形态、Skills、Tool 与最近会话搜索', async () => {
  const user = userEvent.setup()
  const now = Date.now()
  const hours = Array.from({ length: 7 }, () => new Array<number>(24).fill(0))
  hours[0][14] = 3_600_000
  const sessionA = {
    sessionId: 's1',
    title: '改进用量统计界面',
    projectId: 'p1',
    projectName: 'Cogent',
    provider: 'anthropic',
    model: 'claude-sonnet',
    servedModel: 'claude-sonnet-4-5',
    thinkingLevel: 'high',
    lastTs: now - 30_000,
    activeMs: 7_200_000,
    prompts: 6,
    replies: 12,
    toolCalls: 30,
    requests: 12,
    input: 200_000,
    output: 50_000,
    cacheRead: 2_000_000,
    cacheWrite: 50_000,
    tokens: 2_300_000,
    cost: 0.693,
    unpriced: 0,
    peak: 76,
    window: 200_000,
    series: [{ t: now - 60_000, tokens: 100_000 }, { t: now - 30_000, tokens: 200_000 }]
  }
  const sessionB = {
    sessionId: 's2',
    title: '排查测试问题',
    projectId: 'p2',
    projectName: 'UKey',
    provider: 'anthropic',
    model: 'claude-haiku',
    lastTs: now - 3600_000,
    activeMs: 1_200_000,
    prompts: 3,
    replies: 5,
    toolCalls: 6,
    requests: 5,
    input: 60_000,
    output: 20_000,
    cacheRead: 200_000,
    cacheWrite: 0,
    tokens: 280_000,
    cost: 0.08,
    unpriced: 0,
    peak: 32,
    window: 200_000,
    series: [{ t: now - 3600_000, tokens: 280_000 }]
  }
  const populated: UsageSessionsResult = {
    pending: 0,
    sessions: [sessionA, sessionB],
    overview: {
      count: 2,
      medianTokens: 280_000,
      p90Tokens: 2_300_000,
      totals: {
        requests: 17,
        input: 260_000,
        output: 70_000,
        cacheRead: 2_200_000,
        cacheWrite: 50_000,
        tokens: 2_580_000,
        cost: 0.773,
        unpriced: 0,
        activeMs: 8_400_000,
        activeDays: 1
      },
      days: [],
      hours,
      projects: [
        { key: 'id:p1', label: 'Cogent', filterValue: 'p1', tokens: 2_300_000, cost: 0.693, unpriced: 0 },
        { key: 'id:p2', label: 'UKey', filterValue: 'p2', tokens: 280_000, cost: 0.08, unpriced: 0 }
      ],
      models: [
        { key: 'claude-sonnet', label: 'claude-sonnet', filterValue: 'claude-sonnet', tokens: 2_300_000, cost: 0.693, unpriced: 0 },
        { key: 'claude-haiku', label: 'claude-haiku', filterValue: 'claude-haiku', tokens: 280_000, cost: 0.08, unpriced: 0 }
      ],
      top: {
        tokens: [sessionA, sessionB],
        cost: [sessionA, sessionB],
        active: [sessionA, sessionB]
      },
      shape: {
        messages: { edges: [1, 6, 16, 31, 61, 121], counts: [0, 1, 1, 0, 0, 0], total: 2 },
        minutes: { edges: [1, 6, 16, 31, 61, 121], counts: [0, 0, 1, 0, 0, 1], total: 2 },
        autonomy: { edges: [0, 1, 3, 6, 11, 21], counts: [0, 1, 1, 0, 0, 0], total: 2 }
      },
      tools: {
        calls: 36,
        sessions: 2,
        top: [
          { name: 'Bash', category: 'Bash', calls: 30, sessions: 2 },
          { name: 'Read', category: 'Read', calls: 6, sessions: 1 }
        ],
        categories: [
          { name: 'Bash', category: 'Bash', calls: 30, sessions: 2 },
          { name: 'Read', category: 'Read', calls: 6, sessions: 1 }
        ],
        weeks: []
      },
      skills: {
        calls: 2,
        count: 1,
        top: [
          { name: 'pdf-tools', calls: 2, sessions: 1, last: '2026-12-07', projects: [{ key: 'id:p1', name: 'Cogent', calls: 2 }] }
        ]
      }
    }
  }
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'Cogent', cwds: ['/cogent'], createdAt: 1 }, { id: 'p2', name: 'UKey', cwds: ['/ukey'], createdAt: 2 }] })
  const engineRequest = vi.fn((method: string) => {
    if (method === 'usage.summary') return Promise.resolve(summary)
    if (method === 'usage.sessions') return Promise.resolve(populated)
    if (method === 'session.context') return Promise.reject(new Error('not stubbed'))
    return Promise.resolve({})
  })
  window.cogent = {
    ...bridge,
    onEngineEvent: () => () => {},
    engineRequest: engineRequest as unknown as typeof window.cogent.engineRequest
  }

  render(<UsageSection />)
  await user.click(screen.getByRole('tab', { name: '会话' }))

  expect(await screen.findByText('中位 280K · p90 2.3M')).toBeVisible()
  expect(screen.getByText('最忙：周一 14:00')).toBeVisible()
  expect(screen.getByText('36 次调用 · 2 个会话')).toBeVisible()
  expect(screen.getByText('pdf-tools')).toBeVisible()
  expect(screen.getByText('Cogent · claude-sonnet → claude-sonnet-4-5 · high · 刚刚')).toBeVisible()

  // 点击项目条联动顶部项目筛选
  const projectCard = screen.getByText('项目', { selector: 'span' }).closest('section')!
  await user.click(within(projectCard).getByRole('button', { name: /Cogent.*2\.3M/ }))
  await waitFor(() =>
    expect(engineRequest).toHaveBeenCalledWith('usage.sessions', expect.objectContaining({ filters: { projectId: 'p1' } }))
  )

  // 点击模型条联动筛选
  const modelCard = screen.getByText('模型', { selector: 'span' }).closest('section')!
  await user.click(within(modelCard).getByRole('button', { name: /claude-sonnet.*2\.3M/ }))
  await waitFor(() =>
    expect(engineRequest).toHaveBeenCalledWith('usage.sessions', expect.objectContaining({ filters: { projectId: 'p1', model: 'claude-sonnet' } }))
  )

  // 切换最耗会话与会话形态 Tab
  await user.click(screen.getByRole('tab', { name: '活跃' }))
  await user.click(screen.getByRole('tab', { name: '工具调用' }))
  expect(screen.getByText(/每发一条提示，Agent 自己调用工具/)).toBeVisible()

  // 搜索会话过滤最近会话列表（最耗会话保留 1 条，最近会话列表里只剩 UKey）
  const searchInput = screen.getByPlaceholderText('搜索会话')
  await user.type(searchInput, 'UKey')
  expect(screen.getAllByText('排查测试问题').length).toBeGreaterThanOrEqual(1)
  expect(screen.getAllByText('改进用量统计界面')).toHaveLength(1)

  // 点击会话行打开上下文窗口弹窗
  const recentRow = screen.getAllByRole('button', { name: /排查测试问题/ }).at(-1)!
  await user.click(recentRow)
  await waitFor(() =>
    expect(engineRequest).toHaveBeenCalledWith('session.context', { sessionId: 's2' })
  )
})

it('趋势排行按所选指标格式化（费用/请求/Token），刷新按钮只发一次请求且忽略过期慢响应，sparkline 语法正确', async () => {
  const user = userEvent.setup()
  const t0 = new Date(2026, 11, 7, 10).getTime()
  const makeSummary = (label: string, tokens: number, cost: number, requests: number): UsageSummaryResult => ({
    ...summary,
    from: t0,
    to: t0 + 3_600_000,
    bucket: 'hour',
    totals: { ...summary.totals, requests, input: tokens, tokens, cost },
    buckets: [{ t: t0, requests, failures: 0, stopped: 0, input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, tokens, cost, unpriced: 0, timed: 0, ttftSum: 0, speed: null }],
    series: [{ key: `model:${label}`, label, kind: 'model', points: [{ t: t0, tokens, cost, requests }] }]
  })
  let summaryCalls = 0
  let resolveSlow!: (value: UsageSummaryResult) => void
  const engineRequest = vi.fn((method: string) => {
    if (method === 'usage.summary') {
      summaryCalls++
      if (summaryCalls === 1) return Promise.resolve(makeSummary('primary-model', 1200, 1.25, 7))
      if (summaryCalls === 2) return new Promise<UsageSummaryResult>((resolve) => { resolveSlow = resolve })
      return Promise.resolve(makeSummary('fresh-model', 2400, 2.5, 9))
    }
    if (method === 'usage.sessions') {
      return Promise.resolve({
        pending: 0,
        sessions: [{
          sessionId: 'sp1', title: 'spark会话', tokens: 100, cost: 0.1, requests: 2, peak: 50, window: 1000,
          series: [{ t: t0, tokens: 50 }, { t: t0 + 1000, tokens: 100 }]
        }]
      })
    }
    return Promise.resolve({})
  })
  window.cogent = { ...bridge, onEngineEvent: () => () => {}, engineRequest: engineRequest as unknown as typeof window.cogent.engineRequest }

  render(<UsageSection />)
  expect(await screen.findByText('primary-model')).toBeVisible()
  const metricTabs = within(screen.getByRole('tablist', { name: '趋势指标' }))
  const rankRow = () => within(screen.getByText('primary-model').parentElement!)
  await user.click(metricTabs.getByRole('tab', { name: '费用' }))
  await waitFor(() => expect(rankRow().getByText('$1.25')).toBeVisible())
  await user.click(metricTabs.getByRole('tab', { name: '请求' }))
  await waitFor(() => expect(rankRow().getByText('7')).toBeVisible())

  const beforeRefresh = summaryCalls
  await user.click(screen.getByRole('button', { name: '刷新' }))
  await waitFor(() => expect(summaryCalls).toBe(beforeRefresh + 1))
  // 再点一次刷新，让更早的慢请求晚到时不得覆盖新结果
  await user.click(screen.getByRole('button', { name: '刷新' }))
  expect(await screen.findByText('fresh-model')).toBeVisible()
  resolveSlow(makeSummary('stale-model', 1, 0.01, 1))
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(screen.queryByText('stale-model')).not.toBeInTheDocument()
  expect(screen.getByText('fresh-model')).toBeVisible()

  await user.click(screen.getByRole('tab', { name: '会话' }))
  await screen.findByText('spark会话')
  const polyline = document.querySelector('polyline')
  expect(polyline?.getAttribute('points')).not.toContain('L')
  expect(polyline?.getAttribute('points')).toMatch(/^\d+\.\d+,\d+\.\d+ \d+\.\d+,\d+\.\d+$/)
})
