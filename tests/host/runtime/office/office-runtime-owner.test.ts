/** 使用真实子进程验证并发、超时与排空；避免只测队列内部实现。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfficeRuntimeOwner } from '../../../../src/host/runtime/office/runtime-owner'
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllEnvs() })
function fixture(timeoutMs = 5000) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-office-owner-'))
  const worker = join(root, 'worker.mjs')
  writeFileSync(worker, `import {createInterface} from 'node:readline';import {basename} from 'node:path';createInterface({input:process.stdin}).on('line',line=>{const frame=JSON.parse(line);if(frame.op==='capabilities'){process.stdout.write(JSON.stringify({id:frame.id,ok:true,result:{backend:'javascript',warnings:[],files:[]}})+'\\n');return}setTimeout(()=>{process.stdout.write(JSON.stringify({id:frame.id,ok:true,result:{outputDir:frame.params.outputDir,files:[],backend:'javascript',warnings:[]}})+'\\n')},Number(basename(frame.params.input.path).split('.')[0]))})`)
  const owner = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker, concurrency: 1, defaultTimeoutMs: timeoutMs })
  cleanup.push(async () => { await owner.dispose(); rmSync(root, { recursive: true, force: true }) })
  return Object.assign(owner, { input: (delay: number) => { const path = join(root, `${delay}.txt`); writeFileSync(path, 'fixture'); return { path } } })
}
describe('OfficeRuntimeOwner', () => {
  it('真实worker只继承白名单环境且有堆上限，首个作业清理上代纯临时快照', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-office-env-')), worker = join(root, 'worker.mjs')
    const stale = join(root, 'tmp/office-inputs/11111111-1111-1111-1111-111111111111')
    mkdirSync(stale, { recursive: true }); writeFileSync(join(stale, 'old.txt'), '旧临时文件')
    writeFileSync(worker, `import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{const frame=JSON.parse(line);process.stdout.write(JSON.stringify({id:frame.id,ok:true,result:{args:process.execArgv,secret:process.env.COGENT_TEST_SECRET,path:process.env.PATH??process.env.Path}})+'\\n')})`)
    vi.stubEnv('COGENT_TEST_SECRET', 'private-sentinel')
    const owner = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker })
    cleanup.push(async () => { await owner.dispose(); rmSync(root, { recursive: true, force: true }) })
    const result = await owner.capabilities()
    expect(result).toMatchObject({ args: ['--max-old-space-size=512'] })
    expect(result).not.toHaveProperty('secret')
    expect(existsSync(stale)).toBe(false)
    expect(readdirSync(join(root, 'tmp/office-inputs'))).toEqual([])
  })
  it('预先取消和队列中取消都会结束 Promise，槽位在进程退出后释放', async () => {
    const owner = fixture()
    const controller = new AbortController(); controller.abort()
    await expect(owner.convert(owner.input(1), 'txt', controller.signal)).rejects.toThrow()
    const first = owner.convert(owner.input(300), 'txt')
    const waiting = new AbortController()
    const queued = owner.convert(owner.input(1), 'txt', waiting.signal)
    const rejected = expect(queued).rejects.toThrow()
    waiting.abort(); await rejected; await first
    expect(owner.status()).toMatchObject({ busy: 0, queued: 0 })
  })
  it('运行超时回收 worker；后续作业可继续使用槽位', async () => {
    const owner = fixture(1500)
    await expect(owner.convert(owner.input(60000), 'txt')).rejects.toThrow('超时')
    await expect(owner.convert(owner.input(1), 'txt')).resolves.toMatchObject({ files: [] })
  })
  it('关闭运行时时在途和排队调用均被拒绝，没有悬挂 Promise', async () => {
    const owner = fixture()
    const one = owner.convert(owner.input(60000), 'txt'), two = owner.convert(owner.input(1), 'txt')
    const rejected = Promise.all([expect(one).rejects.toThrow(), expect(two).rejects.toThrow()])
    await owner.dispose(); await rejected
    expect(owner.status()).toMatchObject({ busy: 0, queued: 0 })
  })
  it('取消作业会连同 worker 拉起的孙进程一起结束', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-office-tree-')), worker = join(root, 'worker.mjs'), marker = join(root, 'grandchild.pid')
    writeFileSync(worker, `import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});writeFileSync(${JSON.stringify(marker)},String(child.pid));setInterval(()=>{},1000);`)
    const owner = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker })
    cleanup.push(async () => { await owner.dispose(); rmSync(root, { recursive: true, force: true }) })
    const controller = new AbortController()
    const job = owner.capabilities(controller.signal), rejected = expect(job).rejects.toThrow('Aborted')
    const deadline = Date.now() + 5000
    while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    expect(existsSync(marker)).toBe(true)
    const pid = Number(readFileSync(marker, 'utf8'))
    controller.abort(); await rejected
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

it('后台完整性校验未完成时办公作业等待，不会抢跑未核验工具链', async () => {
  const owner = fixture()
  let release!: () => void
  owner.trackIntegrityCheck(new Promise<void>(resolve => { release = resolve }))
  const job = owner.capabilities()
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(owner.status()).toMatchObject({ busy: 0, queued: 0 })
  release()
  await expect(job).resolves.toMatchObject({ backend: 'javascript' })
})
it('等待完整性校验时取消立即结束，不等待 450MB 校验完成', async () => {
  const owner = fixture()
  let release!: () => void
  owner.trackIntegrityCheck(new Promise<void>(resolve => { release = resolve }))
  const controller = new AbortController()
  const job = owner.capabilities(controller.signal)
  controller.abort()
  await expect(job).rejects.toThrow('Aborted')
  release()
  expect(owner.status()).toMatchObject({ busy: 0, queued: 0 })
})
it('降级后清空已缓存的能力与产物，后续调用立即拒绝', async () => {
  const owner = fixture()
  await expect(owner.capabilities()).resolves.toMatchObject({ backend: 'javascript' })
  owner.markIntegrityDegraded('随包工具链完整性校验失败：python/Lib/encodings/ascii.py')
  await expect(owner.capabilities()).rejects.toMatchObject({ code: 'OFFICE_UNAVAILABLE' })
})
it('完整性降级后拒绝所有办公作业并返回明确错误码，不占用队列', async () => {
  const owner = fixture()
  owner.markIntegrityDegraded('随包工具链完整性校验失败：python/Lib/encodings/ascii.py')
  let failure: { code: string; message: string } | undefined
  try { await owner.capabilities() } catch (error) { failure = error as { code: string; message: string } }
  expect(failure).toMatchObject({ code: 'OFFICE_UNAVAILABLE' })
  expect(failure?.message).toContain('已降级')
  await expect(owner.convert(owner.input(1), 'txt')).rejects.toMatchObject({ code: 'OFFICE_UNAVAILABLE' })
  expect(owner.status()).toMatchObject({ busy: 0, queued: 0 })
})
