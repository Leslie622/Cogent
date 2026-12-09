/** 办公原生子程序监管：失败/取消先终止子树，POSIX 在 SIGTERM 宽限期后强制 SIGKILL，等 close 后再释放。 */
import { spawn } from 'node:child_process'
import { OfficeEngineError } from '../input'
import { subprocessEnvironment } from '../../../../node/subprocess-environment'

export function runOfficeProcess(command: string, args: string[], options: { signal?: AbortSignal; input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<string> {
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 120_000), ...(options.signal === undefined ? [] : [signalArg(options.signal)])].flat())
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    // worker 已是 owner 的独立进程组；内部程序保持同一进程组，便于 owner 强杀 worker 时一并回收。
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: false, env: { ...subprocessEnvironment(process.env), ...options.env } })
    let stdout = '', stderr = '', failure: Error | undefined
    let killEscalation: ReturnType<typeof setTimeout> | undefined
    let closed = false
    const stop = (error: Error): void => {
      failure ??= error
      if (closed || child.pid === undefined) return
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => { try { child.kill() } catch { /* ignore */ } })
      } else {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        if (killEscalation === undefined) {
          killEscalation = setTimeout(() => {
            if (!closed) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
          }, 1500)
          killEscalation.unref()
        }
      }
    }
    const abort = (): void => stop(signal.reason instanceof Error ? signal.reason : new Error('办公原生进程已取消'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.once('error', error => { failure = error })
    child.stdin.on('error', error => stop(error))
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); if (stdout.length > 2_000_000) stop(new OfficeEngineError('OFFICE_LIMIT', '原生办公程序回包超限')) })
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-16_000) })
    child.once('close', code => {
      closed = true
      if (killEscalation !== undefined) clearTimeout(killEscalation)
      signal.removeEventListener('abort', abort)
      if (failure !== undefined) reject(failure)
      else if (code !== 0) reject(new OfficeEngineError(stderr.includes('Document fields did not converge') ? 'pagination_unresolved' : 'OFFICE_CORRUPT', `原生办公程序失败 (${code})：${stderr.trim()}`))
      else resolve(stdout)
    })
    child.stdin.end(options.input ?? '')
  })
}

function signalArg(signal: AbortSignal | undefined): AbortSignal[] {
  return signal === undefined ? [] : [signal]
}
