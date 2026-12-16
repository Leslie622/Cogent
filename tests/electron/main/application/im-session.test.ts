import { expect, it, vi } from 'vitest'
import { StandaloneImSession } from '../../../../src/electron/main/application/im-session'

const session = { baseUrl: 'https://example.test/deployment', accessToken: 'synthetic-token' }

it('按修订号提供成对的会话，替换和撤销同步更新订阅', () => {
  const source = new StandaloneImSession()
  const listener = vi.fn()
  const unsubscribe = source.subscribe(listener)

  expect(source.state()).toEqual({ revision: 0, available: false })
  expect(source.read(0)).toBeNull()
  expect(listener).not.toHaveBeenCalled()

  const input = { ...session }
  source.replace(input)
  input.accessToken = 'changed-by-caller'
  expect(source.read(0)).toBeNull()
  expect(source.read(1)).toEqual(session)
  expect(Object.isFrozen(source.read(1))).toBe(true)

  const next = { baseUrl: 'https://example.test/other', accessToken: 'synthetic-next' }
  source.replace(next)
  expect(source.read(1)).toBeNull()
  expect(source.read(2)).toEqual(next)

  expect(() => source.replace({ ...next, accessToken: '' })).toThrow('无效的 IM 会话')
  expect(source.read(2)).toEqual(next)
  source.replace(null)
  expect(source.read(2)).toBeNull()
  expect(source.read(3)).toBeNull()
  expect(listener.mock.calls).toEqual([
    [{ revision: 1, available: true }],
    [{ revision: 2, available: true }],
    [{ revision: 3, available: false }]
  ])

  unsubscribe()
  source.replace(session)
  expect(source.read(4)).toEqual(session)
  expect(listener).toHaveBeenCalledTimes(3)
})

it('释放时撤销会话，后续不能恢复或再次通知', () => {
  const source = new StandaloneImSession()
  source.replace(session)
  const listener = vi.fn()
  const unsubscribe = source.subscribe(listener)

  source.dispose()
  source.dispose()
  expect(listener.mock.calls).toEqual([[{ revision: 2, available: false }]])
  expect(source.state()).toEqual({ revision: 2, available: false })
  expect(source.read(1)).toBeNull()
  expect(source.read(2)).toBeNull()
  expect(() => source.replace(session)).toThrow('独立 IM 会话已释放')
  unsubscribe()
})
