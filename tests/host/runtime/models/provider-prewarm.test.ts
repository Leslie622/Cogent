/** 方言逐回合预热不阻塞普通回调；失败继续、重复初始化去重、退出不排新方言。 */
import { expect, it } from 'vitest'
import { createProviderPrewarmer } from '../../../../src/host/runtime/models/provider-prewarm'

it('每个方言前让出真实事件循环，普通回调能在相邻 SDK 间执行', async () => {
  const order: string[] = []
  const warm = createProviderPrewarmer([
    () => {
      order.push('first')
      setImmediate(() => order.push('ordinary request'))
      return Promise.resolve()
    },
    () => { order.push('second'); return Promise.resolve() },
    () => { order.push('third'); return Promise.resolve() }
  ], () => true)
  const task = warm()
  expect(order).toEqual([])
  await task
  expect(order).toEqual(['first', 'ordinary request', 'second', 'third'])
})

it('预热失败继续下一个方言；重复初始化共享同一个在途与完成任务', async () => {
  const loaded: number[] = []
  const warm = createProviderPrewarmer([
    () => { loaded.push(1); return Promise.reject(new Error('first SDK import failed')) },
    () => { loaded.push(2); throw new Error('synchronous import adapter failure') },
    () => { loaded.push(3); return Promise.resolve() }
  ], () => true)
  const first = warm()
  expect(warm()).toBe(first)
  await first
  expect(loaded).toEqual([1, 2, 3])
  expect(warm()).toBe(first)
  expect(loaded).toEqual([1, 2, 3])
})

it('退出已开始时不再加载；方言间开始退出会取消其余预热', async () => {
  const loaded: number[] = []
  await createProviderPrewarmer([() => { loaded.push(0); return Promise.resolve() }], () => false)()
  let stopping = false
  const warm = createProviderPrewarmer([
    () => { loaded.push(1); stopping = true; return Promise.resolve() },
    () => { loaded.push(2); return Promise.resolve() }
  ], () => !stopping)
  await warm()
  expect(loaded).toEqual([1])
})
