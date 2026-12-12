/** 持久引用源扫描：引用只认转录里实际存在的 ID；任一源读不了就不把未知引用集合当空集。 */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const blocked = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    createReadStream: (path: string, options: unknown) => {
      // 指定路径读不了：Windows 上改权限拦不住当前用户，只能在读取入口上模拟
      if (blocked.path !== '' && String(path).includes(blocked.path)) throw new Error('EACCES: permission denied')
      return actual.createReadStream(path, options as never)
    }
  }
})
import { referencedRenderIds, transcriptMentions, transcriptSourceRoots } from '../../../../src/host/runtime/html-render/retention'

const roots: string[] = []
afterEach(async () => { blocked.path = ''; await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
async function fixture() {
  const hostRoot = await mkdtemp(join(tmpdir(), 'cogent-html-refs-')); roots.push(hostRoot)
  const write = async (relative: string, text: string) => {
    const file = join(hostRoot, relative)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, text)
    return file
  }
  return { hostRoot, write }
}
const id = randomUUID

it('三组转录目录都算引用源：嵌套目录、归档与损坏的转录也在内，其他扩展名不算', async () => {
  const { hostRoot, write } = await fixture()
  const kept = [id(), id(), id(), id()], unreferenced = id()
  await write(join('sessions', 'old-layout', 'a.jsonl'), `{"x":"${kept[0]}"}`)
  await write(join('pi', 'sessions', 's1', 'b.json'), kept[1])
  await write(join('pi', 'sessions', 's1', 'archive.jsonl.1'), kept[2])
  await write(join('pi', 'subagents', 'deep', 'deeper', 'c.corrupt'), kept[3])
  await write(join('pi', 'sessions', 's1', 'notes.txt'), unreferenced)
  await mkdir(join(hostRoot, 'pi', 'sessions', 's1', 'dir.jsonl'), { recursive: true })
  expect(transcriptSourceRoots(hostRoot).map((root) => root.slice(hostRoot.length + 1))).toEqual([join('sessions'), join('pi', 'sessions'), join('pi', 'subagents')])
  const result = await referencedRenderIds(transcriptSourceRoots(hostRoot), [...kept, unreferenced])
  expect([...result.ids].sort()).toEqual([...kept].sort())
  expect(result).toMatchObject({ complete: true, problems: [] })
  // 没有候选时不读任何源；目录都不存在时空集且完整
  expect(await referencedRenderIds(transcriptSourceRoots(hostRoot), [])).toEqual({ ids: new Set(), complete: true, problems: [] })
  expect(await referencedRenderIds([join(hostRoot, 'missing')], [id()])).toEqual({ ids: new Set(), complete: true, problems: [] })
})

it('ID 跨读取块边界也能认出；候选集合先拍快照，大小写不敏感', async () => {
  const { hostRoot, write } = await fixture()
  const straddling = [id(), id(), id(), id()]
  // 四个 ID 分别从 64 KiB 边界之前 6、18、30、34 个字符处开始：无论块在哪里断开都有跨块的
  let text = '', at = 0
  for (const [index, value] of straddling.entries()) {
    const start = 64 * 1024 * (index + 1) - [6, 18, 30, 34][index]
    text += 'x'.repeat(start - at) + value
    at = start + value.length
  }
  await write(join('pi', 'sessions', 's1', 'big.jsonl'), text)
  const candidates = straddling.map((value) => value.toUpperCase())
  const scanning = referencedRenderIds(transcriptSourceRoots(hostRoot), candidates)
  candidates.push(id())
  expect(await scanning).toEqual({ ids: new Set(straddling), complete: true, problems: [] })
})

it('任一源读不了时引用集合不完整，调用方据此保留全部；扫描可被叫停', async () => {
  const { hostRoot, write } = await fixture()
  const first = id(), second = id()
  await write(join('pi', 'sessions', 's1', 'locked.jsonl'), first)
  await write(join('pi', 'subagents', 's2', 'ok.jsonl'), second)
  blocked.path = 'locked.jsonl'
  const result = await referencedRenderIds(transcriptSourceRoots(hostRoot), [first, second])
  expect(result.ids).toEqual(new Set([second]))
  expect(result.complete).toBe(false)
  expect(result.problems).toHaveLength(1)
  expect(result.problems[0]).toContain('locked.jsonl')
  expect(result.problems[0]).toContain('EACCES')
  blocked.path = ''
  expect(await referencedRenderIds(transcriptSourceRoots(hostRoot), [first, second])).toMatchObject({ ids: new Set([first, second]), complete: true })
  expect(await referencedRenderIds(transcriptSourceRoots(hostRoot), [first], () => true)).toEqual({ ids: new Set(), complete: true, problems: [] })
})

it('源目录里有链接时无法确认完整引用集合', async () => {
  const { hostRoot, write } = await fixture()
  const value = id()
  const target = await write(join('elsewhere', 'real.jsonl'), value)
  const link = join(hostRoot, 'pi', 'sessions', 'link.jsonl')
  await mkdir(join(link, '..'), { recursive: true })
  try { await symlink(target, link, 'file') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return; throw error }
  const result = await referencedRenderIds(transcriptSourceRoots(hostRoot), [value])
  expect(result).toEqual({ ids: new Set(), complete: false, problems: [expect.stringContaining('持久引用源包含链接')] })
})

it('单份转录是否实际提到某个 ID：大小写不敏感、跨块也算；读不了按没有算', async () => {
  const { hostRoot, write } = await fixture()
  const value = id()
  const file = await write(join('pi', 'sessions', 'fork', 'session.jsonl'), 'x'.repeat(64 * 1024 * 2 - 10) + value.toUpperCase() + 'y'.repeat(100))
  expect(await transcriptMentions(file, value)).toBe(true)
  expect(await transcriptMentions(file, id())).toBe(false)
  expect(await transcriptMentions(join(hostRoot, 'missing.jsonl'), value)).toBe(false)
  blocked.path = 'session.jsonl'
  expect(await transcriptMentions(file, value)).toBe(false)
})
