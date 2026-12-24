/** 验证通用 Playwright 1.59.1 运行时选择器适配、构建资产读取、跨世界解耦与可点击元素兜底。 */
import { createRequire } from 'node:module'
import { runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { installDocumentQueries } from '../../../../../src/electron/main/browser/inspection/document.mjs'
import { loadBundledPlaywrightSource, PLAYWRIGHT_WORLD_NAME, toPlaywrightSelector } from '../../../../../src/electron/main/browser/inspection/playwright-runtime'

interface FakeDomWindow {
  document: unknown
  innerWidth: number
  innerHeight: number
  Element: { prototype: { checkVisibility: () => boolean } }
  HTMLElement: { prototype: { getBoundingClientRect: (this: { id?: string }) => Record<string, unknown> } }
  getInternalVMContext(): import('node:vm').Context
  close(): void
}
interface FakeJsdom {
  window: FakeDomWindow
  getInternalVMContext(): import('node:vm').Context
}
const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as { JSDOM: new (html: string, options?: { runScripts?: 'dangerously' | 'outside-only' }) => FakeJsdom }

describe('Playwright 1.59.1 通用注入运行时', () => {
  it('使用独立隔离世界名称（与 P3 拾取世界分离）', () => {
    expect(PLAYWRIGHT_WORLD_NAME).toBe('cogent-playwright-locator')
    expect(PLAYWRIGHT_WORLD_NAME).not.toBe('cogent-browser-reference')
  })

  it('统一选择器语法适配为 Playwright 1.59.1 internal 选择器', () => {
    expect(toPlaywrightSelector('label=Email Address')).toBe('internal:label="Email Address"')
    expect(toPlaywrightSelector('testid=signup-btn')).toBe('internal:testid=[data-testid="signup-btn"]')
    expect(toPlaywrightSelector('text=提交')).toBe('internal:text="提交"')
    expect(toPlaywrightSelector('role=button[name="Submit"i]')).toBe('internal:role=button[name="Submit"i]')
    expect(toPlaywrightSelector('css=#login > button')).toBe('css=#login > button')
    expect(toPlaywrightSelector('aria-ref=e12')).toBe('aria-ref=e12')
    expect(() => toPlaywrightSelector('   ')).toThrow()
  })

  it('可读取构建期输出的 assets/pw-injected.js 且包含关键内核符号', () => {
    const source = loadBundledPlaywrightSource()
    expect(source.length).toBeGreaterThan(100_000)
    expect(source).toContain('incrementalAriaSnapshot')
    expect(source).toContain('expectHitTarget')
  })

  it('document.mjs 可点击兜底去重：排除 CSS 继承、含原生按钮卡片与私密区，保留独立导航项/onclick/tabindex=0', () => {
    const dom = new JSDOM(`<!doctype html><body>
      <ul style="cursor: pointer">
        <li id="nav-msg" style="cursor: pointer"><p style="cursor: pointer">消息</p></li>
        <li id="nav-contact"><p>通讯录</p></li>
      </ul>
      <div id="card-with-btn" style="cursor: pointer">
        <span style="cursor: pointer">报销单</span>
        <button id="real-del">删除</button>
      </div>
      <div id="priv-click" data-cogent-private style="cursor: pointer">私密操作</div>
      <div id="explicit-onclick" onclick="void 0">点击展开</div>
      <div id="tab-zero" tabindex="0">键盘聚焦项</div>
      <div id="tab-neg" tabindex="-1">仅脚本聚焦项</div>
      <div id="huge-wrap" style="cursor: pointer">超大容器</div>
      <button id="native-save">保存</button>
    </body>`, { runScripts: 'outside-only' })
    const { window } = dom
    Object.defineProperty(window, 'innerWidth', { value: 1000 })
    Object.defineProperty(window, 'innerHeight', { value: 800 })
    window.Element.prototype.checkVisibility = () => true
    window.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.id === 'huge-wrap') return { x: 0, y: 0, width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600, toJSON: () => ({}) }
      return { x: 10, y: 10, width: 80, height: 32, top: 10, left: 10, right: 90, bottom: 42, toJSON: () => ({}) }
    }
    try {
      const api = runInContext(
        `(${installDocumentQueries.toString()})()`,
        dom.getInternalVMContext()
      ) as { commands: { controls: () => { elements: Array<{ tag: string; name: string; key: string; clickable?: boolean }> } } }
      const els = api.commands.controls().elements
      const byName = new Map(els.map(e => [e.name, e]))
      expect(byName.get('删除')?.clickable).toBeUndefined()
      expect(byName.get('保存')?.clickable).toBeUndefined()
      expect(byName.get('消息')).toMatchObject({ tag: 'li', key: 'id=nav-msg', clickable: true })
      expect(byName.get('通讯录')).toMatchObject({ tag: 'li', key: 'id=nav-contact', clickable: true })
      expect(els.filter(e => e.name === '消息')).toHaveLength(1)
      expect(els.some(e => e.key === 'id=card-with-btn')).toBe(false)
      expect(byName.get('报销单')).toBeUndefined()
      expect(byName.get('私密操作')).toBeUndefined()
      expect(byName.get('仅脚本聚焦项')).toBeUndefined()
      expect(byName.get('超大容器')).toBeUndefined()
      expect(byName.get('点击展开')).toMatchObject({ tag: 'div', clickable: true })
      expect(byName.get('键盘聚焦项')).toMatchObject({ tag: 'div', clickable: true })
    } finally {
      window.close()
    }
  })
})
