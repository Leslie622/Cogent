/**
 * 受管默认会话工作目录回归（docs/模块/工作区与项目.md）—— 两层：
 * 1. DraftWorkspaceService 的目录身份与失败语义：首次准备、幂等复用、不同草稿隔离、
 *    reuse 只核对不创建、已交付目录被移走只报缺失不重建、记录损坏旁置、落盘失败不发布新目录；
 * 2. SessionManager / SessionStore 接管：无参创建分配受管目录并成为唯一根、draftId 幂等回执
 *    （重启后仍成立）、显式 cwd / 项目多根优先、历史无根会话原样保留、受管根放行办公工具而
 *    历史 roots: [] 会话拿到精确提示、创建失败撤回新目录。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RpcErrorCode } from '../../../src/protocol'
import { InspectStore, JsonStorageDriver } from '../../../src/host/storage'
import { ApprovalRegistry } from '../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../src/host/runtime/mcp/config'
import type { OfficeRuntimeOwner } from '../../../src/host/runtime/office/runtime-owner'
import { createOfficeTools } from '../../../src/host/runtime/office/tools'
import { ProjectRegistry } from '../../../src/host/runtime/project'
import { SessionManager } from '../../../src/host/runtime/session/manager'
import { AttachmentConfig } from '../../../src/host/runtime/attachments/config'
import { SkillStore } from '../../../src/host/runtime/skills/store'
import { assertDraftId, DRAFT_COLLECTION, DraftWorkspaceService } from '../../../src/host/runtime/workspace/draft-workspace'

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})
const newRoot = (): string => {
  // 目录名带中文与空格：Windows 下 join / stat / mkdir 的路径边界一并覆盖
  const dir = mkdtempSync(join(tmpdir(), 'cogent 草稿 workspace-'))
  roots.push(dir)
  return dir
}
const recordOf = (root: string, draftId: string): unknown => JSON.parse(readFileSync(join(root, DRAFT_COLLECTION, `${draftId}.json`), 'utf8'))

describe('DraftWorkspaceService', () => {
  it('首次准备建目录并写记录；同 draftId 幂等复用；不同草稿各自独立', () => {
    const root = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    const first = drafts.prepare('11111111-1111-4111-8111-111111111111')
    expect(first).toMatchObject({ created: true, draftId: '11111111-1111-4111-8111-111111111111' })
    expect(first.cwd).toBe(join(root, 'workspace', 'draft-11111111-1111-4111-8111-111111111111'))
    expect(statSync(first.cwd).isDirectory()).toBe(true)
    expect(recordOf(root, first.draftId)).toMatchObject({ version: 1, draftId: first.draftId })

    const again = drafts.prepare(first.draftId)
    expect(again).toMatchObject({ created: false, cwd: first.cwd })
    const reused = drafts.prepare(first.draftId, { reuse: true })
    expect(reused).toMatchObject({ created: false, cwd: first.cwd })

    const other = drafts.prepare('22222222-2222-4222-8222-222222222222')
    expect(other.created).toBe(true)
    expect(other.cwd).not.toBe(first.cwd)
    // 两个草稿同名文件互不覆盖
    writeFileSync(join(first.cwd, 'report.md'), '甲')
    writeFileSync(join(other.cwd, 'report.md'), '乙')
    expect(readFileSync(join(first.cwd, 'report.md'), 'utf8')).toBe('甲')
    expect(readFileSync(join(other.cwd, 'report.md'), 'utf8')).toBe('乙')
  })

  it('reuse=true 只核对不创建：未准备过报错且不留目录；准备过则原样返回', () => {
    const root = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    expect(() => drafts.prepare('never-prepared', { reuse: true })).toThrow('尚未准备')
    expect(existsSync(join(root, 'workspace'))).toBe(false)
    expect(existsSync(join(root, DRAFT_COLLECTION))).toBe(false)
    const prepared = drafts.prepare('never-prepared')
    expect(drafts.prepare('never-prepared', { reuse: true })).toMatchObject({ created: false, cwd: prepared.cwd })
  })

  it('已交付的目录被移走或变成普通文件：明确报错，绝不静默重建空目录冒充原目录', () => {
    const root = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    const { cwd, draftId } = drafts.prepare('gone-after-delivery')
    rmSync(cwd, { recursive: true, force: true })
    expect(() => drafts.prepare(draftId)).toThrow('不存在或已被移走')
    expect(() => drafts.prepare(draftId, { reuse: true })).toThrow('不存在或已被移走')
    expect(existsSync(cwd)).toBe(false)

    // 位置被普通文件占用：不是目录就报错，不 mkdir 也不当成可用
    writeFileSync(cwd, 'occupied')
    expect(() => drafts.prepare(draftId)).toThrow('被普通文件占用')
  })

  it('draftId 形状校验：路径分隔符、点段与空串在拼目录名之前拒绝', () => {
    const root = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    for (const bad of ['../escape', 'a/b', 'a\\b', '.', '..', 'a.b', '', 'x'.repeat(101), '草稿', 'A', 'Draft-1']) {
      let caught: unknown
      try { drafts.prepare(bad) } catch (error) { caught = error }
      expect(caught, JSON.stringify(bad)).toMatchObject({ code: RpcErrorCode.InvalidParams })
    }
    expect(() => assertDraftId('ok-id_1')).not.toThrow()
    expect(readdirSync(root)).toEqual([])
  })

  it('工作目录身份不接收大写变体，避免Windows同一目录对应两个草稿或会话', async () => {
    const root = newRoot()
    const { manager } = await newManager(root)
    try {
      const original = manager.create({ draftId: 'case-sensitive-id' })
      expect(() => manager.create({ draftId: 'CASE-SENSITIVE-ID' })).toThrow('小写字母')
      expect(() => manager.prepareDraft({ draftId: 'CASE-SENSITIVE-ID' })).toThrow('小写字母')
      expect(manager.list()).toHaveLength(1)
      expect(manager.create({ draftId: 'case-sensitive-id' })).toEqual(original)
    } finally { manager.disposeAll() }
  })

  it('上次写到一半崩溃（目录在、记录不在）：按目录事实补记录，不产生第二目录', () => {
    const root = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    const cwd = drafts.pathFor('crash-between-mkdir-and-record')
    mkdirSync(cwd, { recursive: true })
    expect(drafts.prepare('crash-between-mkdir-and-record')).toMatchObject({ created: false, cwd })
    expect(recordOf(root, 'crash-between-mkdir-and-record')).toMatchObject({ version: 1 })
    expect(readdirSync(join(root, 'workspace'))).toEqual(['draft-crash-between-mkdir-and-record'])
  })

  it('准备记录损坏即旁置并留诊断，随后按目录事实继续（记录是可重建的投影）', () => {
    const root = newRoot()
    const storage = new JsonStorageDriver(root)
    const drafts = new DraftWorkspaceService(storage, root)
    const { cwd, draftId } = drafts.prepare('corrupt-record')
    writeFileSync(join(root, DRAFT_COLLECTION, `${draftId}.json`), '{ not json')
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(drafts.prepare(draftId)).toMatchObject({ created: false, cwd })
    expect(stderr.mock.calls.flat().join('\n')).toContain('草稿准备记录损坏已旁置')
    expect(existsSync(join(root, DRAFT_COLLECTION, `${draftId}.json.corrupt`))).toBe(true)
    // 旁置后记录被重写，目录与内容原样
    expect(recordOf(root, draftId)).toMatchObject({ version: 1, draftId })

    // 形状不符同样旁置
    writeFileSync(join(root, DRAFT_COLLECTION, `${draftId}.json`), JSON.stringify({ version: 1, draftId: 'other' }))
    expect(drafts.prepare(draftId)).toMatchObject({ created: false, cwd })
    expect(recordOf(root, draftId)).toMatchObject({ draftId })
  })

  it('记录落盘失败就不发布新目录（rmdir 刚建的空目录后再抛），重试重新准备', () => {
    const root = newRoot()
    const storage = new JsonStorageDriver(root)
    const drafts = new DraftWorkspaceService(storage, root)
    const put = vi.spyOn(storage, 'put').mockImplementation(() => { throw new Error('磁盘已满') })
    expect(() => drafts.prepare('disk-full')).toThrow('磁盘已满')
    expect(existsSync(drafts.pathFor('disk-full'))).toBe(false)
    put.mockRestore()
    expect(drafts.prepare('disk-full').created).toBe(true)
  })

  it('workspace 与草稿目录的 junction / symlink 不可冒充受管目录，撤回也不触及链接目标', () => {
    const root = newRoot(), outside = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    const linkDirectory = (target: string, path: string) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    linkDirectory(outside, join(root, 'workspace'))
    expect(() => drafts.prepare('linked-parent')).toThrow('符号链接或 junction')
    expect(readdirSync(outside)).toEqual([])
    rmSync(join(root, 'workspace'))
    const prepared = drafts.prepare('linked-draft')
    rmSync(prepared.cwd, { recursive: true })
    linkDirectory(outside, prepared.cwd)
    expect(() => drafts.prepare('linked-draft')).toThrow('符号链接或 junction')
    expect(() => drafts.assertManagedPath(prepared.cwd)).toThrow('符号链接或 junction')
    drafts.releaseUnclaimed(prepared)
    expect(existsSync(prepared.cwd)).toBe(true)
    expect(existsSync(outside)).toBe(true)
    expect(readdirSync(outside)).toEqual([])
  })

  it('准备记录与目录同时损坏或缺失时保留错误，重复准备不能重建空目录', () => {
    const root = newRoot()
    const drafts = new DraftWorkspaceService(new JsonStorageDriver(root), root)
    const { cwd, draftId } = drafts.prepare('corrupt-and-missing')
    const record = join(root, DRAFT_COLLECTION, `${draftId}.json`)
    writeFileSync(record, '{ corrupt')
    rmSync(cwd, { recursive: true })
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => drafts.prepare(draftId)).toThrow('无可核验目录供恢复')
      expect(existsSync(cwd)).toBe(false)
      expect(readFileSync(record, 'utf8')).toBe('{ corrupt')
    }
  })

  it('claim 只写观测信息（失败不影响接管事实）；releaseUnclaimed 只清本次新建的空目录', () => {
    const root = newRoot()
    const storage = new JsonStorageDriver(root)
    const drafts = new DraftWorkspaceService(storage, root)
    const prepared = drafts.prepare('claim-me')
    drafts.claim('claim-me', 'session-1')
    expect(recordOf(root, 'claim-me')).toMatchObject({ claimed: { sessionId: 'session-1' } })
    const put = vi.spyOn(storage, 'put').mockImplementation(() => { throw new Error('只读') })
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(() => drafts.claim('claim-me', 'session-2')).not.toThrow()
    expect(stderr.mock.calls.flat().join('\n')).toContain('草稿接管登记失败')
    put.mockRestore()
    stderr.mockRestore()

    // 会话没落成：空目录连同记录撤回
    drafts.releaseUnclaimed(prepared)
    expect(existsSync(prepared.cwd)).toBe(false)
    expect(existsSync(join(root, DRAFT_COLLECTION, 'claim-me.json'))).toBe(false)

    // 目录已有内容：连同记录一起保留，不递归删用户文件
    const kept = drafts.prepare('keep-me')
    writeFileSync(join(kept.cwd, '用户文件.txt'), 'x')
    drafts.releaseUnclaimed(kept)
    expect(existsSync(join(kept.cwd, '用户文件.txt'))).toBe(true)
    expect(existsSync(join(root, DRAFT_COLLECTION, 'keep-me.json'))).toBe(true)
    // 不是本次新建的目录（created=false）一律不动
    drafts.prepare('earlier')
    drafts.releaseUnclaimed(drafts.prepare('earlier'))
    expect(existsSync(drafts.pathFor('earlier'))).toBe(true)
    expect(existsSync(join(root, DRAFT_COLLECTION, 'earlier.json'))).toBe(true)
  })
})

/** 最小装配：只建会话域（不提交、不装配 pi），用于验证创建期的工作目录解析 */
async function newManager(root: string) {
  const storage = new JsonStorageDriver(root)
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const runtime = await ModelRuntime.create({ credentials: {
    read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
    modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined)
  } })
  const projects = new ProjectRegistry(storage)
  const manager = new SessionManager(new CredentialRegistry(), storage, () => {}, projects, new ApprovalRegistry(root),
    new McpConfigStore(root), new SkillStore(root, join(root, 'agents')), new InspectStore(root), runtime, root)
  return { manager, projects, storage }
}

