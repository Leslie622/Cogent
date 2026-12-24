/** 办公候选接入同一交付事务；真实字节验证认证后改源、证据闭包、组合回退与权限归属。 */
import { createHash } from 'node:crypto'
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OutputsService, type OfficeOutputCandidate } from '../../../../src/host/runtime/outputs/service'
import { OUTPUT_LIMITS } from '../../../../src/host/runtime/outputs/storage'
import type { FileContext } from '../../../../src/shared/files'
import type { OutputDeclaration } from '../../../../src/shared/outputs'

const roots: string[] = []
const services: OutputsService[] = []
const limits = { ...OUTPUT_LIMITS }
afterEach(async () => {
  vi.restoreAllMocks()
  Object.assign(OUTPUT_LIMITS, limits)
  for (const service of services.splice(0)) { service.dispose(); await service.drain() }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cogent-output-office-')); roots.push(root)
  const snapshots = join(root, 'snapshots'); await mkdir(snapshots)
  const digest = (text: string) => ({ sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) })
  const files = []
  for (const [name, text] of [['报告.docx', 'document'], ['报告.pdf', 'pdf']] as const) {
    const path = join(root, name), snapshotPath = join(snapshots, `frozen-${name}`)
    await writeFile(path, text); await writeFile(snapshotPath, text)
    files.push({ path, snapshotPath, ...digest(text) })
  }
  const proof = join(snapshots, 'qa.json'); await writeFile(proof, 'proof')
  const candidate: OfficeOutputCandidate = {
    candidateId: 'candidate-1', files, evidence: [{ path: proof, kind: 'check-report', ...digest('proof') }],
    checks: [{ name: 'structure', required: true, status: 'pass' }, { name: 'content', required: true, status: 'pass' }, { name: 'visual', required: true, status: 'pass' }],
    engine: { id: 'existing-backend', version: 'test', fontIdentity: 'locked-font-snapshot' }
  }
  const owner = {}
  const candidates = new Map(files.map(file => [file.path, candidate]))
  const resolver = vi.fn((sessionId: string, turnId: string, runOwner: object, path: string) => {
    if (sessionId !== 's1' || turnId !== 't1' || runOwner !== owner) throw new Error('候选归属不符')
    return candidates.get(path)
  })
  const service = new OutputsService(root, () => {}, { resolveOfficeCandidate: resolver }); services.push(service)
  const context: FileContext = { version: 1, turnId: 't1', userEntryId: 'u1', cwd: root, roots: [root], platform: process.platform }
  service.begin('s1', 't1', owner)
  const report = async (declarations: OutputDeclaration[], callId = crypto.randomUUID()) => {
    await service.stage('s1', context, owner, callId, declarations)
    return (await service.settle('s1', callId, true))!
  }
  return { root, service, context, owner, report, candidate, candidates, resolver, proof, digest }
}

