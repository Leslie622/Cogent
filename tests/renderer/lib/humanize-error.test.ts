/** humanizeError —— toast 文案不直出大段报文 */
import { describe, expect, it } from 'vitest'
import { humanizeError } from '@/lib/ipc'

describe('humanizeError', () => {
  it('zod issues 数组按 code / path 翻成中文（Host 未重启的兜底）', () => {
    const raw = JSON.stringify([{ origin: 'string', code: 'too_small', minimum: 1, inclusive: true, path: ['def', 'name'], message: 'Too small: expected string to have >=1 characters' }, { origin: 'string', code: 'too_small', minimum: 1, inclusive: true, path: ['def', 'command'], message: 'Too small: expected string to have >=1 characters' }])
    expect(humanizeError(raw)).toBe('名称不能为空；启动命令不能为空')
  })
  it('带 IPC 前缀与 Error: 前缀的短文案只剥前缀；多行折叠空白', () => {
    expect(humanizeError(new Error("Error invoking remote method 'engine:request': Error: 连接被拒绝\n   at x"))).toBe('连接被拒绝 at x')
    expect(humanizeError('spawn npx ENOENT')).toBe('spawn npx ENOENT')
  })
  it('超长文案截到 200 字加省略号', () => {
    expect(humanizeError('x'.repeat(500))).toBe('x'.repeat(200) + '…')
  })
  it('JSON 对象取 message / error 字段；无法提取的 JSON 原样', () => {
    expect(humanizeError('{"error":{"message":"bad"}}')).toBe('bad')
    expect(humanizeError('[1,2]')).toBe('[1,2]')
  })
})