/** 办公工具的根内校验只看 owner 的三个判定口；真实作业子进程由 office-tools.test.ts 覆盖 */
const stubOwner = (): OfficeRuntimeOwner => ({
  isPrivateOutputPath: () => false,
  resolveSessionOutput: () => undefined,
  convert: () => Promise.resolve({ outputDir: '/tmp/office/job', files: [], backend: 'stub', warnings: [] }),
  render: () => Promise.resolve({ outputDir: '/tmp/office/job', files: [], backend: 'stub', warnings: [] }),
  recalculate: () => Promise.resolve({ outputDir: '/tmp/office/job', files: [], backend: 'stub', warnings: [] })
}) as unknown as OfficeRuntimeOwner

describe('SessionManager × 受管默认工作目录', () => {
  it('无参创建：分配独立受管目录作 cwd 与唯一工作区根，两次创建互不相同', async () => {
    const root = newRoot()
    const { manager } = await newManager(root)
    try {
      const a = manager.create({ title: '甲' }), b = manager.create({ title: '乙' })
      for (const summary of [a, b]) {
        expect(summary.managedWorkspace).toBe(true)
        expect(summary.cwd!.startsWith(join(root, 'workspace'))).toBe(true)
        expect(basename(summary.cwd!)).toMatch(/^draft-[0-9a-f-]{36}$/u)
        expect(statSync(summary.cwd!).isDirectory()).toBe(true)
        // 系统提示词 / 工具基根 / FileContext / MCP 作用域 / 办公工具 cwd 全部指向同一目录事实
        expect(manager.fileContext(summary.id).context).toEqual({ cwd: summary.cwd, roots: [summary.cwd], platform: process.platform })
        expect(manager.mcpScopeOf(summary.id)).toEqual({ cwd: summary.cwd, projectId: undefined })
      }
      expect(a.cwd).not.toBe(b.cwd)
      expect(a.cwd).not.toBe(homedir())
      expect(a.permissionMode).toBe('ask')
    } finally { manager.disposeAll() }
  })

  it('draftId 幂等回执：重复创建与重启返回同一会话，不因后续 cwd / 项目变化重解释目录', async () => {
    const root = newRoot()
    const draftId = '33333333-3333-4333-8333-333333333333'
    const first = await newManager(root)
    let summary!: ReturnType<SessionManager['create']>
    try {
      summary = first.manager.create({ draftId })
      expect(summary.managedWorkspace).toBe(true)
      expect(summary.cwd).toBe(join(root, 'workspace', `draft-${draftId}`))
      expect(first.manager.create({ draftId }).id).toBe(summary.id)
      expect(first.manager.create({ draftId })).toEqual({ ...summary })
      expect(first.manager.prepareDraft({ draftId, reuse: true })).toEqual({ draftId, cwd: summary.cwd, created: false })
      expect(readFileSync(join(root, DRAFT_COLLECTION, `${draftId}.json`), 'utf8')).toContain(`"sessionId":"${summary.id}"`)

      // 创建回执优先：后续携带的项目/目录不是新的创建指令，已准备目录与归属不被改写。
      expect(first.manager.create({ draftId, cwd: root })).toEqual(summary)
      const project = first.projects.create('项目', [root])
      expect(first.manager.create({ draftId, projectId: project.id })).toEqual(summary)
      expect(() => first.manager.create({ draftId: '../x' })).toThrow('draftId')
      expect(() => first.manager.prepareDraft({ draftId: '../x' })).toThrow('draftId')
      expect(readdirSync(join(root, 'workspace'))).toEqual([`draft-${draftId}`])
    } finally { first.manager.disposeAll() }

    // 重启：接管事实来自会话文档（managedWorkspace + cwd），不靠内存
    const second = await newManager(root)
    try {
      expect(second.manager.create({ draftId }).id).toBe(summary.id)
      expect(second.manager.list().map((s) => s.id)).toEqual([summary.id])
      // 已交付目录被用户移走：幂等回执仍是同一会话，但准备复核只报告缺失，不重建空目录、不新建第二个会话
      rmSync(summary.cwd!, { recursive: true, force: true })
      expect(second.manager.create({ draftId }).id).toBe(summary.id)
      expect(() => second.manager.prepareDraft({ draftId })).toThrow('不存在或已被移走')
      expect(existsSync(summary.cwd!)).toBe(false)
      expect(readdirSync(join(root, 'workspace'))).toEqual([])
    } finally { second.manager.disposeAll() }
  })

  it('项目与显式目录首发同样按持久创建身份幂等；默认目录只准备过时改选项目不搬文件', async () => {
    const root = newRoot(), workspace = newRoot()
    const first = await newManager(root)
    let projectSession!: ReturnType<SessionManager['create']>, explicitSession!: ReturnType<SessionManager['create']>
    try {
      const project = first.projects.create('项目', [workspace])
      const prepared = first.manager.prepareDraft({ draftId: 'project-draft' })
      writeFileSync(join(prepared.cwd, '保留.txt'), '原文件')
      projectSession = first.manager.create({ draftId: 'project-draft', projectId: project.id })
      expect(projectSession.cwd).toBeUndefined()
      expect(projectSession.projectId).toBe(project.id)
      expect(projectSession.managedWorkspace).toBeUndefined()
      expect(first.manager.create({ draftId: 'project-draft' })).toEqual(projectSession)
      expect(first.manager.fileContext(projectSession.id).context.roots).toEqual([workspace])
      expect(first.manager.preparedDraftWorkspaceRoot(projectSession.id)?.path).toBe(prepared.cwd)
      expect(readFileSync(join(prepared.cwd, '保留.txt'), 'utf8')).toBe('原文件')
      explicitSession = first.manager.create({ draftId: 'explicit-draft', cwd: workspace })
      expect(explicitSession.cwd).toBe(workspace)
      expect(explicitSession.managedWorkspace).toBeUndefined()
      expect(first.manager.create({ draftId: 'explicit-draft', cwd: root })).toEqual(explicitSession)
      expect(existsSync(join(root, 'workspace', 'draft-explicit-draft'))).toBe(false)
    } finally { first.manager.disposeAll() }
    const second = await newManager(root)
    try {
      expect(second.manager.create({ draftId: 'project-draft' })).toEqual(projectSession)
      expect(second.manager.create({ draftId: 'explicit-draft' })).toEqual(explicitSession)
      expect(second.manager.list()).toHaveLength(2)
      expect(second.manager.list().some(summary => 'creationDraftId' in summary)).toBe(false)
    } finally { second.manager.disposeAll() }
  })

  it('draftSessions 汇总有内容的 chat/new 草稿，空壳和空白正文不计，归档会话也保留提示', async () => {
    const root = newRoot()
    const { manager } = await newManager(root)
    try {
      const created = manager.create({ draftId: 'fresh' })
      const legacy = manager.create({})
      const empty = manager.create({ draftId: 'blank' })
      const archived = manager.create({ draftId: 'archived' })
      manager.archive(archived.id, true)
      const config = new AttachmentConfig(root)
      config.saveDraft({ id: 'new-fresh', text: '写到一半', attachmentIds: [] })
      config.saveDraft({ id: `chat-${legacy.id}`, text: '旧会话草稿', attachmentIds: [] })
      config.saveDraft({ id: 'new-blank', text: '', attachmentIds: [] })
      config.saveDraft({ id: 'new-archived', text: '归档里的草稿', attachmentIds: [] })
      expect(new Set(manager.draftSessions())).toEqual(new Set([created.id, legacy.id, archived.id]))
      expect(manager.createdAttachmentDraft(created.id)).toBe('new-fresh')
      expect(manager.createdAttachmentDraft(empty.id)).toBe('new-blank')
      expect(manager.createdAttachmentDraft(legacy.id)).toBeUndefined()
      expect(empty.id).toBeTruthy()
    } finally { manager.disposeAll() }
  })

  it('显式 cwd 与项目多根沿用既有语义：不分配受管目录，标记缺省；受管目录不按路径落进项目', async () => {
    const root = newRoot()
    const { manager, projects } = await newManager(root)
    try {
      const explicit = manager.create({ cwd: root })
      expect(explicit.cwd).toBe(root)
      expect(explicit.managedWorkspace).toBeUndefined()
      const project = projects.create('家目录项目', [homedir()])
      projects.setDefaultPermissionMode(project.id, 'auto')
      const bound = manager.create({ projectId: project.id })
      expect(bound).toMatchObject({ projectId: project.id, permissionMode: 'auto' })
      expect(bound.cwd).toBeUndefined()
      expect(bound.managedWorkspace).toBeUndefined()
      expect(manager.fileContext(bound.id).context.roots).toEqual([homedir()])
      // 数据根恰好落在某项目根内：草稿不继承该项目的默认档位与归属
      const managed = manager.create({})
      expect(managed.permissionMode).toBe('ask')
      expect(managed.projectId).toBeUndefined()
      expect(manager.fileContext(managed.id).context.roots).toEqual([managed.cwd])
      expect(manager.mcpScopeOf(managed.id)).toEqual({ cwd: managed.cwd, projectId: undefined })
      expect(basename(managed.cwd!)).toMatch(/^draft-[0-9a-f-]{36}$/u)
    } finally { manager.disposeAll() }
  })

  it('受管目录在创建后被 junction / symlink 换根时，运行目录与文件来源不跟随新目标', async () => {
    const root = newRoot(), outside = newRoot()
    const { manager } = await newManager(root)
    try {
      const summary = manager.create({ draftId: 'replaced-root' })
      // 先捕获运行快照，再换根：不能因为已有缓存就绕过复核。
      expect(manager.mcpScopeOf(summary.id)?.cwd).toBe(summary.cwd)
      rmSync(summary.cwd!, { recursive: true })
      symlinkSync(outside, summary.cwd!, process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => manager.fileContext(summary.id)).toThrow('符号链接或 junction')
      expect(() => manager.resolveManagedWorkspaceRoot(summary.id, summary.cwd!)).toThrow('符号链接或 junction')
      expect(() => manager.submit(summary.id, '不得进入新目标')).toThrow('符号链接或 junction')
      expect(readdirSync(outside)).toEqual([])
    } finally { manager.disposeAll() }
  })

  it('受管目录保持显式权限和计划开关；删除聊天保留文件，删除后旧创建身份不再返回已删回执', async () => {
    const root = newRoot()
    const { manager } = await newManager(root)
    try {
      for (const permissionMode of ['ask', 'autonomous', 'auto'] as const) {
        const summary = manager.create({ permissionMode, planEnabled: true })
        expect(summary).toMatchObject({ permissionMode, planEnabled: true, managedWorkspace: true })
      }
      manager.businessConfig.setDefaults({ defaultPermissionMode: 'auto' })
      expect(manager.create({}).permissionMode).toBe('auto')
      expect(manager.create({ permissionMode: 'ask' }).permissionMode).toBe('ask')
      const original = manager.create({ draftId: 'deleted-draft' })
      writeFileSync(join(original.cwd!, '保留.txt'), '交付物')
      expect(manager.delete(original.id)).toBe(true)
      await manager.deletionSettled(original.id)
      expect(readFileSync(join(original.cwd!, '保留.txt'), 'utf8')).toBe('交付物')
      const next = manager.create({ draftId: 'deleted-draft' })
      expect(next.id).not.toBe(original.id)
      expect(next.cwd).toBe(original.cwd)
      expect(manager.list().some(summary => summary.id === original.id)).toBe(false)
    } finally { manager.disposeAll() }
  })

  it('历史无根旧会话：cwd / 根 / 提示词回落照旧，不自动迁入受管目录，也不新建目录', async () => {
    const root = newRoot()
    const legacyId = 'legacy-rootless'
    mkdirSync(join(root, 'sessions'), { recursive: true })
    writeFileSync(join(root, 'sessions', `${legacyId}.json`), JSON.stringify({ version: 2, piCwd: homedir(),
      summary: { id: legacyId, title: '旧会话', createdAt: 1, updatedAt: 1, permissionMode: 'ask' } }))
    const { manager } = await newManager(root)
    try {
      expect(manager.getSummary(legacyId)).toMatchObject({ id: legacyId })
      expect(manager.getSummary(legacyId)?.cwd).toBeUndefined()
      expect(manager.getSummary(legacyId)?.managedWorkspace).toBeUndefined()
      expect(manager.fileContext(legacyId).context).toEqual({ cwd: homedir(), roots: [], platform: process.platform })
      expect(existsSync(join(root, 'workspace'))).toBe(false)
    } finally { manager.disposeAll() }
  })

  it('会话写盘失败：返回错误且撤回本次新建的受管目录与记录，重试重新准备', async () => {
    const root = newRoot()
    const { manager } = await newManager(root)
    try {
      const sessionsDir = join(root, 'sessions')
      writeFileSync(sessionsDir, '磁盘故障夹具')
      const draftId = 'rollback-on-failure'
      expect(() => manager.create({ draftId })).toThrow()
      expect(existsSync(join(root, 'workspace', `draft-${draftId}`))).toBe(false)
      expect(existsSync(join(root, DRAFT_COLLECTION, `${draftId}.json`))).toBe(false)
      rmSync(sessionsDir)
      const summary = manager.create({ draftId })
      expect(statSync(summary.cwd!).isDirectory()).toBe(true)
      expect(readFileSync(join(sessionsDir, `${summary.id}.json`), 'utf8')).toContain('"managedWorkspace":true')
    } finally { manager.disposeAll() }
  })

  it('办公工具：受管默认目录作根时相对路径与根内绝对路径放行；历史 roots: [] 会话拒绝并给出精确提示', async () => {
    const root = newRoot()
    const { manager } = await newManager(root)
    const owner = stubOwner()
    try {
      const summary = manager.create({})
      writeFileSync(join(summary.cwd!, 'input.txt'), 'original')
      const base = { owner, resolveGrant: () => undefined, leaseBridge: {} as never, modelSupportsImage: () => false, officeSkillsActive: () => true }
      const managed = createOfficeTools({ ...base, sessionId: summary.id, roots: () => [summary.cwd!], cwd: () => summary.cwd! })
      const convert = managed.find(tool => tool.name === 'office_convert')!
      const relative = await convert.execute('call', { input: 'input.txt', targetFormat: 'pdf' }, undefined, undefined, {} as never) as { content: Array<{ type: string; text?: string }> }
      expect(relative.content[0]).toMatchObject({ type: 'text' })
      expect(relative.content[0].text).toContain('输出目录')
      await expect(convert.execute('call-absolute', { input: join(summary.cwd!, 'input.txt'), targetFormat: 'pdf' }, undefined, undefined, {} as never)).resolves.toHaveProperty('content')
      await expect(managed.find(tool => tool.name === 'office_render')!.execute('render', { input: 'input.txt' }, undefined, undefined, {} as never)).resolves.toHaveProperty('content')
      await expect(managed.find(tool => tool.name === 'office_recalculate')!.execute('recalc', { input: 'input.txt' }, undefined, undefined, {} as never)).resolves.toHaveProperty('content')
      await expect(convert.execute('call', { input: join('..', 'outside.txt'), targetFormat: 'pdf' }, undefined, undefined, {} as never)).rejects.toThrow('输入不在会话工作区根内')

      const legacy = createOfficeTools({ ...base, sessionId: 'legacy', roots: () => [], cwd: () => homedir() })
      await expect(legacy.find(tool => tool.name === 'office_convert')!.execute('call', { input: join(homedir(), '任意.txt'), targetFormat: 'pdf' }, undefined, undefined, {} as never))
        .rejects.toThrow('当前会话未绑定工作区目录（历史无工作区会话）')
      await expect(legacy.find(tool => tool.name === 'office_render')!.execute('call', { input: '相对.txt' }, undefined, undefined, {} as never))
        .rejects.toThrow('当前会话未绑定工作区目录')
    } finally { manager.disposeAll() }
  })
})