describe('已终审办公候选的交付接线', () => {
  it('单项声明扩展整组，证据只复制一次；收尾与重启读取同一已保存字节', async () => {
    const f = await fixture()
    OUTPUT_LIMITS.revision = 16 // 两个成品 11 字节，证据 5 字节，恰好只容纳一次证据。
    const staged = await f.report([{ path: f.candidate.files[0].path }, { path: f.candidate.files[1].path }])
    expect(staged.active).toHaveLength(2)
    expect(staged.active[0].office?.members).toEqual(staged.active.map(item => item.outputId))
    expect(staged.active[0].office?.evidence).toEqual(staged.active[1].office?.evidence)
    const evidencePath = f.service.storage.managed(staged.active[0].office!.evidence[0].relativePath)
    await writeFile(f.candidate.files[0].path, 'changed source')
    await rm(f.candidate.files[1].path)
    await f.service.finalize('s1', 't1', f.owner, 'completed')
    const restarted = new OutputsService(f.root, () => {}); services.push(restarted)
    const doc = (await restarted.get('s1'))[0]
    expect(doc.state).toBe('ready')
    expect(await readFile(await restarted.storage.verify(doc.published[0]), 'utf8')).toBe('document')
    expect(await readFile(await restarted.storage.verify(doc.published[1]), 'utf8')).toBe('pdf')
    expect(await readFile(evidencePath, 'utf8')).toBe('proof')
    expect(doc.published[0].name).toBe('报告.docx')
    expect(doc.published[0].office?.engine.fontIdentity).toBe('locked-font-snapshot')
  })

  it('原件在 resolver 后或扩展确认前改写均拒绝；不能借冻结快照冒充当前原稿', async () => {
    const f = await fixture(), first = f.candidate.files[0]
    // 使变化确定落在摘要边界，避免依赖异步写盘恰好先于检查。
    const inspect = f.service.storage.expectDigest.bind(f.service.storage)
    vi.spyOn(f.service.storage, 'expectDigest').mockImplementationOnce(async (...args) => { await writeFile(first.path, 'different'); await inspect(...args) })
    await expect(f.report([{ path: first.path }])).rejects.toThrow('字节已变化')
    expect(await f.service.get('s1')).toEqual([])
    await writeFile(first.path, 'document')
    const staged = await f.service.stage('s1', f.context, f.owner, 'pending', [{ path: first.path }])
    await writeFile(first.path, 'mutated!')
    await expect(f.service.settle('s1', 'pending', true)).rejects.toThrow('字节已变化')
    await expect(f.service.storage.verify(staged.active[0])).rejects.toThrow()
    expect(await f.service.get('s1')).toEqual([])
  })

  it('检查未完成、快照或证据篡改均拒绝整组，普通旧声明保持', async () => {
    const f = await fixture()
    const ordinary = join(f.root, 'ordinary.txt'); await writeFile(ordinary, 'old')
    const old = await f.report([{ path: ordinary }])
    f.candidate.checks = [{ name: 'visual', required: true, status: 'unverified' }]
    await expect(f.report([{ path: f.candidate.files[0].path }])).rejects.toThrow('未验证')
    f.candidate.checks = [{ name: 'visual', required: true, status: 'pass' }]
    await writeFile(f.proof, 'wrong')
    await expect(f.report([{ path: f.candidate.files[0].path }])).rejects.toThrow('字节已变化')
    await writeFile(f.proof, 'proof')
    await writeFile(f.candidate.files[1].snapshotPath!, 'bad')
    await expect(f.report([{ path: f.candidate.files[0].path }])).rejects.toThrow('字节已变化')
    const doc = (await f.service.get('s1'))[0]
    expect(doc.revision).toBe(old.revision)
    expect(await readFile(await f.service.storage.verify(doc.active[0]), 'utf8')).toBe('old')
  })

  it('半批失败回收已复制的成品和证据，重启不复活未提交候选', async () => {
    const f = await fixture()
    const capture = f.service.storage.capture.bind(f.service.storage)
    const created: string[] = []
    vi.spyOn(f.service.storage, 'capture').mockImplementation(async (...args) => {
      if (args[2] === f.candidate.files[1].snapshotPath) throw new Error('second document copy failed')
      const item = await capture(...args)
      if (item.copy.status === 'saved') created.push(f.service.storage.managed(item.copy.relativePath))
      return item
    })
    await expect(f.report([{ path: f.candidate.files[0].path }])).rejects.toThrow('second document copy failed')
    expect(created).toHaveLength(2)
    for (const path of created) await expect(access(path)).rejects.toThrow()
    const restarted = new OutputsService(f.root, () => {}); services.push(restarted)
    expect(await restarted.get('s1')).toEqual([])
  })

  it('已确认但中断的认证组在重启保留原字节与证据，不读取后来改写的原稿', async () => {
    const f = await fixture()
    await f.report([{ path: f.candidate.files[0].path }])
    await writeFile(f.candidate.files[0].path, 'later source')
    const restarted = new OutputsService(f.root, () => {}); services.push(restarted)
    const doc = (await restarted.get('s1'))[0]
    expect(doc.state).toBe('interrupted')
    expect(doc.published).toHaveLength(2)
    expect(await readFile(await restarted.storage.verify(doc.published[0]), 'utf8')).toBe('document')
    expect(doc.published[0].office?.candidateId).toBe(f.candidate.candidateId)
  })

  it('证据占满批次和会话预算时整组拒绝，不静默降级为 source-only', async () => {
    const f = await fixture()
    const ordinary = join(f.root, 'ordinary.txt'); await writeFile(ordinary, 'old')
    const old = await f.report([{ path: ordinary }])
    OUTPUT_LIMITS.revision = 15 // 成品 11 + 证据 5，按整组计算超限。
    await expect(f.report([{ path: f.candidate.files[0].path }])).rejects.toThrow('副本预算')
    expect((await f.service.get('s1'))[0].revision).toBe(old.revision)
    OUTPUT_LIMITS.revision = limits.revision
    OUTPUT_LIMITS.session = 18 // 旧版3字节 + 新组合16字节，不能漏算证据。
    await expect(f.report([{ path: f.candidate.files[0].path }])).rejects.toThrow('副本预算')
    expect((await f.service.get('s1'))[0].active[0].office).toBeUndefined()
  })

  it('收尾发现保存证据损坏时明确失败，保留完整旧交付，绝不从源重新认证', async () => {
    const f = await fixture()
    const ordinary = join(f.root, 'ordinary.txt'); await writeFile(ordinary, 'old')
    await f.report([{ path: ordinary }]); await f.service.finalize('s1', 't1', f.owner, 'completed')
    f.service.begin('s1', 't1', f.owner, true)
    const staged = await f.report([{ path: f.candidate.files[0].path }])
    const evidencePath = f.service.storage.managed(staged.active[0].office!.evidence[0].relativePath)
    await writeFile(evidencePath, 'wrong')
    await expect(f.service.finalize('s1', 't1', f.owner, 'completed')).rejects.toThrow('证据未确认')
    const doc = (await f.service.get('s1'))[0]
    expect(doc.state).toBe('interrupted')
    expect(doc.published.map(item => item.name)).toEqual(['ordinary.txt'])
    expect(await readFile(await f.service.storage.verify(doc.published[0]), 'utf8')).toBe('old')
  })

  it('旧已认证交付也不完整时整组撤下，不能把其中尚可读的一份冒充完整旧交付', async () => {
    const f = await fixture()
    await f.report([{ path: f.candidate.files[0].path }]); await f.service.finalize('s1', 't1', f.owner, 'completed')
    const old = (await f.service.get('s1'))[0]
    f.service.begin('s1', 't1', f.owner, true)
    const next = await f.report([{ path: f.candidate.files[0].path }])
    await writeFile(f.service.storage.managed(next.active[0].office!.evidence[0].relativePath), 'wrong')
    await rm(await f.service.storage.verify(old.published[1]))
    await expect(f.service.finalize('s1', 't1', f.owner, 'completed')).rejects.toThrow('证据未确认')
    const recovered = (await f.service.get('s1'))[0]
    expect(recovered.published).toEqual([])
    expect(recovered.active).toEqual([])
  })

  it('最终核验期间删除会话会中止并等待收尾，认证候选与旧版本都不能迟到重建', async () => {
    const f = await fixture()
    await f.report([{ path: f.candidate.files[0].path }])
    const verify = f.service.storage.verify.bind(f.service.storage)
    let entered!: () => void, resume!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { resume = resolve })
    vi.spyOn(f.service.storage, 'verify').mockImplementationOnce(async (...args) => { entered(); await gate; return verify(...args) })
    const finalizing = f.service.finalize('s1', 't1', f.owner, 'aborted')
    const ended = expect(finalizing).rejects.toThrow()
    await started
    const deletion = f.service.releaseSession('s1')
    resume(); await ended; await deletion; await f.service.drain()
    expect(await f.service.storage.list('s1')).toEqual([])
    expect(await f.service.get('s1')).toEqual([])
  })

  it('候选取消、扩展判错及删除同时回收成品和证据，迟到确认不能重新发布', async () => {
    const f = await fixture(), controller = new AbortController()
    const staged = await f.service.stage('s1', f.context, f.owner, 'cancel', [{ path: f.candidate.files[0].path }], controller.signal)
    const evidence = f.service.storage.managed(staged.active[0].office!.evidence[0].relativePath)
    controller.abort(); await f.service.drain()
    await expect(f.service.settle('s1', 'cancel', true)).rejects.toThrow('已取消')
    await expect(access(evidence)).rejects.toThrow()
    await expect(f.service.storage.verify(staged.active[0])).rejects.toThrow()
    const rejected = await f.service.stage('s1', f.context, f.owner, 'reject', [{ path: f.candidate.files[0].path }])
    await f.service.settle('s1', 'reject', false)
    await expect(f.service.storage.verify(rejected.active[0])).rejects.toThrow()
    await f.service.stage('s1', f.context, f.owner, 'delete', [{ path: f.candidate.files[0].path }])
    await f.service.releaseSession('s1')
    await expect(f.service.settle('s1', 'delete', true)).rejects.toThrow('已取消')
    expect(await f.service.get('s1')).toEqual([])
  })

  it('未成功确认的候选在重启只回收暂存，不产生交付清单', async () => {
    const f = await fixture()
    const staged = await f.service.stage('s1', f.context, f.owner, 'crashed', [{ path: f.candidate.files[0].path }])
    const restarted = new OutputsService(f.root, () => {}); services.push(restarted)
    expect(await restarted.get('s1')).toEqual([])
    await expect(restarted.storage.verify(staged.active[0])).rejects.toThrow()
    f.service.dispose(); await f.service.drain()
    await expect(f.service.settle('s1', 'crashed', true)).rejects.toThrow('已取消')
  })

  it('预览持有成品时同时保留证据，释放后才按引用闭包回收', async () => {
    const f = await fixture()
    await f.report([{ path: f.candidate.files[0].path }]); await f.service.finalize('s1', 't1', f.owner, 'completed')
    const doc = (await f.service.get('s1'))[0], item = doc.published[0]
    const { FileService } = await import('../../../../src/host/runtime/files/reader')
    const files = new FileService(() => ({ context: f.context, saved: true }))
    const descriptor = await f.service.resolve({ sessionId: 's1', turnId: 't1', revision: doc.revision, outputId: item.outputId, version: 'delivery' }, files)
    f.service.begin('s1', 't1', f.owner, true)
    await f.report([]); await f.service.finalize('s1', 't1', f.owner, 'completed'); await f.service.drain()
    expect(await readFile(await f.service.storage.verify(item), 'utf8')).toBe('document')
    files.release({ sessionId: 's1', fileId: descriptor.fileId })
    await f.service.get('s1')
    await expect(f.service.storage.verify(item)).rejects.toThrow()
  })
})
