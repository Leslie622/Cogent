/** 开发准备只触发 Vite 转换；显式等待依赖结果，不把首次 crawl 空闲当就绪。 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createServer } from 'vite'
import { preparePluginRenderer } from '../../scripts/plugin/renderer-warmup.mjs'

afterEach(() => { vi.useRealTimers() })

test('入口转换和静态依赖排空均结束后才完成准备', async () => {
  let finishEntry!: (value: { code: string }) => void
  let finishImports!: () => void
  const client = {
    transformRequest: vi.fn().mockResolvedValue({ code: '' }).mockImplementationOnce(() => new Promise<{ code: string }>(resolve => { finishEntry = resolve })),
    waitForRequestsIdle: vi.fn(() => new Promise<void>(resolve => { finishImports = resolve })),
    moduleGraph: { idToModuleMap: new Map([['/entry', {}], ['/dependency', {}]]), getModuleByUrl: vi.fn().mockResolvedValue({ type: 'js', importedModules: [] }) }
  }
  let completed = false
  const preparing = preparePluginRenderer({ environments: { client } }).then(result => { completed = true; return result })
  expect(client.transformRequest).toHaveBeenCalledExactlyOnceWith('/src/main.tsx')
  expect(client.waitForRequestsIdle).not.toHaveBeenCalled()
  finishEntry({ code: 'import "./dependency"' })
  await Promise.resolve()
  expect(client.waitForRequestsIdle).toHaveBeenCalledOnce()
  expect(completed).toBe(false)
  finishImports()
  expect(await preparing).toMatchObject({ modules: 2 })
})

test('入口不存在或转换失败时拒绝准备，不假报成功', async () => {
  const client = { transformRequest: vi.fn().mockResolvedValue(null), waitForRequestsIdle: vi.fn(), moduleGraph: { idToModuleMap: new Map(), getModuleByUrl: vi.fn() } }
  await expect(preparePluginRenderer({ environments: { client } })).rejects.toThrow('无法预转换')
  expect(client.waitForRequestsIdle).not.toHaveBeenCalled()
  client.transformRequest.mockRejectedValue(new Error('broken renderer import'))
  await expect(preparePluginRenderer({ environments: { client } })).rejects.toThrow('broken renderer import')
})

test('静态导入失败向上传递；准备完成或失败均释放期限定时器', async () => {
  vi.useFakeTimers()
  const client = { transformRequest: vi.fn().mockResolvedValue({ code: '' }), waitForRequestsIdle: vi.fn().mockRejectedValue(new Error('imports failed')), moduleGraph: { idToModuleMap: new Map(), getModuleByUrl: vi.fn().mockResolvedValue({ type: 'js', importedModules: [] }) } }
  await expect(preparePluginRenderer({ environments: { client } })).rejects.toThrow('imports failed')
  expect(vi.getTimerCount()).toBe(0)
  client.waitForRequestsIdle.mockResolvedValue(undefined)
  await expect(preparePluginRenderer({ environments: { client } })).resolves.toMatchObject({ modules: 0 })
  expect(vi.getTimerCount()).toBe(0)
})

test('入口或首次 crawl 永不结束时有明确超时，不假报已就绪', async () => {
  vi.useFakeTimers()
  for (const stalled of ['entry', 'imports']) {
    const client = {
      transformRequest: vi.fn(() => stalled === 'entry' ? new Promise<{ code: string }>(() => {}) : Promise.resolve({ code: '' })),
      waitForRequestsIdle: vi.fn(() => new Promise<void>(() => {})),
      moduleGraph: { idToModuleMap: new Map(), getModuleByUrl: vi.fn() }
    }
    const failed = expect(preparePluginRenderer({ environments: { client } })).rejects.toThrow('预转换超时')
    await vi.advanceTimersByTimeAsync(120_000)
    await failed
    expect(vi.getTimerCount()).toBe(0)
  }
})

test('空闲信号已结束时仍等待依赖，循环去重且限制并发', async () => {
  const urls = Array.from({ length: 37 }, (_, index) => `/dependency-${index}.js`)
  let active = 0
  let peak = 0
  const client = {
    transformRequest: vi.fn(async () => {
      active++; peak = Math.max(peak, active)
      await Promise.resolve()
      active--
      return { code: '' }
    }),
    waitForRequestsIdle: vi.fn().mockResolvedValue(undefined),
    moduleGraph: {
      idToModuleMap: new Map(),
      getModuleByUrl: vi.fn((url: string) => Promise.resolve({ type: 'js' as const, importedModules: (url === '/src/main.tsx' ? urls : ['/src/main.tsx']).map(url => ({ url })) }))
    }
  }
  await preparePluginRenderer({ environments: { client } })
  expect(client.transformRequest).toHaveBeenCalledTimes(39)
  expect(peak).toBe(16)
  client.transformRequest.mockRejectedValueOnce(new Error('late dependency failure'))
  await expect(preparePluginRenderer({ environments: { client } })).rejects.toThrow('late dependency failure')
})

test('只转换CSS入口，不将已合并的样式依赖脱离主题单独转换', async () => {
  const client = {
    transformRequest: vi.fn<(url: string) => Promise<{ code: string }>>().mockResolvedValue({ code: '' }), waitForRequestsIdle: vi.fn().mockResolvedValue(undefined),
    moduleGraph: { idToModuleMap: new Map(), getModuleByUrl: vi.fn((url: string) => Promise.resolve({
      // JS import 的 CSS 在 Vite 中也是 js 类型，仍不能遍历已合并的 @import。
      type: 'js' as const,
      importedModules: [{ url: url.endsWith('.css') ? '/internal-theme.css' : '/globals.css' }]
    })) }
  }
  await preparePluginRenderer({ environments: { client } })
  expect(client.transformRequest.mock.calls.map(([url]) => url)).toEqual(['/src/main.tsx', '/src/main.tsx', '/globals.css'])
})

test('真实 Vite 转换完整依赖后才返回；子依赖缺文件拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cogent-plugin-renderer-warmup-'))
  const cacheDir = join(root, '.vite-cache')
  await writeFile(join(root, 'entry.js'), 'import { value } from "./dependency.js";globalThis.__cogentWarmupExecuted = value')
  await writeFile(join(root, 'dependency.js'), 'export const value = 42')
  const server = await createServer({ root, cacheDir, configFile: false, logLevel: 'silent',
    server: { middlewareMode: true, preTransformRequests: false }, optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{ name: 'test-entry', resolveId(id) { if (id === '/src/main.tsx') return join(root, 'entry.js') } }] })
  try {
    const prepared = await preparePluginRenderer(server)
    expect(prepared.modules).toBeGreaterThanOrEqual(2)
    const dependency = await server.environments.client.moduleGraph.getModuleByUrl('/dependency.js')
    expect(dependency?.transformResult?.code).toContain('42')
    expect('__cogentWarmupExecuted' in globalThis).toBe(false)
    await writeFile(join(root, 'dependency.js'), 'import "./missing.js";export const value = 42')
    server.environments.client.moduleGraph.invalidateAll()
    await expect(preparePluginRenderer(server)).rejects.toThrow()
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
