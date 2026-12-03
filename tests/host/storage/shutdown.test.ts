/** 有序资源收尾不因单项失败短路；真实存储锁直到全部工作结束才释放。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { runShutdownSteps } from '../../../src/node/shutdown'
import { acquireStorageLease, closeStorageLease } from '../../../src/node/storage-lease'

it('等待前一项，收集同步/异步失败，后续清理仍完成', async () => {
  const order: string[] = []
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const closing = runShutdownSteps([
    { name: '先等待', close: async () => { order.push('first-start'); await gate; order.push('first-end') } },
    { name: '同步失败', close: () => { order.push('sync'); throw new Error('sync error') } },
    { name: '异步失败', close: () => { order.push('async'); return Promise.reject(new Error('async error')) } },
    { name: '末项', close: () => { order.push('last') } }
  ])
  const rejected = expect(closing).rejects.toThrow('同步失败：sync error；异步失败：async error')
  expect(order).toEqual(['first-start'])
  finish(); await rejected
  expect(order).toEqual(['first-start', 'first-end', 'sync', 'async', 'last'])
})
it('清理期间与失败后保持独占，成功末段close可重复且允许下一写者取得', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cogent-shutdown-lease-'))
  const lease = await acquireStorageLease(root, 'host')
  try {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const shutdown = (async () => {
      await runShutdownSteps([{ name: '资源', close: () => gate }, { name: '失败', close: () => { throw new Error('unconfirmed exit') } }])
      await closeStorageLease(lease)
    })()
    const rejected = expect(shutdown).rejects.toThrow('unconfirmed exit')
    await expect(acquireStorageLease(root, 'host')).rejects.toThrow('占用')
    finish(); await rejected
    await expect(acquireStorageLease(root, 'host')).rejects.toThrow('占用')
    const first = closeStorageLease(lease)
    expect(closeStorageLease(lease)).toBe(first)
    await first
    const next = await acquireStorageLease(root, 'host'); await closeStorageLease(next)
  } finally { await closeStorageLease(lease); await rm(root, { recursive: true, force: true }) }
})
