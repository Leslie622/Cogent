/** 真实 worker 验证常驻池复用、身份缓存、字体摘要敏感度、熔断重启与会话隔离。 */
import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfficeRuntimeOwner } from '../../../../src/host/runtime/office/runtime-owner'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllEnvs() })

function fixture(backend: 'javascript' | 'libreoffice-uno' | 'typst' = 'javascript', invalidSize = false, withFonts = false) {
  const root = mkdtempSync(join(tmpdir(), 'cogent-office-cache-')), worker = join(root, 'worker.mjs'), source = join(root, 'source.txt'), counter = join(root, 'counter'), pidLog = join(root, 'pids')
  const packageDir = join(root, 'node_modules/exceljs')
  mkdirSync(packageDir, { recursive: true })
  const packageJson = join(packageDir, 'package.json')
  writeFileSync(packageJson, JSON.stringify({ name: 'exceljs', version: '4.4.0' }))
  writeFileSync(source, 'original')
  let fontsDir: string | undefined
  if (withFonts) {
    fontsDir = join(root, 'fonts'); mkdirSync(fontsDir)
    writeFileSync(join(fontsDir, 'font.ttf'), 'font-v1')
    vi.stubEnv('COGENT_OFFICE_FONTS_DIR', fontsDir)
  }
  writeFileSync(worker, `import {createInterface} from 'node:readline';import {readFileSync,writeFileSync,appendFileSync,existsSync} from 'node:fs';import {join} from 'node:path';const counter=${JSON.stringify(counter)};const pidLog=${JSON.stringify(pidLog)};createInterface({input:process.stdin}).on('line',line=>{const frame=JSON.parse(line);if(frame.op==='capabilities'){process.stdout.write(JSON.stringify({id:frame.id,ok:true,result:{convert:[],render:[],recalculate:['xlsx']}})+'\\n');return}const count=existsSync(counter)?Number(readFileSync(counter,'utf8'))+1:1;writeFileSync(counter,String(count));appendFileSync(pidLog,process.pid+'\\n');const data=readFileSync(frame.params.input.path);const path=join(frame.params.outputDir,'output.txt');writeFileSync(path,data);process.stdout.write(JSON.stringify({id:frame.id,ok:true,result:{outputDir:frame.params.outputDir,files:[{path,relPath:'output.txt',bytes:data.length+${invalidSize ? 1 : 0},mime:'text/plain'}],backend:${JSON.stringify(backend)},warnings:[],details:{operation:frame.op}}})+'\\n')})`)
  const owner = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker, concurrency: 1 })
  cleanup.push(async () => { await owner.dispose(); rmSync(root, { recursive: true, force: true }) })
  return { owner, root, worker, source, packageJson, fontsDir, pidLog, calls: () => existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0 }
}

it('同会话命中前核真实产物摘要，异会话相同输入重新执行并独立授权', async () => {
  const { owner, source, calls } = fixture()
  const original = await owner.convert({ path: source }, 'txt', undefined, undefined, 'a')
  const repeated = await owner.convert({ path: source }, 'txt', undefined, undefined, 'a')
  expect(repeated.outputDir).toBe(original.outputDir)
  expect(original.executionIdentity).toMatchObject({ engineId: 'javascript', fontIdentity: 'not-used', cacheable: true })
  expect(original.executionIdentity?.engineVersion).toMatch(/^[a-f0-9]{64}$/)
  expect(calls()).toBe(1)
  const other = await owner.convert({ path: source }, 'txt', undefined, undefined, 'b')
  expect(other.outputDir).not.toBe(original.outputDir)
  expect(owner.resolveSessionOutput('b', original.files[0].path)).toBeUndefined()
  await expect(owner.pinOutput('b', original.files[0].path)).rejects.toMatchObject({ code: 'OFFICE_INVALID_OUTPUT' })
  writeFileSync(original.files[0].path, 'tampered')
  const corrected = await owner.convert({ path: source }, 'txt', undefined, undefined, 'a')
  expect(corrected.outputDir).not.toBe(original.outputDir)
  expect(readFileSync(corrected.files[0].path, 'utf8')).toBe('original')
  expect(calls()).toBe(3)
})

it('render缺省倍率与显式默认值命中同一缓存，其他倍率不复用旧页图', async () => {
  const { owner, source, calls } = fixture('javascript', false, true)
  const implicit = await owner.render({ path: source }, {}, undefined, 'a')
  const explicit = await owner.render({ path: source }, { scale: 1.5 }, undefined, 'a')
  expect(explicit.outputDir).toBe(implicit.outputDir)
  expect(calls()).toBe(1)
  expect((await owner.render({ path: source }, { scale: 1 }, undefined, 'a')).outputDir).not.toBe(implicit.outputDir)
  expect(calls()).toBe(2)
})

