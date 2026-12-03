/** Host 进程退出确认。正常清理由 host.shutdown 负责；失败/超时后按本次进程树强制结束，绝不阻塞 Electron 主线程。 */
import { execFile, type ChildProcess } from 'node:child_process'

const KILL_GRACE_MS = 3_000

/** main 拉起的 POSIX Host 必须 detached，才可以安全地向其独立进程组发信号。 */
export async function endProcess(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return // spawn 失败，没有可结束的进程，也不会有 exit。
  const pid = child.pid
  let exited = child.exitCode !== null || child.signalCode !== null
  let finish!: () => void
  const exit = new Promise<void>(resolve => { finish = resolve })
  const onExit = (): void => { exited = true; finish() }
  child.once('exit', onExit)
  if (exited) finish()
  try {
    if (process.platform === 'win32') {
      // 不能先 kill 父进程：父 PID 消失后 taskkill /T 无法再找到后代。
      if (!exited) await new Promise<void>((resolve, reject) => {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: KILL_GRACE_MS }, (error: Error | null) => {
          if (error !== null && !exited) reject(error)
          else resolve()
        })
      })
    } else {
      const signalGroup = (signal: NodeJS.Signals): void => {
        try { process.kill(-pid, signal) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      signalGroup('SIGTERM')
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([exit, new Promise<void>(resolve => { timer = setTimeout(resolve, KILL_GRACE_MS) })])
      } finally { clearTimeout(timer) }
      // 父进程先退出也要收掉组内仍活着的后代，不能只观察父 PID。
      signalGroup('SIGKILL')
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([exit, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('引擎强制终止后仍未确认退出')), KILL_GRACE_MS)
      })])
    } finally { clearTimeout(timer) }
  } finally { child.off('exit', onExit) }
}
