/** formatZodError —— 协议边界的校验文案：中文、按字段命名、不直出 zod 的 issues JSON。 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { commonFieldLabel, formatZodError } from '../../src/shared/zod-message'

const schema = z.object({
  name: z.string().trim().min(1),
  url: z.string().url(),
  timeout: z.number().finite().positive(),
  type: z.enum(['stdio', 'http']),
  headers: z.record(z.string(), z.string()),
  oauth: z.object({ clientId: z.string() }).optional()
})
const label = (path: Array<string | number | symbol>) => ({ name: '名称', url: 'URL', timeout: '超时', type: '类型', headers: '请求头', clientId: 'clientId' }[String(path[path.length - 1])] ?? String(path[path.length - 1]))

describe('formatZodError', () => {
  it('空名称 / 非法 URL / 缺字段各翻成中文并用「；」连接，不带 code、origin、path 等报文', () => {
    const parsed = schema.safeParse({ name: '  ', url: 'not-a-url', timeout: -1, type: 'stdio', headers: {} })
    expect(parsed.success).toBe(false)
    const text = formatZodError(parsed.error!, label)
    expect(text).toBe('名称不能为空；URL格式不正确；超时需要大于 0')
    expect(text).not.toMatch(/too_small|origin|code|path|Too small/)
  })
  it('通用词表：剥掉 def / 序号容器段，按字段中文名输出', () => {
    const parsed = z.object({ def: z.object({ name: z.string().min(1) }) }).safeParse({ def: { name: '' } })
    expect(formatZodError(parsed.error!, commonFieldLabel)).toBe('名称不能为空')
  })
  it('缺必填项与枚举取值无效', () => {
    const parsed = schema.safeParse({ name: 'a', url: 'https://x.dev', timeout: 1, type: 'ftp', headers: {}, oauth: {} })
    expect(formatZodError(parsed.error!, label)).toBe('类型取值无效（可选：stdio、http）；clientId需要字符串')
    const withInput = schema.safeParse({ name: 'a', url: 'https://x.dev', timeout: 1, type: 'stdio', headers: {}, oauth: {} }, { reportInput: true })
    expect(formatZodError(withInput.error!, label)).toBe('clientId缺少必填项')
  })
  it('默认字段名取路径末段；同文案去重', () => {
    const parsed = z.object({ a: z.string(), b: z.string() }).safeParse({ a: 1, b: 1 })
    expect(formatZodError(parsed.error!)).toBe('a需要字符串；b需要字符串')
  })
})
