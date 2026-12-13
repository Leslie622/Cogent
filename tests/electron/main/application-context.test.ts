/** 同一 Main 中的插件路径依上下文隔离；异步并发不能借改全局环境串号。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { desktopInstance, inDesktopInstance, instanceDisposer, type DesktopInstance } from '../../../src/electron/main/application/context'
import { ensureRoot, storageRoot, writeFileAtomic } from '../../../src/electron/main/storage-root'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(id: string): DesktopInstance {
  const root = mkdtempSync(join(tmpdir(), `cogent-context-${id}-`)); roots.push(root)
  return {
    dataRoot: join(root, 'data'), resourcesRoot: join(root, 'resources'),
    mainRoot: join(root, 'main'), rendererRoot: join(root, 'renderer'),
    desktopUserData: join(root, 'desktop'), partitionPrefix: id,
    signal: new AbortController().signal, contents: new Set(), handlers: new Map(), disposers: [],
    uiSession: {} as DesktopInstance['uiSession'],
    getContainer: () => null, controlWindow: () => {}, openWindow: () => Promise.resolve(),
    focus: () => Promise.resolve(), trackChild: () => {}, withModal: (_contents, operation) => operation()
  }
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
it('插件根优先于独立版环境，完成后恢复独立根且不改 process.env/cwd', () => {
  const previousEnv = { ...process.env }
  const cwd = process.cwd()
  const standalone = storageRoot()
  const a = fixture('a')
  inDesktopInstance(a, () => {
    expect(desktopInstance()).toBe(a)
    expect(storageRoot()).toBe(a.dataRoot)
    ensureRoot()
    writeFileAtomic(join(storageRoot(), 'settings.json'), '{"plugin":"a"}')
  })
  expect(readFileSync(join(a.dataRoot, 'settings.json'), 'utf8')).toBe('{"plugin":"a"}')
  expect(desktopInstance()).toBeUndefined()
  expect(storageRoot()).toBe(standalone)
  expect(process.env).toEqual(previousEnv)
  expect(process.cwd()).toBe(cwd)
})
it('两个异步实例交错恢复时各自只写自己的数据根', async () => {
  const a = fixture('a'), b = fixture('b')
  const gateA = gate(), gateB = gate()
  const run = (instance: DesktopInstance, boundary: ReturnType<typeof gate>, value: string) => inDesktopInstance(instance, async () => {
    ensureRoot()
    await boundary.promise
    expect(desktopInstance()).toBe(instance)
    expect(storageRoot()).toBe(instance.dataRoot)
    await new Promise<void>(resolve => setImmediate(resolve))
    writeFileAtomic(join(storageRoot(), 'same-name.json'), value)
  })
  const first = run(a, gateA, 'a'), second = run(b, gateB, 'b')
  gateB.release(); await second
  gateA.release(); await first
  expect(readFileSync(join(a.dataRoot, 'same-name.json'), 'utf8')).toBe('a')
  expect(readFileSync(join(b.dataRoot, 'same-name.json'), 'utf8')).toBe('b')
  expect(desktopInstance()).toBeUndefined()
})
it('嵌套实例抛错只恢复上一层；资源释放登记精确归属当前实例', () => {
  const a = fixture('a'), b = fixture('b')
  const releaseA = () => {}, releaseB = () => {}
  inDesktopInstance(a, () => {
    instanceDisposer(releaseA)
    expect(() => inDesktopInstance(b, () => {
      instanceDisposer(releaseB)
      expect(storageRoot()).toBe(b.dataRoot)
      throw new Error('activation failed')
    })).toThrow('activation failed')
    expect(storageRoot()).toBe(a.dataRoot)
  })
  expect(a.disposers).toEqual([releaseA])
  expect(b.disposers).toEqual([releaseB])
  expect(desktopInstance()).toBeUndefined()
})