it('常驻槽位在同配置下跨会话复用同一 worker 进程，脚本变更后自动淘汰旧槽位', async () => {
  const { owner, source, worker, pidLog } = fixture('libreoffice-uno', false, true)
  await owner.convert({ path: source }, 'pdf', undefined, undefined, 'a')
  await owner.convert({ path: source }, 'pdf', undefined, undefined, 'b')
  const pids = readFileSync(pidLog, 'utf8').trim().split(/\r?\n/)
  expect(pids).toHaveLength(2)
  expect(pids[0]).toBe(pids[1])
  writeFileSync(worker, `${readFileSync(worker, 'utf8')}\n// hot reload\n`)
  await owner.convert({ path: source }, 'pdf', undefined, undefined, 'c')
  const pidsAfter = readFileSync(pidLog, 'utf8').trim().split(/\r?\n/)
  expect(pidsAfter).toHaveLength(3)
  expect(pidsAfter[2]).not.toBe(pidsAfter[1])
})

it('取消阻塞作业后立即强杀并淘汰故障槽位，后续作业自动拉起全新槽位恢复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-office-recover-')), worker = join(root, 'worker.mjs'), source = join(root, 'source.txt')
  writeFileSync(source, 'data')
  writeFileSync(worker, `import {createInterface} from 'node:readline';import {writeFileSync} from 'node:fs';import {join} from 'node:path';createInterface({input:process.stdin}).on('line',line=>{const f=JSON.parse(line);if(f.params.targetFormat==='hang')return;const out=join(f.params.outputDir,'out.txt');writeFileSync(out,String(process.pid));process.stdout.write(JSON.stringify({id:f.id,ok:true,result:{outputDir:f.params.outputDir,files:[{path:out,relPath:'out.txt',bytes:String(process.pid).length,mime:'text/plain'}],backend:'javascript',warnings:[]}})+'\\n')})`)
  const owner = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker, concurrency: 1 })
  cleanup.push(async () => { await owner.dispose(); rmSync(root, { recursive: true, force: true }) })
  const first = await owner.convert({ path: source }, 'txt', undefined, undefined, 's')
  const healthyPid = readFileSync(first.files[0].path, 'utf8')
  const ac = new AbortController()
  const hanging = owner.convert({ path: source }, 'hang', ac.signal, undefined, 's')
  setTimeout(() => ac.abort(new Error('用户中断')), 80)
  await expect(hanging).rejects.toThrow('用户中断')
  expect(owner.status().poolSize).toBe(0)
  const recovered = await owner.convert({ path: source }, 'txt', undefined, undefined, 's2')
  expect(readFileSync(recovered.files[0].path, 'utf8')).not.toBe(healthyPid)
})

it('稿件链只由成功登记的同会话输入继承，普通路径和异会话无法自报链身份', async () => {
  const { owner, source } = fixture('libreoffice-uno', false, true)
  expect(owner.previewLineage('a', source)).toBeUndefined()
  const first = await owner.convert({ path: source }, 'txt', undefined, undefined, 'a')
  const lineage = owner.previewLineage('a', first.files[0].path)
  expect(lineage).toMatch(/^[a-f0-9-]{36}$/)
  expect(owner.previewLineage('b', first.files[0].path)).toBeUndefined()
  const next = await owner.convert(owner.resolveSessionOutput('a', first.files[0].path)!, 'txt', undefined, undefined, 'a')
  expect(owner.previewLineage('a', next.files[0].path)).toBe(lineage)
  const independent = await owner.convert({ path: source }, 'pdf', undefined, undefined, 'a')
  expect(owner.previewLineage('a', independent.files[0].path)).not.toBe(lineage)
})

it('worker代码、实际依赖版本和字体配置身份变化均不命中旧结果', async () => {
  const { owner, source, worker, packageJson, root, calls } = fixture()
  const initial = await owner.inspect({ path: source }, undefined, 'a')
  expect(initial.details).toEqual({ operation: 'inspect' })
  expect((await owner.inspect({ path: source }, undefined, 'a')).outputDir).toBe(initial.outputDir)
  writeFileSync(worker, `${readFileSync(worker, 'utf8')}\n// changed adapter\n`)
  const adapter = await owner.inspect({ path: source }, undefined, 'a')
  expect(adapter.outputDir).not.toBe(initial.outputDir)
  writeFileSync(packageJson, JSON.stringify({ name: 'exceljs', version: '4.4.1' }))
  const engine = await owner.inspect({ path: source }, undefined, 'a')
  expect(engine.outputDir).not.toBe(adapter.outputDir)
  vi.stubEnv('COGENT_OFFICE_FONTS_DIR', join(root, 'different-fonts'))
  expect((await owner.inspect({ path: source }, undefined, 'a')).outputDir).not.toBe(engine.outputDir)
  expect(calls()).toBe(4)
})

