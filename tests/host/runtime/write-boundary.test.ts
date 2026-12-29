/** 审批规则按真实目录匹配；真实软链接/Windows Junction 不能把持久许可带到根外。 */
import { join, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { matchingWriteRoots } from '../../../src/host/runtime/write-boundary'
import { ApprovalRegistry } from '../../../src/host/runtime/approvals'

const temporary: string[] = []
afterEach(() => { for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true }) })
function directories() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-write-boundary-')))
  temporary.push(root)
  const one = join(root, 'Source'), two = join(root, 'second')
  mkdirSync(one); mkdirSync(two)
  return { root, one, two }
}
const linkDirectory = (target: string, path: string): void => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')

it('保留目标所在的根，拒绝仅有同名前缀的兄弟路径', () => {
  const { one, two } = directories()
  expect(matchingWriteRoots('../second/file.txt', one, [one, two])).toEqual([two])
  expect(matchingWriteRoots(join(one + '-private', 'file.txt'), one, [one, two])).toEqual([])
  expect(matchingWriteRoots('.', one, [one, two])).toEqual([one])
  expect(matchingWriteRoots(pathToFileURL(join(two, 'file.txt')).href, one, [one])).toEqual([])
})

it('大小写比较遵循运行平台的路径规则', () => {
  const { one } = directories()
  const target = join(one.toLowerCase(), 'file.txt')
  expect(matchingWriteRoots(target, one, [one])).toEqual(process.platform === 'win32' ? [one] : [])
})

it('现有文件与多级未创建目标都解析真实祖先，根外目录链接不命中许可', () => {
  const { one, two } = directories()
  const link = join(one, 'escape')
  linkDirectory(two, link)
  writeFileSync(join(two, 'existing.txt'), 'outside')
  expect(matchingWriteRoots(join(link, 'existing.txt'), one, [one])).toEqual([])
  expect(matchingWriteRoots(join(link, 'new', 'deep', 'file.txt'), one, [one])).toEqual([])
  expect(matchingWriteRoots(join(one, 'new', 'deep', 'file.txt'), one, [one])).toEqual([one])
})

it('指向根内的目录链接与工作区根别名可匹配，返回原根供会话合同继续使用', () => {
  const { root, one } = directories()
  const inside = join(one, 'inside'), link = join(one, 'local'), alias = join(root, 'alias')
  mkdirSync(inside)
  linkDirectory(inside, link)
  linkDirectory(one, alias)
  expect(matchingWriteRoots(join(link, 'new', 'file.txt'), one, [one])).toEqual([one])
  expect(matchingWriteRoots(join(one, 'file.txt'), one, [alias])).toEqual([alias])
})

it('缺失根、悬空链接、文件充当祖先和无效路径均不自动沿用持久许可', () => {
  const { root, one } = directories()
  const dangling = join(one, 'dangling'), file = join(one, 'plain.txt')
  linkDirectory(join(root, 'missing-target'), dangling)
  writeFileSync(file, 'plain')
  expect(matchingWriteRoots(join(dangling, 'new.txt'), one, [one])).toEqual([])
  expect(matchingWriteRoots(join(file, 'new.txt'), one, [one])).toEqual([])
  expect(matchingWriteRoots(join(one, 'new.txt'), one, [join(root, 'missing-root')])).toEqual([])
  expect(matchingWriteRoots('bad\0path', one, [one])).toEqual([])
})

it('小写 file URI 不把根外 URL 当根内相对文件名', () => {
  const { one, two } = directories()
  const target = pathToFileURL(join(two, 'new file.txt')).href
  expect(matchingWriteRoots(target, one, [one])).toEqual([])
  expect(matchingWriteRoots(target, one, [one, two])).toEqual([two])
})

it.each(['FILE', 'FiLe'])('%s URI 不匹配持久许可，不能与 pi 的相对路径解析产生分歧', scheme => {
  const { one } = directories()
  const target = pathToFileURL(join(one, 'new file.txt')).href.replace(/^file/, scheme)
  expect(matchingWriteRoots(target, one, [one])).toEqual([])
})

it('edit 按候选解析检查真实边界，write 仍只检查原拼写', () => {
  const { one, two } = directories()
  writeFileSync(join(two, 'outside.md'), 'outside')
  linkDirectory(two, join(one, '会議 フォルダ'))
  expect(matchingWriteRoots('会議\u3000フォルダ/outside.md', one, [one], 'edit')).toEqual([])
  expect(matchingWriteRoots('会議\u3000フォルダ/outside.md', one, [one], 'write')).toEqual([one])
  expect(matchingWriteRoots(pathToFileURL(join(one, '会議\u3000フォルダ', 'outside.md')).href, one, [one], 'edit')).toEqual([])
})

it.skipIf(process.platform !== 'win32')('Windows 本地扩展前缀与大小写同身份，设备名与 ADS 不命中许可', () => {
  const { one } = directories()
  const namespaced = win32.toNamespacedPath(one)
  expect(matchingWriteRoots(join(namespaced, 'new.txt'), one, [one.toUpperCase()])).toEqual([one.toUpperCase()])
  expect(matchingWriteRoots(join(one, 'new.txt'), one, [namespaced])).toEqual([namespaced])
  for (const target of ['NUL.txt', 'CON', 'file.txt:stream', 'trailing.']) {
    expect(matchingWriteRoots(join(one, target), one, [one])).toEqual([])
  }
  expect(matchingWriteRoots('\\\\.\\NUL', one, [one])).toEqual([])
})

it('持久规则存真实位置，根别名幂等且重启后不会跟随根被替换成外部链接', () => {
  const { root, one, two } = directories()
  const alias = join(root, 'alias')
  linkDirectory(one, alias)
  const registry = new ApprovalRegistry(root)
  registry.add([alias], 'write')
  registry.add([one], 'write')
  const stored = JSON.parse(readFileSync(join(root, 'approvals.json'), 'utf8')) as { rules: Array<{ roots: string[] }> }
  const canonical = realpathSync.native(one)
  expect(stored.rules).toHaveLength(1)
  expect(stored.rules[0].roots).toEqual([process.platform === 'win32' ? canonical.toLowerCase() : canonical])
  expect(new ApprovalRegistry(root).allows([alias], 'write')).toBe(true)
  renameSync(one, join(root, 'moved'))
  linkDirectory(two, one)
  expect(registry.allows([one], 'write')).toBe(false)
  expect(new ApprovalRegistry(root).allows([one], 'write')).toBe(false)
})

it('无效根不能保存许可；旧盘链接别名不随当前链接重新解释为新授权', () => {
  const { root, one, two } = directories()
  const alias = join(root, 'alias')
  linkDirectory(two, alias)
  writeFileSync(join(root, 'approvals.json'), JSON.stringify({ version: 1, rules: [{ roots: [alias], kind: 'write', createdAt: 1 }] }))
  const registry = new ApprovalRegistry(root)
  expect(registry.allows([alias], 'write')).toBe(false)
  expect(() => registry.add([], 'write')).toThrow()
  expect(() => registry.add([join(root, 'missing')], 'write')).toThrow()
  expect(registry.allows([one], 'write')).toBe(false)
})
