import { describe, expect, it } from 'vitest'
import {
  LoopSoftReminderGuard,
  type ToolTurnCallObservation
} from '../../../src/host/runtime/session/guardrails'

function readCall(path: string, resultText: string, overrides: Partial<ToolTurnCallObservation> = {}): ToolTurnCallObservation {
  return { name: 'read', arguments: { path }, isError: false, resultText, ...overrides }
}

describe('M1a LoopSoftReminderGuard', () => {
  it('并行工具乱序视为同一批，同名不同参数或尾部结果变化均不误判重复', () => {
    const guard = new LoopSoftReminderGuard({ maxWarningsPerTurn: 10 })
    const batch1 = [readCall('a.ts', 'same-head-1'), readCall('b.ts', 'body-b')]
    const batch1Reordered = [readCall('b.ts', 'body-b'), readCall('a.ts', 'same-head-1')]
    expect(guard.recordTurn({ calls: batch1 })).toEqual([])
    expect(guard.recordTurn({ calls: batch1Reordered })).toEqual([])
    expect(guard.recordTurn({ calls: batch1 })).toEqual(['repeat'])
    const msg = guard.consumePendingReminder()
    expect(msg?.startsWith('<system-reminder>\n')).toBe(true)
    expect(msg?.endsWith('\n</system-reminder>')).toBe(true)
    expect(msg).toContain('宿主内部提醒（非用户发言）')
    expect(msg).toContain('连续 3 轮')
    expect(msg).not.toContain('same-head-1')
    expect(msg?.match(/<\/system-reminder>/g)).toHaveLength(1)

    // 尾部变化应重置计数
    expect(guard.recordTurn({ calls: [readCall('a.ts', 'same-head-2'), readCall('b.ts', 'body-b')] })).toEqual([])
    // 同名不同参数应视为不同调用
    expect(guard.recordTurn({ calls: [readCall('c.ts', 'same-head-2'), readCall('b.ts', 'body-b')] })).toEqual([])
    // 参数与结果不能分开排序（交换 a/b 的结果不等于原批次）
    expect(guard.recordTurn({ calls: [readCall('a.ts', 'body-b'), readCall('b.ts', 'same-head-2')] })).toEqual([])
  })

  it('对象键乱序等价，数组顺序敏感；等待轮打断连续序列但仍计总轮数', () => {
    const guard = new LoopSoftReminderGuard({ maxWarningsPerTurn: 10 })
    guard.recordTurn({ calls: [{ name: 't', arguments: { a: 1, b: [1, 2] }, isError: false, resultText: 'ok' }] })
    guard.recordTurn({ calls: [{ name: 't', arguments: { b: [1, 2], a: 1 }, isError: false, resultText: 'ok' }] })
    // 数组顺序变了 -> 重置
    expect(guard.recordTurn({ calls: [{ name: 't', arguments: { a: 1, b: [2, 1] }, isError: false, resultText: 'ok' }] })).toEqual([])

    guard.recordTurn({ calls: [readCall('x.ts', 'same')] })
    guard.recordTurn({ calls: [readCall('x.ts', 'same')] })
    // 等待轮打断序列
    guard.recordTurn({ calls: [{ name: 'wait_agent', arguments: { timeoutMs: 1000 }, isError: false, resultText: 'still running' }] })
    expect(guard.recordTurn({ calls: [readCall('x.ts', 'same')] })).toEqual([])
    expect(guard.totalToolTurns).toBe(7)
  })

  it('检测 AB 交替循环 3 个周期与连续失败 4 轮（排除用户拒绝）', () => {
    const guard = new LoopSoftReminderGuard({ maxWarningsPerTurn: 10 })
    const a = [readCall('a.ts', 'ra')]
    const b = [readCall('b.ts', 'rb')]
    expect(guard.recordTurn({ calls: a })).toEqual([])
    expect(guard.recordTurn({ calls: b })).toEqual([])
    expect(guard.recordTurn({ calls: a })).toEqual([])
    expect(guard.recordTurn({ calls: b })).toEqual([])
    expect(guard.recordTurn({ calls: a })).toEqual([])
    expect(guard.recordTurn({ calls: b })).toEqual(['ab_repeat'])
    expect(guard.consumePendingReminder()).toContain('交替重复')

    const failGuard = new LoopSoftReminderGuard({ maxWarningsPerTurn: 10 })
    for (let i = 0; i < 3; i++) {
      failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: `c${i}` }, isError: true, resultText: 'fail' }] })
    }
    // 用户拒绝打断失败序列
    failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c3' }, isError: true, resultText: 'denied', userRejectedOrAborted: true }] })
    expect(failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c4' }, isError: true, resultText: 'fail' }] })).toEqual([])
    for (let i = 5; i < 8; i++) {
      failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: `c${i}` }, isError: true, resultText: 'fail' }] })
    }
    expect(failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c8' }, isError: true, resultText: 'fail' }] })).toEqual([])
    // 前面 c4 + c5 + c6 + c7 已触发在第 4 次
  })

  it('连续失败 4 轮精准触发，第 40 轮软提醒触发一次，且每回合总提醒数封顶 3 次', () => {
    const failGuard = new LoopSoftReminderGuard({ maxWarningsPerTurn: 10 })
    expect(failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c1' }, isError: true, resultText: 'e1' }] })).toEqual([])
    expect(failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c2' }, isError: true, resultText: 'e2' }] })).toEqual([])
    expect(failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c3' }, isError: true, resultText: 'e3' }] })).toEqual([])
    expect(failGuard.recordTurn({ calls: [{ name: 'bash', arguments: { cmd: 'c4' }, isError: true, resultText: 'e4' }] })).toEqual(['failure_streak'])

    const capGuard = new LoopSoftReminderGuard()
    let fired = 0
    for (let i = 1; i <= 45; i++) {
      // 前 5 次相同触发 2 次（3、5），再连续 4 次失败触发 1 次，第 40 轮时已达 3 次上限
      const calls = i <= 5
        ? [readCall('same.ts', 'same')]
        : i <= 9
          ? [{ name: 'bash', arguments: { cmd: `err-${i}` }, isError: true, resultText: 'err' }]
          : [readCall(`f-${i}.ts`, `body-${i}`)]
      fired += capGuard.recordTurn({ calls }).length
    }
    expect(fired).toBe(3)
    expect(capGuard.injectedWarningCount).toBe(3)

    const turn40 = new LoopSoftReminderGuard()
    for (let i = 1; i <= 39; i++) {
      expect(turn40.recordTurn({ calls: [readCall(`f-${i}.ts`, `body-${i}`)] })).toEqual([])
    }
    expect(turn40.recordTurn({ calls: [readCall('f-40.ts', 'body-40')] })).toEqual(['tool_turns'])
    expect(turn40.recordTurn({ calls: [readCall('f-41.ts', 'body-41')] })).toEqual([])
  })

  it('结果截断或不确定时不推进重复计数', () => {
    const guard = new LoopSoftReminderGuard()
    for (let i = 0; i < 4; i++) {
      expect(guard.recordTurn({ calls: [readCall('big.log', 'truncated...', { uncertain: true })] })).toEqual([])
    }
  })
})