it('固定随包字体后 libreoffice-uno 同会话命中缓存，字体换字节立即失效；未固定字体禁用缓存', async () => {
  const unfixed = fixture('libreoffice-uno', false, false)
  vi.stubEnv('COGENT_OFFICE_FONTS_DIR', '')
  const r0 = await unfixed.owner.convert({ path: unfixed.source }, 'pdf', undefined, undefined, 'a')
  expect(r0.executionIdentity).toMatchObject({ engineId: 'libreoffice-uno', cacheable: false })
  expect(r0.executionIdentity).not.toHaveProperty('fontIdentity')
  expect((await unfixed.owner.convert({ path: unfixed.source }, 'pdf', undefined, undefined, 'a')).outputDir).not.toBe(r0.outputDir)
  expect(unfixed.calls()).toBe(2)

  const fixed = fixture('libreoffice-uno', false, true)
  const first = await fixed.owner.convert({ path: fixed.source }, 'pdf', undefined, undefined, 'a')
  expect(first.executionIdentity).toMatchObject({ engineId: 'libreoffice-uno', cacheable: true })
  expect(first.executionIdentity?.fontIdentity).toMatch(/^bundled:[a-f0-9]{64}$/)
  expect((await fixed.owner.convert({ path: fixed.source }, 'pdf', undefined, undefined, 'a')).outputDir).toBe(first.outputDir)
  expect(fixed.calls()).toBe(1)
  writeFileSync(join(fixed.fontsDir!, 'font.ttf'), 'font-v2')
  expect((await fixed.owner.convert({ path: fixed.source }, 'pdf', undefined, undefined, 'a')).outputDir).not.toBe(first.outputDir)
  expect(fixed.calls()).toBe(2)
})

it('执行期间依赖换版不签入稳定身份，也不把结果写入旧版本缓存', async () => {
  const { owner, source, worker, packageJson, calls } = fixture()
  const originalPackage = readFileSync(packageJson, 'utf8')
  const changedPackage = JSON.stringify({ name: 'exceljs', version: '4.4.1' })
  writeFileSync(worker, readFileSync(worker, 'utf8').replace('const count=', `writeFileSync(${JSON.stringify(packageJson)},${JSON.stringify(changedPackage)});const count=`))
  const first = await owner.inspect({ path: source }, undefined, 'a')
  expect(first.executionIdentity).toMatchObject({ engineVersion: 'unverified', cacheable: false })
  writeFileSync(packageJson, originalPackage)
  expect((await owner.inspect({ path: source }, undefined, 'a')).outputDir).not.toBe(first.outputDir)
  expect(calls()).toBe(2)
})

it('审阅引用不占执行槽；全部释放前TTL保留目录，取消自动释放且重复release安全', async () => {
  const { owner, source } = fixture()
  const output = await owner.convert({ path: source }, 'txt', undefined, undefined, 'a')
  const controller = new AbortController()
  const one = await owner.pinOutput('a', output.files[0].path, controller.signal)
  const two = await owner.pinOutput('a', output.files[0].path)
  expect(one.sha256).toBe(createHash('sha256').update('original').digest('hex'))
  expect(one.bytes).toBe(8)
  expect(owner.status()).toMatchObject({ busy: 0, queued: 0 })
  utimesSync(output.outputDir, new Date(0), new Date(0))
  expect(owner.cleanup(0)).toEqual([])
  controller.abort(); one.release(); one.release()
  expect(owner.cleanup(0)).toEqual([])
  two.release(); two.release()
  expect(owner.cleanup(0)).toHaveLength(1)
  expect(existsSync(output.outputDir)).toBe(false)
  expect(owner.resolveSessionOutput('a', output.files[0].path)).toBeUndefined()
})

it('篡改证据或预先取消不能遗留保护引用，坏产物回包不登记为成功缓存', async () => {
  const { owner, source } = fixture()
  const result = await owner.convert({ path: source }, 'txt', undefined, undefined, 'a')
  writeFileSync(result.files[0].path, 'tampered')
  await expect(owner.pinOutput('a', result.files[0].path)).rejects.toMatchObject({ code: 'OFFICE_INVALID_OUTPUT' })
  const controller = new AbortController(); controller.abort()
  await expect(owner.pinOutput('a', result.files[0].path, controller.signal)).rejects.toThrow('aborted')
  utimesSync(result.outputDir, new Date(0), new Date(0))
  expect(owner.cleanup(0)).toHaveLength(1)
  const invalid = fixture('javascript', true)
  await expect(invalid.owner.convert({ path: invalid.source }, 'txt', undefined, undefined, 'a')).rejects.toMatchObject({ code: 'OFFICE_INVALID_OUTPUT' })
  await expect(invalid.owner.convert({ path: invalid.source }, 'txt', undefined, undefined, 'a')).rejects.toMatchObject({ code: 'OFFICE_INVALID_OUTPUT' })
  expect(invalid.calls()).toBe(2)
})
