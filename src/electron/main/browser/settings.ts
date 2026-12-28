/** 浏览器站点策略由 main 单写，初始化失败不悄悄覆盖旧数据。 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { ensureDir, storageRoot, writeFileAtomic } from '../storage-root'
import { desktopInstance, instanceDisposer } from '../application/context'
import type { BrowserPermissionDecision, BrowserSitePermission } from '../../../shared/browser'

const schema = z.object({
  version: z.literal(1),
  permissions: z.record(z.string(), z.enum(['allow', 'deny'])),
  search: z.enum(['bing', 'google', 'duckduckgo']).default('bing'),
  aiControlEnabled: z.boolean().default(true),
  im3BrowserEnabled: z.boolean().default(false),
  im3PreviewButtonEnabled: z.boolean().default(false),
  defaultOpenBrowser: z.enum(['builtin', 'chrome', 'edge']).default('builtin')
})

const sharedByRoot = new Map<string, BrowserSettings>()

export class BrowserSettings {
  private data: z.infer<typeof schema>
  private readonly path: string
  private readonly listeners = new Set<() => void>()
  constructor(root = storageRoot()) {
    this.path = join(root, 'browser-settings.json')
    this.data = existsSync(this.path)
      ? schema.parse(JSON.parse(readFileSync(this.path, 'utf8')) as unknown)
      : { version: 1, permissions: {}, search: 'bing', aiControlEnabled: true, im3BrowserEnabled: false, im3PreviewButtonEnabled: false, defaultOpenBrowser: 'builtin' }
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private persist(next: z.infer<typeof schema>, notify = false): void {
    ensureDir(dirname(this.path))
    writeFileAtomic(this.path, JSON.stringify(next, null, 2))
    this.data = next
    if (notify) for (const listener of [...this.listeners]) listener()
  }
  get(origin: string, permission: string, mediaTypes: readonly string[] = []): BrowserPermissionDecision {
    if (permission === 'media' && mediaTypes.length) {
      const decisions = mediaTypes.map(type => this.data.permissions[`${origin}|media|${type}`] ?? 'ask')
      return decisions.includes('deny') ? 'deny' : decisions.every(value => value === 'allow') ? 'allow' : 'ask'
    }
    return this.data.permissions[`${origin}|${permission}`] ?? 'ask'
  }
  list(origin: string): BrowserSitePermission[] {
    return Object.entries(this.data.permissions).filter(([key]) => key.startsWith(`${origin}|`)).map(([key, decision]) => ({ origin, permission: key.slice(origin.length + 1), decision }))
  }
  set(origin: string, permission: string, decision: BrowserPermissionDecision, mediaTypes: readonly string[] = []): void {
    const permissions = { ...this.data.permissions }
    const keys = permission === 'media' && mediaTypes.length ? mediaTypes.map(type => `${origin}|media|${type}`) : [`${origin}|${permission}`]
    for (const key of keys) { if (decision === 'ask') delete permissions[key]; else permissions[key] = decision }
    this.persist({ ...this.data, permissions })
  }
  search(value?: 'bing' | 'google' | 'duckduckgo'): 'bing' | 'google' | 'duckduckgo' {
    if (value !== undefined) this.persist({ ...this.data, search: value })
    return this.data.search
  }
  /** 总开关：允许 AI 操作浏览器（默认开）。关闭后停止内置与 IM3 全部浏览器控制。 */
  aiControl(value?: boolean): boolean {
    if (value !== undefined && value !== this.data.aiControlEnabled) this.persist({ ...this.data, aiControlEnabled: value }, true)
    return this.data.aiControlEnabled
  }
  /** IM3 子开关：允许 AI 查看与操作 IM3 业务页（默认关）。仅影响 IM3，不影响内置页。 */
  im3Browser(value?: boolean): boolean {
    if (value !== undefined && value !== this.data.im3BrowserEnabled) {
      this.persist({ ...this.data, im3BrowserEnabled: value }, true)
    }
    return this.data.im3BrowserEnabled
  }
  /** 顶部栏 IM 页面预览按钮开关（默认关；仅影响 UI 常驻入口，不影响 AI 工具、im3-guide 或 /im 命令）。 */
  im3PreviewButton(value?: boolean): boolean {
    if (value !== undefined && value !== this.data.im3PreviewButtonEnabled) {
      this.persist({ ...this.data, im3PreviewButtonEnabled: value }, true)
    }
    return this.data.im3PreviewButtonEnabled
  }
  /** AI 新开网页默认使用的浏览器（仅影响未指定目标的新开任务，不影响手动点链接）。 */
  defaultOpenBrowser(value?: 'builtin' | 'chrome' | 'edge'): 'builtin' | 'chrome' | 'edge' {
    if (value !== undefined && value !== this.data.defaultOpenBrowser) {
      this.persist({ ...this.data, defaultOpenBrowser: value }, true)
    }
    return this.data.defaultOpenBrowser
  }
}

/** Main 单写共享实例（按 storageRoot 隔离，适配独立版与 IM3 多账号实例）。 */
export function sharedBrowserSettings(root = storageRoot()): BrowserSettings {
  let instance = sharedByRoot.get(root)
  if (!instance) {
    instance = new BrowserSettings(root)
    sharedByRoot.set(root, instance)
    if (desktopInstance() !== undefined) {
      const created = instance
      instanceDisposer(() => { if (sharedByRoot.get(root) === created) sharedByRoot.delete(root) })
    }
  }
  return instance
}
