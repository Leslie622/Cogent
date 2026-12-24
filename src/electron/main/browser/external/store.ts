/** P6 外部浏览器账号隔离存储（按 storageRoot() 分文件持久化，不含任何运行态句柄或网页正文）。 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ensureRoot, storageRoot, writeFileAtomic } from '../../storage-root'
import type { ExtensionAuthStore, ExternalBrowserBrand } from './extension-bridge'

const profileMetaSchema = z.object({
  id: z.string().regex(/^prof-[a-f0-9]{12}$/),
  alias: z.string().max(64),
  browser: z.enum(['chrome', 'edge'])
})

const directEndpointSchema = z.object({
  id: z.string().regex(/^ep-[a-f0-9]{12}$/),
  label: z.string().min(1).max(64),
  url: z.string().min(1).max(512)
})

const isolatedProfileSchema = z.object({
  id: z.string().regex(/^iso-[a-f0-9]{12}$/),
  label: z.string().min(1).max(64),
  browser: z.enum(['chrome', 'edge'])
})

const schema = z.object({
  version: z.literal(1),
  tokens: z.record(z.string(), z.string().min(1)).default({}),
  profiles: z.record(z.string(), profileMetaSchema).default({}),
  selectedProfileByBrand: z.object({
    chrome: z.string().optional(),
    edge: z.string().optional()
  }).default({}),
  directEndpoints: z.array(directEndpointSchema).max(32).default([]),
  isolatedProfiles: z.array(isolatedProfileSchema).max(32).default([]),
  customPaths: z.object({
    chrome: z.string().max(1024).optional(),
    edge: z.string().max(1024).optional()
  }).default({})
})

export type ExternalProfileMeta = z.infer<typeof profileMetaSchema>
export type DirectEndpointRecord = z.infer<typeof directEndpointSchema>
export type IsolatedProfileRecord = z.infer<typeof isolatedProfileSchema>
type StoreData = z.infer<typeof schema>

const emptyData = (): StoreData => ({
  version: 1,
  tokens: {},
  profiles: {},
  selectedProfileByBrand: {},
  directEndpoints: [],
  isolatedProfiles: [],
  customPaths: {}
})

export class ExternalBrowserStore implements ExtensionAuthStore {
  private readonly filePath: string
  private data: StoreData

  constructor(private readonly root = storageRoot()) {
    this.filePath = join(root, 'external-browser.json')
    this.data = this.load()
  }

  get storageDir(): string {
    return this.root
  }

  private load(): StoreData {
    if (!existsSync(this.filePath)) return emptyData()
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
      const loaded = schema.parse(parsed)
      const selected = { ...loaded.selectedProfileByBrand }
      for (const brand of ['chrome', 'edge'] as const) {
        const id = selected[brand]
        if (id && !Object.hasOwn(loaded.tokens, id)) delete selected[brand]
      }
      return { ...loaded, selectedProfileByBrand: selected }
    } catch {
      console.warn('[external-browser] 配置文件读取失败，暂使用空内存态且不覆盖原文件')
      return emptyData()
    }
  }

  private save(next: StoreData): void {
    if (this.root === storageRoot()) ensureRoot()
    writeFileAtomic(this.filePath, JSON.stringify(next, null, 2), { mode: 0o600 })
    this.data = next
  }

  getToken(installId: string): string | undefined {
    return Object.hasOwn(this.data.tokens, installId) ? this.data.tokens[installId] : undefined
  }

  setToken(installId: string, token: string): void {
    this.save({ ...this.data, tokens: { ...this.data.tokens, [installId]: token } })
  }

  deleteToken(installId: string): void {
    const hasToken = Object.hasOwn(this.data.tokens, installId)
    const selectedProfileByBrand = { ...this.data.selectedProfileByBrand }
    let selectedChanged = false
    for (const brand of ['chrome', 'edge'] as const) {
      if (selectedProfileByBrand[brand] === installId) {
        delete selectedProfileByBrand[brand]
        selectedChanged = true
      }
    }
    if (!hasToken && !selectedChanged) return
    const tokens = { ...this.data.tokens }
    delete tokens[installId]
    this.save({ ...this.data, tokens, selectedProfileByBrand })
  }

  hasAnyToken(): boolean {
    return Object.keys(this.data.tokens).length > 0
  }

  ensureProfile(installId: string, browser: ExternalBrowserBrand): ExternalProfileMeta {
    const existing = Object.hasOwn(this.data.profiles, installId) ? this.data.profiles[installId] : undefined
    if (existing && existing.browser === browser) return existing
    const meta: ExternalProfileMeta = existing
      ? { ...existing, browser }
      : { id: `prof-${randomBytes(6).toString('hex')}`, alias: '', browser }
    this.save({ ...this.data, profiles: { ...this.data.profiles, [installId]: meta } })
    return meta
  }

  getProfile(installId: string): ExternalProfileMeta | undefined {
    return Object.hasOwn(this.data.profiles, installId) ? this.data.profiles[installId] : undefined
  }

  findInstallByProfileIdOrAlias(query: string, browser?: ExternalBrowserBrand): string | undefined {
    const trimmed = query.trim().toLowerCase()
    for (const [installId, meta] of Object.entries(this.data.profiles)) {
      if (browser && meta.browser !== browser) continue
      if (meta.id.toLowerCase() === trimmed || installId.toLowerCase() === trimmed) return installId
      if (meta.alias && meta.alias.trim().toLowerCase() === trimmed) return installId
    }
    return undefined
  }

  setAlias(installId: string, alias: string): ExternalProfileMeta | undefined {
    const current = this.getProfile(installId)
    if (!current) return undefined
    const next: ExternalProfileMeta = { ...current, alias: alias.trim().slice(0, 64) }
    this.save({ ...this.data, profiles: { ...this.data.profiles, [installId]: next } })
    return next
  }

  selectedProfile(browser: ExternalBrowserBrand): string | undefined {
    return this.data.selectedProfileByBrand[browser]
  }

  selectProfile(browser: ExternalBrowserBrand, installId: string | undefined): void {
    const selectedProfileByBrand = { ...this.data.selectedProfileByBrand }
    if (installId === undefined) delete selectedProfileByBrand[browser]
    else selectedProfileByBrand[browser] = installId
    this.save({ ...this.data, selectedProfileByBrand })
  }

  listDirectEndpoints(): DirectEndpointRecord[] {
    return this.data.directEndpoints.map(item => ({ ...item }))
  }

  addDirectEndpoint(label: string, url: string): DirectEndpointRecord {
    const record: DirectEndpointRecord = {
      id: `ep-${randomBytes(6).toString('hex')}`,
      label: label.trim().slice(0, 64),
      url: url.trim()
    }
    this.save({ ...this.data, directEndpoints: [...this.data.directEndpoints, record] })
    return record
  }

  removeDirectEndpoint(id: string): boolean {
    const next = this.data.directEndpoints.filter(item => item.id !== id)
    if (next.length === this.data.directEndpoints.length) return false
    this.save({ ...this.data, directEndpoints: next })
    return true
  }

  listIsolatedProfiles(): IsolatedProfileRecord[] {
    return this.data.isolatedProfiles.map(item => ({ ...item }))
  }

  addIsolatedProfile(label: string, browser: ExternalBrowserBrand): IsolatedProfileRecord {
    const record: IsolatedProfileRecord = {
      id: `iso-${randomBytes(6).toString('hex')}`,
      label: label.trim().slice(0, 64),
      browser
    }
    this.save({ ...this.data, isolatedProfiles: [...this.data.isolatedProfiles, record] })
    return record
  }

  removeIsolatedProfile(id: string): boolean {
    const next = this.data.isolatedProfiles.filter(item => item.id !== id)
    if (next.length === this.data.isolatedProfiles.length) return false
    this.save({ ...this.data, isolatedProfiles: next })
    return true
  }

  getCustomPath(browser: ExternalBrowserBrand): string | undefined {
    return this.data.customPaths[browser]
  }

  setCustomPath(browser: ExternalBrowserBrand, executablePath: string | undefined): void {
    const customPaths = { ...this.data.customPaths }
    const cleaned = executablePath?.trim()
    if (!cleaned) delete customPaths[browser]
    else customPaths[browser] = cleaned.slice(0, 1024)
    this.save({ ...this.data, customPaths })
  }
}
