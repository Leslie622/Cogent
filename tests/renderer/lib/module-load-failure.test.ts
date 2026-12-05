/** isModuleLoadFailure —— 只认动态 import 失败的浏览器报文，普通呈现错误不误判 */
import { describe, expect, it } from 'vitest'
import { isModuleLoadFailure } from '@/lib/module-load-failure'

describe('isModuleLoadFailure', () => {
  it('Chromium / Firefox / Safari 的动态 import 失败报文', () => {
    expect(isModuleLoadFailure(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:5173/@fs/D:/app/node_modules/.vite/deps/highlighted-body-abc.js'))).toBe(true)
    expect(isModuleLoadFailure(new TypeError('error loading dynamically imported module'))).toBe(true)
    expect(isModuleLoadFailure(new TypeError('Importing a module script failed.'))).toBe(true)
  })
  it('普通呈现错误、无 message 的值与空值不误判', () => {
    expect(isModuleLoadFailure(new Error('插件解析失败'))).toBe(false)
    expect(isModuleLoadFailure(new TypeError('Failed to fetch'))).toBe(false)
    expect(isModuleLoadFailure('Failed to fetch dynamically imported module')).toBe(false)
    expect(isModuleLoadFailure({ message: 1 })).toBe(false)
    expect(isModuleLoadFailure(null)).toBe(false)
    expect(isModuleLoadFailure(undefined)).toBe(false)
  })
})
