/** 使用真实父子进程验证终止树及 exit 确认，避免只用 kill 桩证明资源释放。 */
import { ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import { endProcess } from '../../../../src/electron/main/host/process-lifecycle'

it('强制收尾确认真实 Host 替身及其后代都已退出', async () => {
  const source = `
    const { spawn } = require('node:child_process')
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    process.on('SIGTERM', () => {})
    console.log(grandchild.pid)
    setInterval(() => {}, 1000)
  `
  const child = spawn(process.execPath, ['-e', source], { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  let descendant: number | undefined
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
  try {
    const [data] = await once(child.stdout, 'data') as [Buffer]
    descendant = Number(data.toString().trim())
    expect(descendant).toBeGreaterThan(0)
    expect(alive(descendant)).toBe(true)
    await endProcess(child)
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    await vi.waitFor(() => expect(alive(descendant!)).toBe(false), { timeout: 3000 })
  } finally {
    if (child.exitCode === null && child.signalCode === null) await endProcess(child)
    if (descendant !== undefined && alive(descendant)) process.kill(descendant, 'SIGKILL')
  }
}, 15000)

it.each([false, true])('POSIX 终止独立组，父进程先退出=%s 时仍清组内后代', async earlyExit => {
  const child = Object.assign(new ChildProcess(), { pid: 424242 })
  const signal = vi.fn(() => true)
  vi.useFakeTimers()
  vi.stubGlobal('process', { ...process, platform: 'linux', kill: signal })
  try {
    const ending = endProcess(child)
    const completed = vi.fn()
    void ending.then(completed)
    expect(signal).toHaveBeenCalledExactlyOnceWith(-424242, 'SIGTERM')
    if (earlyExit) child.emit('exit', 0, null)
    else {
      await vi.advanceTimersByTimeAsync(2999)
      expect(signal).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(completed).not.toHaveBeenCalled()
      child.emit('exit', null, 'SIGKILL')
    }
    await ending
    expect(signal).toHaveBeenLastCalledWith(-424242, 'SIGKILL')
    expect(child.listenerCount('exit')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.unstubAllGlobals(); vi.useRealTimers() }
})
