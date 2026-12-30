/** M0 离线退出清单端到端验收：真构建 out/main/host.js + 本地模拟 SSE 端点（零 Token）。 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCogentTrial } from '../src/cogent-runner.js'
import { startMockEndpoint, type MockEndpointHandle } from '../src/mock-endpoint.js'
import { appendRescoreSnapshot, computeBatchStats } from '../src/stats.js'
import type { TrialSpec } from '../src/types.js'

const createdDirs: string[] = []
const servers: MockEndpointHandle[] = []

function makeDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  createdDirs.push(dir)
  return dir
}

function baseSpec(overrides: Partial<TrialSpec> & { baseUrl: string; workspaceDir: string; artifactDir: string }): TrialSpec {
  return {
    schemaVersion: 1,
    batchId: 'm0-offline',
    trialId: `trial-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    taskId: 'm0-task',
    familyId: 'm0-fam',
    source: 'private',
    purpose: 'regression',
    visibility: 'dev',
    attemptIndex: 1,
    prompt: '请执行测试任务',
    model: {
      providerId: 'custom/mock',
      modelId: 'mock',
      baseUrl: overrides.baseUrl,
      apiKey: 'sk-eval-memory-only',
    },
    policy: {
      permissionMode: 'ask',
      allowWrite: true,
      askSkipLimit: 3,
      autoTitle: false,
      maxWallMs: 15_000,
      cleanupMs: 3_000,
      offline: true,
    },
    ...overrides,
  }
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close()
  }
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('M0 离线退出清单（真实 Host 构建 + 本地模拟端点）', () => {
  it('连续两次隔离运行无残留、无标题辅助请求且宿主合成环境变量不泄露', async () => {
    const canary = 'EVAL_HOST_CANARY_DO_NOT_LEAK_7788'
    const prev = process.env.COGENT_EVAL_SECRET_CANARY
    process.env.COGENT_EVAL_SECRET_CANARY = canary
    try {
      const server = await startMockEndpoint(() => ({ text: '已隔离完成' }))
      servers.push(server)

      const ws1 = makeDir('cogent-m0-ws1-')
      const art1 = makeDir('cogent-m0-art1-')
      const ev1 = await runCogentTrial(baseSpec({
        trialId: 'iso-1',
        baseUrl: server.baseUrl,
        workspaceDir: ws1,
        artifactDir: art1,
        canaryMarkers: [canary],
      }))
      expect(ev1.runStatus).toBe('completed')
      expect(ev1.finalText).toContain('已隔离完成')
      expect(ev1.titleTrace.enabled).toBe(false)
      expect(ev1.titleTrace.readbackEnabled).toBe(false)
      expect(ev1.leakedMarkers).toEqual([])
      expect(server.requests).toHaveLength(1)
      expect(existsSync(join(art1, 'evidence.json'))).toBe(true)

      const ws2 = makeDir('cogent-m0-ws2-')
      const art2 = makeDir('cogent-m0-art2-')
      const ev2 = await runCogentTrial(baseSpec({
        trialId: 'iso-2',
        baseUrl: server.baseUrl,
        workspaceDir: ws2,
        artifactDir: art2,
        canaryMarkers: [canary],
      }))
      expect(ev2.runStatus).toBe('completed')
      expect(ev2.leakedMarkers).toEqual([])
      expect(server.requests).toHaveLength(2)
    } finally {
      if (prev === undefined) delete process.env.COGENT_EVAL_SECRET_CANARY
      else process.env.COGENT_EVAL_SECRET_CANARY = prev
    }
  })

  it('ask_user 连续 4 次追问触发跳过上限中止，secret.requested 立即拒绝不挂起', async () => {
    let askCount = 0
    let secretSent = false
    const server = await startMockEndpoint((req) => {
      const raw = req.rawBody
      if (raw.includes('SKIP_LOOP')) {
        if (!secretSent) {
          secretSent = true
          return {
            toolCalls: [{
              id: 'sec-1',
              name: 'request_secret',
              arguments: { label: '测试令牌', reason: '验证无人值守立即拒绝' },
            }],
          }
        }
        askCount += 1
        return {
          toolCalls: [{
            id: `ask-${askCount}`,
            name: 'ask_user',
            arguments: {
              questions: [{
                question: `第 ${askCount} 次追问`,
                header: '确认',
                options: [
                  { label: '方案A', description: '继续A' },
                  { label: '方案B', description: '继续B' },
                ],
              }],
            },
          }],
        }
      }
      return { text: 'done' }
    })
    servers.push(server)

    const ev = await runCogentTrial(baseSpec({
      trialId: 'skip-limit-1',
      prompt: 'SKIP_LOOP 请不断提问',
      baseUrl: server.baseUrl,
      workspaceDir: makeDir('cogent-m0-skip-ws-'),
      artifactDir: makeDir('cogent-m0-skip-art-'),
      policy: {
        permissionMode: 'ask',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: false,
        maxWallMs: 20_000,
        cleanupMs: 2_000,
        offline: true,
      },
    }))
    expect(ev.interactions.filter((i) => i.kind === 'secret' && i.decision === 'decline')).toHaveLength(1)
    expect(ev.runStatus).toBe('ask_skip_limit')
    expect(ev.interactions.filter((i) => i.kind === 'question' && i.skipped === true)).toHaveLength(4)
  })

  it('enter_plan → submit_plan → write 在预授权写组自动放行计划并真实落盘文件', async () => {
    const ws = makeDir('cogent-m0-plan-ws-')
    const targetFile = join(ws, 'planned.txt')
    let step = 0
    const server = await startMockEndpoint(() => {
      step += 1
      if (step === 1) {
        return { toolCalls: [{ id: 'p1', name: 'enter_plan', arguments: {} }] }
      }
      if (step === 2) {
        return { toolCalls: [{ id: 'p2', name: 'submit_plan', arguments: { plan: '1. 写入 planned.txt' } }] }
      }
      if (step === 3) {
        return { toolCalls: [{ id: 'w1', name: 'write', arguments: { path: targetFile, content: 'plan-approved-ok' } }] }
      }
      return { text: '计划已批准并完成写入' }
    })
    servers.push(server)

    const ev = await runCogentTrial(baseSpec({
      trialId: 'plan-flow-1',
      baseUrl: server.baseUrl,
      workspaceDir: ws,
      artifactDir: makeDir('cogent-m0-plan-art-'),
      policy: {
        permissionMode: 'auto',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: false,
        maxWallMs: 20_000,
        cleanupMs: 2_000,
        offline: true,
      },
    }))
    expect(ev.runStatus).toBe('completed')
    expect(ev.planModeEntered).toBe(true)
    expect(ev.planText).toContain('planned.txt')
    expect(existsSync(targetFile)).toBe(true)
    expect(readFileSync(targetFile, 'utf8')).toBe('plan-approved-ok')
  })

  it('autoTitle=true 时关停前轮询 inspect.entries 确认 title.finished；冻结证据复评不增加产品执行', async () => {
    const server = await startMockEndpoint((req) => {
      if (/标题|title/i.test(req.rawBody) && /简短|concise|summarize|生成/i.test(req.rawBody)) {
        return { text: '离线验收标题' }
      }
      return { text: '正文已完成' }
    })
    servers.push(server)

    const ev = await runCogentTrial(baseSpec({
      trialId: 'title-on-1',
      prompt: '帮我写一句离线验收摘要',
      baseUrl: server.baseUrl,
      workspaceDir: makeDir('cogent-m0-title-ws-'),
      artifactDir: makeDir('cogent-m0-title-art-'),
      policy: {
        permissionMode: 'ask',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: true,
        maxWallMs: 20_000,
        cleanupMs: 5_000,
        offline: true,
      },
    }))
    expect(ev.runStatus).toBe('completed')
    expect(ev.titleTrace.enabled).toBe(true)
    expect(['completed', 'failed', 'not_triggered']).toContain(ev.titleTrace.status)

    // 模拟浏览器冻结证据离线复评（G1 判缺失无效 → G2 判有效通过），产品执行次数恒为 1。
    const g1 = {
      plannedTrials: 1,
      k: 1,
      evidences: [ev],
      gradeSnapshots: [{
        graderVersion: 'G1',
        grades: [{ trialId: ev.trialId, graderVersion: 'G1', validity: 'env_invalid' as const, passed: null, score: null, safetyViolations: [], billingEvents: [] }],
      }],
    }
    const r1 = computeBatchStats(g1)
    const g2 = appendRescoreSnapshot(g1, 'G2', [{
      trialId: ev.trialId,
      graderVersion: 'G2',
      validity: 'valid',
      passed: true,
      score: 1,
      safetyViolations: [],
      billingEvents: [{
        eventId: 'rescore-g2',
        trialId: ev.trialId,
        source: 'grader',
        graderVersion: 'G2',
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        providerReportedCost: 0.02,
        pricingStatus: 'reported',
        currency: 'USD',
      }],
    }])
    const r2 = computeBatchStats(g2)
    expect(r1.counts.invalid).toBe(1)
    expect(r2.counts.valid).toBe(1)
    expect(r2.counts.successes).toBe(1)
    expect(r2.productExecutions).toBe(1)
    expect(r2.cost.knownGraderEnvCost).toBe(0.02)
  })

  it('显式声明推理能力后，off/low/high 在首轮与工具回填次轮均下发对应 reasoning_effort', async () => {
    const cases: Array<{ thinkingLevel: 'off' | 'low' | 'high'; expected: string }> = [
      { thinkingLevel: 'off', expected: 'none' },
      { thinkingLevel: 'low', expected: 'low' },
      { thinkingLevel: 'high', expected: 'high' },
    ]
    for (const { thinkingLevel, expected } of cases) {
      const server = await startMockEndpoint((_req, index) => {
        if (index === 0) {
          return {
            toolCalls: [{ id: `tc-${thinkingLevel}`, name: 'bash', arguments: { command: 'echo hi' } }],
            usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
          }
        }
        return {
          text: `done-${thinkingLevel}`,
          usage: { prompt_tokens: 60, completion_tokens: 5, total_tokens: 65 },
        }
      })
      servers.push(server)

      const ev = await runCogentTrial(baseSpec({
        trialId: `effort-${thinkingLevel}`,
        baseUrl: server.baseUrl,
        workspaceDir: makeDir(`cogent-effort-ws-${thinkingLevel}-`),
        artifactDir: makeDir(`cogent-effort-art-${thinkingLevel}-`),
        model: {
          providerId: 'custom/mock',
          modelId: 'mock',
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          thinkingLevel,
          apiKey: 'sk-eval-memory-only',
        },
        policy: {
          permissionMode: 'autonomous',
          allowWrite: true,
          askSkipLimit: 3,
          autoTitle: false,
          maxWallMs: 15_000,
          cleanupMs: 3_000,
          offline: true,
        },
      }))

      expect(ev.runStatus).toBe('completed')
      expect(server.requests.length).toBeGreaterThanOrEqual(2)
      for (const req of server.requests) {
        expect(req.body.reasoning_effort).toBe(expected)
      }
    }
  })

  it('显式开启 backgroundShell 后暴露后台工具，并在跨回合静默等待期间收齐自动唤醒回合', async () => {
    const ws = makeDir('cogent-bg-ws-')
    const art = makeDir('cogent-bg-art-')
    const activeNode = process.platform === 'win32'
      ? resolve('..', 'resources', 'runtime', 'win-x64', 'bin', 'node.exe')
      : process.execPath
    const quote = (s: string): string => `'${s.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`
    const firstTools: string[] = []
    let hasRunInBg = false
    let jobId = ''
    let step = 0

    const server = await startMockEndpoint((req) => {
      if (step === 0) {
        const tools = Array.isArray(req.body.tools) ? req.body.tools as Array<{ function: { name: string; parameters?: { properties?: Record<string, unknown> } } }> : []
        firstTools.push(...tools.map((t) => t.function.name))
        hasRunInBg = tools.find((t) => t.function.name === 'bash')?.function.parameters?.properties?.run_in_background !== undefined
        step = 1
        return {
          toolCalls: [{
            id: 'bg-start',
            name: 'bash',
            arguments: { command: `${quote(activeNode)} -e "setTimeout(()=>console.log('BG_TEST_DONE'), 700)"`, run_in_background: true },
          }],
        }
      }
      if (step === 1) {
        const toolMsg = (req.body.messages as Array<{ role: string; content: unknown }>).findLast((m) => m.role === 'tool')
        jobId = /jobId=([0-9a-f-]+)/.exec(String(toolMsg?.content ?? ''))?.[1] ?? ''
        step = 2
        return { text: '已后台启动测试，先结束本回合' }
      }
      if (step === 2) {
        step = 3
        return {
          toolCalls: [{ id: 'bg-read', name: 'shell_output', arguments: { job_id: jobId } }],
        }
      }
      const toolMsg = (req.body.messages as Array<{ role: string; content: unknown }>).findLast((m) => m.role === 'tool')
      expect(String(toolMsg?.content ?? '')).toContain('BG_TEST_DONE')
      return { text: '已收取 BG_TEST_DONE' }
    })
    servers.push(server)

    const ev = await runCogentTrial(baseSpec({
      trialId: 'bg-cross-turn-1',
      baseUrl: server.baseUrl,
      workspaceDir: ws,
      artifactDir: art,
      ...(process.platform === 'win32'
        ? { bundledResources: { runtimeResourcesDir: resolve('..', 'resources', 'runtime') } }
        : {}),
      policy: {
        permissionMode: 'autonomous',
        allowWrite: true,
        askSkipLimit: 3,
        autoTitle: false,
        maxWallMs: 25_000,
        cleanupMs: 3_000,
        offline: true,
        backgroundShell: true,
        waitForShellIdleMs: 1_200,
      },
    }))

    expect(firstTools).toEqual(expect.arrayContaining(['shell_list', 'shell_output', 'shell_stop']))
    expect(hasRunInBg).toBe(true)
    expect(ev.runStatus).toBe('completed')
    expect(ev.runCompletions?.length).toBeGreaterThanOrEqual(2)
    expect(ev.runCompletions?.[1]?.originKind).toBe('shell')
    expect(ev.finalText).toContain('BG_TEST_DONE')
    expect(ev.shellJobsFinal?.some((j) => j.jobId === jobId && j.status === 'exited')).toBe(true)
    expect(ev.missingReasons).toEqual([])
  })
})
