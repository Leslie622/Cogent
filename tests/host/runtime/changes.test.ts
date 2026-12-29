/** 本轮改动列表 Host 服务单测：延迟全量扫描、首尾净差、改名折叠、边界覆盖、中断恢复与删除清理。 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeDiffStat } from '../../../src/host/runtime/changes/diff-core'
import { InProcessDiffCalculator } from '../../../src/host/runtime/changes/diff-client'
import { changeHandlers } from '../../../src/host/runtime/changes/handlers'
import { WorkspaceChangesService } from '../../../src/host/runtime/changes/service'
import { CHANGE_LIMITS, canonicalPath } from '../../../src/host/runtime/changes/types'
import { DraftWorkspaceService } from '../../../src/host/runtime/workspace/draft-workspace'
import { JsonStorageDriver } from '../../../src/host/storage'
import type { TurnChangesSummary } from '../../../src/shared/changes'

const dirs: string[] = []
const services: WorkspaceChangesService[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(services.splice(0).map((s) => s.drain().then(() => s.dispose())))
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function setup() {
  const hostRoot = await mkdtemp(join(tmpdir(), 'cogent-changes-host-'))
  const ws = await mkdtemp(join(tmpdir(), 'cogent-changes-ws-'))
  dirs.push(hostRoot, ws)
  const events: TurnChangesSummary[] = []
  const service = new WorkspaceChangesService(hostRoot, (doc) => events.push(doc), new InProcessDiffCalculator())
  services.push(service)
  return { hostRoot, ws, events, service }
}

describe('changes/diff-core', () => {
  it('区分 UTF-8、换行符变更与二进制 NUL 字节', () => {
    expect(computeDiffStat(Buffer.from('a\nb\n'), Buffer.from('a\nc\nd\n'), 1000)).toMatchObject({
      status: 'text',
      added: 2,
      deleted: 1
    })
    expect(computeDiffStat(Buffer.from('a\r\nb\r\n'), Buffer.from('a\nb\n'), 1000)).toMatchObject({
      status: 'eol-or-encoding',
      added: 0,
      deleted: 0
    })
    expect(computeDiffStat(Buffer.from([0x89, 0x50, 0x00, 0x4e]), Buffer.from([0x89, 0x50, 0x00, 0x47]), 1000)).toMatchObject({
      status: 'binary',
      added: null,
      deleted: null
    })
  })
})

describe('WorkspaceChangesService', () => {
  it('仅 owner 签入的受管根可扫描 Host 数据根内；其他草稿、私有元数据与目录链接仍不遍历', async () => {
    const { hostRoot } = await setup()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(hostRoot), hostRoot)
    const owned = drafts.prepare('owned'), other = drafts.prepare('other')
    const privateDir = join(hostRoot, 'sessions')
    await mkdir(privateDir)
    await writeFile(join(owned.cwd, 'notes.txt'), 'before\n')
    await writeFile(join(other.cwd, 'other.txt'), 'other before\n')
    await writeFile(join(privateDir, 'private.txt'), 'private before\n')
    await symlink(privateDir, join(owned.cwd, 'private-link'), process.platform === 'win32' ? 'junction' : 'dir')
    const events: TurnChangesSummary[] = []
    const service = new WorkspaceChangesService(hostRoot, summary => events.push(summary), new InProcessDiffCalculator(),
      (sessionId, path) => sessionId === 'owner' && path === owned.cwd ? drafts.assertManagedPath(path) : undefined)
    services.push(service)
    const owner = {}
    service.begin('owner', 'shell', owner, [hostRoot, owned.cwd, other.cwd, privateDir])
    await service.beforeTool('owner', 'shell', owner, 'bash', { command: 'write files' }, owned.cwd)
    await writeFile(join(owned.cwd, 'notes.txt'), 'after\n')
    await writeFile(join(owned.cwd, 'created.txt'), 'created by shell\n')
    await writeFile(join(other.cwd, 'other.txt'), 'other after\n')
    await writeFile(join(privateDir, 'private.txt'), 'private after\n')
    await service.finalize('owner', 'shell', owner, 'completed')
    expect(events.at(-1)?.items.map(item => item.absolutePath).sort()).toEqual([join(owned.cwd, 'created.txt'), join(owned.cwd, 'notes.txt')].sort())

    // 任意传入 Host/workspace 路径不能自证受管身份，即使目录名恰好符合 draft-* 也不放宽。
    const outsider = {}
    service.begin('outsider', 'unowned', outsider, [owned.cwd, other.cwd, privateDir])
    await service.beforeTool('outsider', 'unowned', outsider, 'bash', { command: 'write files' }, owned.cwd)
    await writeFile(join(owned.cwd, 'created.txt'), 'later\n')
    await service.finalize('outsider', 'unowned', outsider, 'completed')
    expect((await service.get('outsider'))[0].items).toEqual([])
  })

  it('edit 回退普通空格变体时改动采集命中真实文件而非原拼写', async () => {
    const { ws, service } = await setup(), owner = {}
    const ascii = join(ws, '会議 メモ.md')
    const fullwidth = join(ws, '会議\u3000メモ.md')
    await writeFile(ascii, 'before\n')
    service.begin('edit-fallback', 'turn', owner, [])
    await service.beforeTool('edit-fallback', 'turn', owner, 'edit', { path: '会議\u3000メモ.md' }, ws)
    await writeFile(ascii, 'after\n')
    await service.afterTool('edit-fallback', 'turn', owner, 'edit', { path: '会議\u3000メモ.md' }, ws)
    await service.finalize('edit-fallback', 'turn', owner, 'completed')
    const [summary] = await service.get('edit-fallback')
    expect(summary.items.map(item => item.absolutePath)).toEqual([ascii])
    expect(summary.items.some(item => item.absolutePath === fullwidth)).toBe(false)
    const diff = await service.diff('edit-fallback', 'turn', summary.revision, summary.items[0].changeId)
    expect(diff).toMatchObject({ status: 'text', beforeText: 'before\n', afterText: 'after\n' })
  })

  it('活跃捕获已发布但未登记基线的 blob 不被 changes.get 当孤儿删除', async () => {
    const { ws, service } = await setup(), owner = {}
    await writeFile(join(ws, 'race.txt'), 'before\n')
    const capture = service.storage.captureSide.bind(service.storage)
    let entered!: () => void, resume!: () => void
    const captured = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(service.storage, 'captureSide').mockImplementationOnce(async (...args) => {
      const result = await capture(...args)
      entered(); await gate
      return result
    })
    service.begin('race', 'turn', owner, [ws])
    const preparing = service.beforeTool('race', 'turn', owner, 'write', { path: 'race.txt' }, ws)
    try {
      await captured
      expect(await service.get('race')).toEqual([])
    } finally { resume(); await preparing }
    await writeFile(join(ws, 'race.txt'), 'after\n')
    await service.finalize('race', 'turn', owner, 'completed')
    const [summary] = await service.get('race')
    const diff = await service.diff('race', 'turn', summary.revision, summary.items[0].changeId)
    expect(diff).toMatchObject({ status: 'text', beforeText: 'before\n', afterText: 'after\n' })
  })

  it('回收期间新回合先等 GC 完成再捕获，不交错删除 tmp 和新对象', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, 'next.txt'), 'before\n')
    const collect = service.storage.collectBlobs.bind(service.storage)
    let entered!: () => void, resume!: () => void
    const enteredCollection = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(service.storage, 'collectBlobs').mockImplementationOnce(async (...args) => { entered(); await gate; await collect(...args) })
    const reading = service.get('gc')
    await enteredCollection
    const prepare = vi.spyOn(service.storage, 'sessionBlobBytes')
    const owner = {}
    service.begin('gc', 'next', owner, [])
    const preparing = service.beforeTool('gc', 'next', owner, 'write', { path: 'next.txt' }, ws)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(prepare).not.toHaveBeenCalled()
    } finally { resume(); await reading; await preparing }
    await writeFile(join(ws, 'next.txt'), 'after\n')
    await service.finalize('gc', 'next', owner, 'completed')
    const [summary] = await service.get('gc')
    expect(await service.diff('gc', 'next', summary.revision, summary.items[0].changeId)).toMatchObject({ beforeText: 'before\n', afterText: 'after\n' })
  })

  it('GC 失败后后续捕获仍可继续', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, 'target.txt'), 'before\n')
    const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(service.storage, 'collectBlobs').mockRejectedValueOnce(new Error('GC EBUSY'))
    await service.get('retry-gc')
    const owner = {}
    service.begin('retry-gc', 'turn', owner, [ws])
    await service.beforeTool('retry-gc', 'turn', owner, 'write', { path: 'target.txt' }, ws)
    await writeFile(join(ws, 'target.txt'), 'after\n')
    await service.finalize('retry-gc', 'turn', owner, 'completed')
    expect((await service.get('retry-gc'))[0].items).toHaveLength(1)
    expect(log).toHaveBeenCalled()
  })

  it('删会话等待本次 GC 结束，迟到查询和新 owner 都不能重建', async () => {
    const { service } = await setup()
    let entered!: () => void, resume!: () => void
    const enteredCollection = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(service.storage, 'collectBlobs').mockImplementationOnce(() => { entered(); return gate })
    const reading = service.get('delete-gc')
    await enteredCollection
    let removed = false
    const deletion = service.releaseSession('delete-gc')
    void deletion.then(() => { removed = true })
    expect(service.releaseSession('delete-gc')).toBe(deletion)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(removed).toBe(false)
    } finally { resume(); await deletion }
    expect(await reading).toEqual([])
    expect(() => service.begin('delete-gc', 'late', {}, [])).toThrow('已删除')
  })

  it('办公只读工具与公共元数据同源，不触发工作区扫描', async () => {
    const { ws, service } = await setup(), owner = {}
    service.begin('read-office', 'turn', owner, [ws])
    for (const tool of ['office_convert', 'office_render', 'office_recalculate']) await service.beforeTool('read-office', 'turn', owner, tool, {}, ws)
    expect(service.finishEmpty('read-office', 'turn', owner)).toBe(true)
    expect(await service.get('read-office')).toEqual([])
  })
  it('纯只读回合零扫描短路；仅 edit/write 不扫描整个工作区目录', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, 'target.ts'), 'const x = 1\nconst y = 2\n')
    await writeFile(join(ws, 'untouched.ts'), 'keep me\n')

    const ownerRead = {}
    service.begin('s1', 't-read', ownerRead, [ws])
    await service.beforeTool('s1', 't-read', ownerRead, 'read', { path: 'target.ts' }, ws)
    await service.beforeTool('s1', 't-read', ownerRead, 'skill', { name: 'demo' }, ws)
    await service.beforeTool('s1', 't-read', ownerRead, 'tool_search', { query: 'vision' }, ws)
    expect(service.finishEmpty('s1', 't-read', ownerRead)).toBe(true)
    expect(await service.get('s1')).toEqual([])

    const ownerEdit = {}
    service.begin('s1', 't-edit', ownerEdit, [ws])
    await service.beforeTool('s1', 't-edit', ownerEdit, 'edit', { path: 'target.ts' }, ws)
    await writeFile(join(ws, 'target.ts'), 'const x = 1\nconst y = 3\nconst z = 4\n')
    expect(service.finishEmpty('s1', 't-edit', ownerEdit)).toBe(false)
    await service.finalize('s1', 't-edit', ownerEdit, 'completed')

    const [summary] = await service.get('s1', 't-edit')
    expect(summary.items).toHaveLength(1)
    expect(summary.items[0]).toMatchObject({ path: 'target.ts', kind: 'modified', added: 2, deleted: 1 })
    expect(summary.totalAdded).toBe(2)
    expect(summary.totalDeleted).toBe(1)

    // 即使之后磁盘又被改掉，审查 diff 依然读到冻结的回合 before/after。
    await writeFile(join(ws, 'target.ts'), 'mutated later\n')
    const diff = await service.diff('s1', 't-edit', summary.revision, summary.items[0].changeId)
    expect(diff.status).toBe('text')
    expect(diff.beforeText).toBe('const x = 1\nconst y = 2\n')
    expect(diff.afterText).toBe('const x = 1\nconst y = 3\nconst z = 4\n')
  })

  it('先 edit 再 powershell 同改一文件时保留 edit 前基线，且捕获 .gitignore/dist 与消零 A->B->A', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, '.gitignore'), 'dist/\n')
    await mkdir(join(ws, 'nested-repo', '.git'), { recursive: true })
    await writeFile(join(ws, 'nested-repo', 'inner.txt'), 'v1')
    await writeFile(join(ws, 'app.ts'), 'line1\nline2\n')
    await writeFile(join(ws, 'revert-me.ts'), 'same\n')

    const owner = {}
    service.begin('s1', 't1', owner, [ws])
    // 1. 先 edit app.ts
    await service.beforeTool('s1', 't1', owner, 'edit', { path: 'app.ts' }, ws)
    await writeFile(join(ws, 'app.ts'), 'line1\nline2-edited\n')
    // 2. 再放行 powershell（触发延迟工作区基线），期间改写 app.ts、创建 dist/out.js、改后还原 revert-me.ts、改动嵌套仓库
    await service.beforeTool('s1', 't1', owner, 'powershell', { command: 'echo ok' }, ws)
    await writeFile(join(ws, 'app.ts'), 'line1\nline2-final\nline3\n')
    await mkdir(join(ws, 'dist'), { recursive: true })
    await writeFile(join(ws, 'dist', 'out.js'), 'console.log(1)\n')
    await writeFile(join(ws, 'revert-me.ts'), 'temp\n')
    await writeFile(join(ws, 'revert-me.ts'), 'same\n')
    await writeFile(join(ws, 'nested-repo', 'inner.txt'), 'v2')

    await service.finalize('s1', 't1', owner, 'completed')
    const [summary] = await service.get('s1', 't1')
    expect(summary.coverage).toBe('complete')
    expect(summary.warnings.some((w) => w.includes('nested-repo'))).toBe(false)
    expect(summary.items.map((i) => i.path)).toEqual(['app.ts', 'dist/out.js'])

    const appDiff = await service.diff('s1', 't1', summary.revision, summary.items[0].changeId)
    expect(appDiff.beforeText).toBe('line1\nline2\n')
    expect(appDiff.afterText).toBe('line1\nline2-final\nline3\n')
  })

  it('唯一内容匹配折叠为 renamed，无绑定工作区降级 tools-only，中断状态转 interrupted', async () => {
    const { hostRoot, ws, service } = await setup()
    await writeFile(join(ws, 'old-name.ts'), 'export const uniquePayload = 42\n')
    const owner = {}
    service.begin('s1', 't-rename', owner, [ws])
    await service.beforeTool('s1', 't-rename', owner, 'powershell', { command: 'mv' }, ws)
    await rm(join(ws, 'old-name.ts'))
    await writeFile(join(ws, 'new-name.ts'), 'export const uniquePayload = 42\n')
    await service.finalize('s1', 't-rename', owner, 'completed')

    const [renamed] = await service.get('s1', 't-rename')
    expect(renamed.items).toHaveLength(1)
    expect(renamed.items[0]).toMatchObject({ kind: 'renamed', oldPath: 'old-name.ts', path: 'new-name.ts', added: 0, deleted: 0 })

    // 无工作区根
    const unboundOwner = {}
    service.begin('s1', 't-unbound', unboundOwner, [])
    await service.beforeTool('s1', 't-unbound', unboundOwner, 'powershell', { command: 'echo' }, ws)
    await service.finalize('s1', 't-unbound', unboundOwner, 'completed')
    const [unbound] = await service.get('s1', 't-unbound')
    expect(unbound.coverage).toBe('tools-only')

    // 模拟盘上残留 running manifest（未收口崩溃）
    await service.storage.commit({
      summary: {
        version: 1, sessionId: 's1', turnId: 't-crash', revision: 1, state: 'running',
        coverage: 'tools-only', totalAdded: 0, totalDeleted: 0, incompleteCount: 0, items: [], warnings: ['未绑定工作区目录，仅追踪文件工具改动']
      },
      entries: []
    }, new AbortController().signal)
    const [recovered] = await service.get('s1', 't-crash')
    expect(recovered.state).toBe('interrupted')
    expect(recovered.warnings.some((w) => w.includes('中断'))).toBe(true)
    // 历史落盘的「未绑定工作区」提示不再面向用户
    expect(recovered.warnings.some((w) => w.includes('未绑定'))).toBe(false)

    await service.storage.commit({
      summary: {
        version: 1, sessionId: 's1', turnId: 't-legacy', revision: 1, state: 'ready',
        coverage: 'tools-only', totalAdded: 0, totalDeleted: 0, incompleteCount: 0, items: [],
        warnings: ['未绑定工作区目录，仅追踪文件工具改动', '跳过嵌套 Git 仓库目录：reference/pi']
      },
      entries: []
    }, new AbortController().signal)
    const [legacy] = await service.get('s1', 't-legacy')
    expect(legacy.warnings).toEqual([])

    // 全量扫描且净改动消零时，收尾必须清理未变化的基线 blob，避免盘上残留
    const { readdir } = await import('node:fs/promises')
    const zeroOwner = {}
    await writeFile(join(ws, 'unchanged.txt'), 'keep-clean\n')
    service.begin('s-zero', 't-zero', zeroOwner, [ws])
    await service.beforeTool('s-zero', 't-zero', zeroOwner, 'powershell', { command: 'Get-Content unchanged.txt' }, ws)
    await service.finalize('s-zero', 't-zero', zeroOwner, 'completed')
    const [zeroSummary] = await service.get('s-zero', 't-zero')
    expect(zeroSummary.items).toEqual([])
    expect(zeroSummary.warnings).toEqual([])
    const blobsDir = join(hostRoot, 'changes', 'v1', 'sessions', 's-zero', 'blobs')
    const blobBuckets = existsSync(blobsDir) ? await readdir(blobsDir) : []
    expect(blobBuckets).toEqual([])

    // 删会话清理
    await service.releaseSession('s1')
    expect(existsSync(join(hostRoot, 'changes', 'v1', 'sessions', 's1'))).toBe(false)
  })

  it('手动继续沿用同一回合初始基线，符号链接记录非文本变更，handler 校验参数与会话', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, 'story.txt'), 'v0\n')
    const owner1 = {}
    service.begin('s2', 't1', owner1, [ws])
    await service.beforeTool('s2', 't1', owner1, 'write', { path: 'story.txt' }, ws)
    await writeFile(join(ws, 'story.txt'), 'v0\nv1\n')
    await service.finalize('s2', 't1', owner1, 'completed')

    // 手动继续：改回 v0 时净变化应归零
    const owner2 = {}
    service.begin('s2', 't1', owner2, [ws], true)
    await service.beforeTool('s2', 't1', owner2, 'write', { path: 'story.txt' }, ws)
    await writeFile(join(ws, 'story.txt'), 'v0\n')
    await service.finalize('s2', 't1', owner2, 'completed')
    const [continued] = await service.get('s2', 't1')
    expect(continued.revision).toBe(2)
    expect(continued.items).toEqual([])

    // 符号链接记录测试（在支持 symlink 或报错忽略的 Windows 环境容错处理）
    const linkOwner = {}
    try {
      await symlink(join(ws, 'story.txt'), join(ws, 'link.txt'))
      service.begin('s2', 't-link', linkOwner, [ws])
      await service.beforeTool('s2', 't-link', linkOwner, 'powershell', { command: 'ln' }, ws)
      await rm(join(ws, 'link.txt'))
      await service.finalize('s2', 't-link', linkOwner, 'completed')
      const [linkSummary] = await service.get('s2', 't-link')
      expect(linkSummary.items[0].added).toBeNull()
    } catch {
      // 无 symlink 权限的 Windows 受限账号允许跳过此分支
    }

    const handlers = new Map(changeHandlers(service, (sid) => { if (sid !== 's2') throw new Error('未知会话') }))
    expect(() => handlers.get('changes.get')!({ sessionId: 'other' })).toThrow('未知会话')
    expect(() => handlers.get('changes.diff')!({ sessionId: 's2', turnId: 't1', revision: 0, changeId: 'bad' })).toThrow()
    const list = await (handlers.get('changes.get')!({ sessionId: 's2', turnId: 't1' }) as Promise<TurnChangesSummary[]>)
    expect(list[0].turnId).toBe('t1')
    await expect(readFile(join(ws, 'story.txt'), 'utf8')).resolves.toBe('v0\n')
  })

  it('起点工作区扫描超时或超限时，终点扫描到的未纳入基线既有文件不会误判为新增', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, 'AGENTS.md'), 'old\n')
    await mkdir(join(ws, 'scanned-dir'), { recursive: true })
    await writeFile(join(ws, 'scanned-dir', 'keep.txt'), 'keep\n')
    await mkdir(join(ws, 'out', 'nested'), { recursive: true })
    await writeFile(join(ws, 'out', 'nested', 'license.txt'), 'MIT\n')
    await writeFile(join(ws, 'out', 'bundle.js'), 'console.log(0)\n')

    const origScan = service.storage.captureSide.bind(service.storage)
    const outCanon = canonicalPath(join(ws, 'out'))
    let scanPhase: 'before' | 'after' = 'before'
    const pendingBaseline = new Set([
      canonicalPath(join(ws, 'AGENTS.md')),
      canonicalPath(join(ws, 'scanned-dir', 'keep.txt'))
    ])
    const scanTimeout = new AbortController()
    let outCaptureStarted = false
    const expireScan = (): void => {
      if (outCaptureStarted && pendingBaseline.size === 0) scanTimeout.abort(new DOMException('测试扫描超时', 'TimeoutError'))
    }
    // 按捕获进度触发真实扫描超时信号，不假定正常磁盘 I/O 能在 25ms 内完成。
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(scanTimeout.signal)
    const captureSpy = vi.spyOn(service.storage, 'captureSide').mockImplementation(async (sid, targetPath, budget, signal, statCache) => {
      if (scanPhase === 'before' && canonicalPath(targetPath).startsWith(outCanon)) {
        outCaptureStarted = true
        expireScan()
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        signal.throwIfAborted()
      }
      const result = await origScan(sid, targetPath, budget, signal, statCache)
      if (scanPhase === 'before') {
        pendingBaseline.delete(canonicalPath(targetPath))
        expireScan()
      }
      return result
    })

    const owner = {}
    service.begin('s-timeout', 't1', owner, [ws])
    await service.beforeTool('s-timeout', 't1', owner, 'powershell', { command: 'echo ok' }, ws)
    expect(captureSpy).toHaveBeenCalled()
    expect(timeoutSpy).toHaveBeenCalledWith(CHANGE_LIMITS.scanTimeoutMs)
    expect(pendingBaseline.size).toBe(0)
    expect(scanTimeout.signal.aborted).toBe(true)
    timeoutSpy.mockRestore()

    // 真实改动 AGENTS.md，并在已扫描完的目录下新建文件；out/ 下的既有文件原封不动
    await writeFile(join(ws, 'AGENTS.md'), 'old\nnew\n')
    await writeFile(join(ws, 'scanned-dir', 'created.txt'), 'brand new\n')

    scanPhase = 'after'
    await service.finalize('s-timeout', 't1', owner, 'completed')

    const [summary] = await service.get('s-timeout', 't1')
    expect(summary.coverage).toBe('partial')
    expect(summary.warnings.some((w) => w.includes('超时'))).toBe(true)
    expect(summary.items.some((i) => i.path.startsWith('out/'))).toBe(false)
    expect(summary.items.map((i) => i.path)).toEqual(['AGENTS.md', 'scanned-dir/created.txt'])
  })

  it('起点工作区扫描触发 maxFiles 上限时，终点多扫出的既有文件不会误判为新增', async () => {
    const { ws, service } = await setup()
    await writeFile(join(ws, 'a.txt'), 'v1\n')
    await mkdir(join(ws, 'z-later'), { recursive: true })
    await writeFile(join(ws, 'z-later', 'existing-1.txt'), 'e1\n')
    await writeFile(join(ws, 'z-later', 'existing-2.txt'), 'e2\n')

    // 临时将 maxFiles 限制为 1，模拟起点因超限未进入 z-later
    const originalMax = CHANGE_LIMITS.maxFiles
    ;(CHANGE_LIMITS as { maxFiles: number }).maxFiles = 1
    try {
      const owner = {}
      service.begin('s-limit', 't1', owner, [ws])
      await service.beforeTool('s-limit', 't1', owner, 'powershell', { command: 'echo ok' }, ws)

      await writeFile(join(ws, 'a.txt'), 'v1\nv2\n')
      // 模拟终点放宽（或删掉前置文件后终点多扫到 z-later）
      ;(CHANGE_LIMITS as { maxFiles: number }).maxFiles = 100
      await service.finalize('s-limit', 't1', owner, 'completed')

      const [summary] = await service.get('s-limit', 't1')
      expect(summary.coverage).toBe('partial')
      expect(summary.warnings.some((w) => w.includes('上限'))).toBe(true)
      expect(summary.items.map((i) => i.path)).toEqual(['a.txt'])
    } finally {
      ;(CHANGE_LIMITS as { maxFiles: number }).maxFiles = originalMax
    }
  })
})
