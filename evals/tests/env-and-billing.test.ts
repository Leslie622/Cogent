import { describe, expect, it } from 'vitest'
import { classifyUsageCost, dedupeBillingEvents, parseRawJsonlContent } from '../src/billing.js'
import { buildAllowlistEnv, createIsolatedPaths, findLeakedMarkers } from '../src/env-isolation.js'
import { renderHtmlReport, renderMarkdownReport } from '../src/report.js'
import { computeBatchStats } from '../src/stats.js'

describe('环境白名单隔离', () => {
  it('绝不透传宿主未授权环境变量或长期密钥，且不伪设桌面桥标志', () => {
    const paths = createIsolatedPaths('cogent-env-test-')
    const canary = 'CANARY_SECRET_XYZ_987654'
    const env = buildAllowlistEnv({
      paths,
      platform: 'win32',
      offline: true,
      hostEnv: {
        SystemRoot: 'C:\\Windows',
        PATH: 'C:\\Windows\\System32',
        OPENAI_API_KEY: canary,
        COGENT_DESKTOP_USER_DATA: 'C:\\fake-desktop',
        CUSTOM_TOKEN: canary,
      },
    })
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.CUSTOM_TOKEN).toBeUndefined()
    expect(env.COGENT_DESKTOP_USER_DATA).toBeUndefined()
    expect(env.COGENT_HOME).toBe(paths.cogentHomeDir)
    expect(env.PI_CODING_AGENT_DIR).toBe(paths.piAgentDir)
    expect(env.HOME).toBe(paths.homeDir)
    expect(env.USERPROFILE).toBe(paths.homeDir)
    expect(env.PI_OFFLINE).toBe('1')
    expect(env.COGENT_BACKGROUND_SHELL).toBeUndefined()
    expect(findLeakedMarkers([JSON.stringify(env)], [canary])).toEqual([])

    const leakedAttempt = buildAllowlistEnv({
      paths,
      platform: 'win32',
      hostEnv: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32', COGENT_BACKGROUND_SHELL: '1' },
    })
    expect(leakedAttempt.COGENT_BACKGROUND_SHELL).toBeUndefined()

    const enabled = buildAllowlistEnv({
      paths,
      platform: 'win32',
      backgroundShell: true,
      hostEnv: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
    })
    expect(enabled.COGENT_BACKGROUND_SHELL).toBe('1')
  })
})

describe('原始 JSONL 计量真源与三层费用判定', () => {
  it('严格区分端点实报 0、价表估价与缺价占位 0（unknown）', () => {
    const reportedZero = classifyUsageCost('t1', 'e1', 'main', {
      input: 100, output: 20, cost: { total: 0, totalFromProvider: true },
    })
    expect(reportedZero.pricingStatus).toBe('reported')
    expect(reportedZero.providerReportedCost).toBe(0)

    const placeholderZero = classifyUsageCost('t1', 'e2', 'main', {
      input: 100, output: 20, cost: { total: 0, totalFromProvider: false },
    })
    expect(placeholderZero.pricingStatus).toBe('unknown')
    expect(placeholderZero.isZeroPlaceholder).toBe(true)

    const estimated = classifyUsageCost(
      't1',
      'e3',
      'main',
      { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 500_000 },
      { version: 'v1', currency: 'USD', inputPerMillion: 2, cacheReadPerMillion: 0, cacheWritePerMillion: 0, outputPerMillion: 4 },
    )
    expect(estimated.pricingStatus).toBe('estimated')
    expect(estimated.estimatedCost).toBe(4)

    expect(dedupeBillingEvents([reportedZero, reportedZero])).toHaveLength(1)
  })

  it('正确统计 AUTO_CONTINUE 续写次数与 aux_title/subagent 事件', () => {
    const jsonl = [
      JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'message', id: 'a1', message: { role: 'assistant', content: [], usage: { input: 50, output: 10, reasoning: 7, cost: { total: 0.01, totalFromProvider: true } } } }),
      JSON.stringify({ type: 'message', id: 'u2', message: { role: 'user', content: '[cogent:continue]\n<system-reminder>...</system-reminder>' } }),
      JSON.stringify({ type: 'usage', id: 't1', kind: 'aux_title', usage: { input: 30, output: 5, cost: { total: 0, totalFromProvider: false } } }),
    ].join('\n')

    const parsed = parseRawJsonlContent('trial-1', 'f1', jsonl, false)
    expect(parsed.autoContinueCount).toBe(1)
    expect(parsed.billingEvents).toHaveLength(2)
    expect(parsed.billingEvents[0]?.reasoningTokens).toBe(7)
    expect(parsed.billingEvents[1]?.reasoningTokens).toBeUndefined()
    expect(parsed.billingEvents[1]?.source).toBe('aux_title')
    expect(parsed.billingEvents[1]?.pricingStatus).toBe('unknown')
  })

  it('渲染 Markdown 与离线 HTML 静态报告且不含未转义标签', () => {
    const stats = computeBatchStats({
      plannedTrials: 1,
      k: 1,
      evidences: [{
        schemaVersion: 1, batchId: 'b1', trialId: 'tr1', taskId: 'task-1', familyId: 'fam-1',
        source: 'private', visibility: 'dev', attemptIndex: 1, runStatus: 'completed',
        elapsedMs: 12_000, elapsedIsLowerBound: false, prepareMs: 100, cleanupMs: 50,
        finalText: 'ok', stopReason: 'stop', autoContinueCount: 0, planModeEntered: false, planText: null,
        titleTrace: { enabled: false, status: 'disabled', waitedMs: 0 }, subagentsSettled: true,
        interactions: [], leakedMarkers: [], rawJsonlPaths: [], billingEvents: [], evidenceDir: 'x',
        missingReasons: [], productExecuted: true,
      }],
      gradeSnapshots: [{
        graderVersion: 'G1',
        grades: [{ trialId: 'tr1', graderVersion: 'G1', validity: 'valid', passed: true, score: 1, safetyViolations: [], billingEvents: [] }],
      }],
    })
    const md = renderMarkdownReport('M0 测试报告', stats)
    const html = renderHtmlReport('M0 <报告>', stats)
    expect(md).toContain('M0 测试报告')
    expect(md).toContain('100.0%')
    expect(html).toContain('M0 &lt;报告&gt;')
    expect(html).not.toContain('http://')
  })
})
