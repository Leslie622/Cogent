/** 在受控 await 边界交错重启、换代和撤销，覆盖 R1 的旧账号 Host 复活。 */
import { expect, it, vi } from 'vitest'
import { ApplicationHostLifecycle } from '../../../../src/electron/main/application/host-lifecycle'
import type { AppStatus } from '../../../../src/shared/ipc'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
function fixture() {
  const lifetime = new AbortController()
  let state: AppStatus['state'] = 'stopped'
  const host = {
    start: vi.fn(() => { state = 'running'; return Promise.resolve() }),
    stop: vi.fn(() => { state = 'stopped'; return Promise.resolve() }),
    getStatus: (): AppStatus => ({ state, nodeVersion: null, error: null }),
    replaceDevelopmentEntry: vi.fn<(entry: string, worker: string, signal?: AbortSignal) => Promise<void>>(() => { state = 'running'; return Promise.resolve() })
  }
  const ready = vi.fn(async () => {})
  const lifecycle = new ApplicationHostLifecycle(host, lifetime, ready)
  return { lifetime, host, ready, lifecycle }
}

it.each(['切号', '登出', '停用', '退出', '更新'])('%s 在普通重启停止边界撤销，旧实例不再启动且排空后才能交锁', async () => {
  const { host, lifetime, lifecycle } = fixture()
  await lifecycle.start()
  const entered = deferred(), stopped = deferred()
  host.stop.mockImplementationOnce(() => { entered.resolve(); return stopped.promise })
  const restart = lifecycle.restart()
  const rejected = expect(restart).rejects.toThrow('实例已停止')
  expect(lifecycle.restart()).toBe(restart)
  await entered.promise
  lifetime.abort()
  const finished = vi.fn()
  const stopping = lifecycle.dispose()
  expect(lifecycle.dispose()).toBe(stopping)
  void stopping.then(finished)
  await Promise.resolve()
  expect(finished).not.toHaveBeenCalled()
  stopped.resolve()
  await rejected
  await stopping
  expect(host.start).toHaveBeenCalledOnce()
  await expect(lifecycle.start()).rejects.toThrow('实例已停止')
  await expect(lifecycle.restart()).rejects.toThrow('实例已停止')
  await expect(lifecycle.replaceDevelopmentEntry('late', 'late')).rejects.toThrow('实例已停止')
  expect(host.replaceDevelopmentEntry).not.toHaveBeenCalled()
})

it('撤销发生在首个启动事务执行前，不产生 Host，也不发布就绪', async () => {
  const { host, lifecycle, ready } = fixture()
  const starting = lifecycle.start()
  const rejected = expect(starting).rejects.toThrow('实例已停止')
  lifecycle.revoke()
  await lifecycle.dispose()
  await rejected
  expect(host.start).not.toHaveBeenCalled()
  expect(ready).not.toHaveBeenCalled()
})

it('启动中退出先停止进程，并等待迟到启动 Promise 结算，不提前完成排空', async () => {
  const { host, lifecycle, ready } = fixture()
  const entered = deferred(), initialized = deferred()
  host.start.mockImplementationOnce(() => { entered.resolve(); return initialized.promise })
  const starting = lifecycle.start()
  const rejected = expect(starting).rejects.toThrow('实例已停止')
  await entered.promise
  const stopping = lifecycle.dispose(), finished = vi.fn()
  void stopping.then(finished)
  await Promise.resolve()
  expect(host.stop).toHaveBeenCalledOnce()
  expect(finished).not.toHaveBeenCalled()
  initialized.resolve()
  await rejected
  await stopping
  expect(ready).not.toHaveBeenCalled()
  expect(host.start).toHaveBeenCalledOnce()
})

it('普通重启与开发换代共用排序，换代中的重启不能同时生成 Host', async () => {
  const { host, lifecycle } = fixture()
  await lifecycle.start()
  const entered = deferred(), replaced = deferred()
  host.replaceDevelopmentEntry.mockImplementationOnce(async () => { entered.resolve(); await replaced.promise })
  const changing = lifecycle.replaceDevelopmentEntry('next-host', 'next-worker')
  await entered.promise
  const restarting = lifecycle.restart()
  await Promise.resolve()
  expect(host.stop).not.toHaveBeenCalled()
  replaced.resolve()
  await changing
  await restarting
  expect(host.replaceDevelopmentEntry).toHaveBeenCalledExactlyOnceWith('next-host', 'next-worker', expect.any(AbortSignal))
  expect(host.stop).toHaveBeenCalledOnce()
  expect(host.start).toHaveBeenCalledTimes(2)
  await lifecycle.dispose()
})

it('开发换代在途时退出，撤销信号交到换代 owner，排队重启不能复活旧实例', async () => {
  const { host, lifecycle } = fixture()
  await lifecycle.start()
  const entered = deferred(), replaced = deferred()
  host.replaceDevelopmentEntry.mockImplementationOnce(async (_entry, _worker, signal) => {
    entered.resolve()
    await replaced.promise
    expect(signal?.aborted).toBe(true)
  })
  const changing = lifecycle.replaceDevelopmentEntry('next', 'worker')
  const rejected = expect(changing).rejects.toThrow('实例已停止')
  await entered.promise
  const restarting = lifecycle.restart()
  const restartRejected = expect(restarting).rejects.toThrow('实例已停止')
  const stopping = lifecycle.dispose()
  replaced.resolve()
  await Promise.all([rejected, restartRejected, stopping])
  expect(host.start).toHaveBeenCalledOnce()
})

it('启动失败不会毒化排序，独立版可以显式重试，成功后重复启动不重复刷新 MCP', async () => {
  const { host, lifecycle, ready } = fixture()
  host.start.mockRejectedValueOnce(new Error('mock startup failure'))
  await expect(lifecycle.start()).rejects.toThrow('mock startup failure')
  await lifecycle.start()
  await lifecycle.start()
  expect(host.start).toHaveBeenCalledTimes(2)
  expect(ready).toHaveBeenCalledOnce()
  await lifecycle.restart()
  expect(host.start).toHaveBeenCalledTimes(3)
  expect(ready).toHaveBeenCalledTimes(2)
  await lifecycle.dispose()
})

it('停止失败阻止重启，清理继续最终确认并保留错误，不能伪报可更新', async () => {
  const { host, lifecycle } = fixture()
  await lifecycle.start()
  host.stop.mockRejectedValueOnce(new Error('process still alive'))
  await expect(lifecycle.restart()).rejects.toThrow('process still alive')
  expect(host.start).toHaveBeenCalledOnce()
  host.stop.mockRejectedValueOnce(new Error('shutdown failed again'))
  await expect(lifecycle.dispose()).rejects.toThrow('shutdown failed again')
  expect(host.stop).toHaveBeenCalledTimes(3)
  await lifecycle.dispose()
  expect(host.stop).toHaveBeenCalledTimes(5)
  await expect(lifecycle.start()).rejects.toThrow('实例已停止')
})

it('Host 就绪后的 MCP 准备仍在实例事务中，退出必须等待其结算', async () => {
  const { lifecycle, ready } = fixture()
  const entered = deferred(), readyWork = deferred()
  ready.mockImplementationOnce(async () => { entered.resolve(); await readyWork.promise })
  const starting = lifecycle.start()
  const rejected = expect(starting).rejects.toThrow('实例已停止')
  await entered.promise
  const stopping = lifecycle.dispose(), finished = vi.fn()
  void stopping.then(finished)
  await Promise.resolve()
  expect(finished).not.toHaveBeenCalled()
  readyWork.resolve()
  await rejected
  await stopping
})
