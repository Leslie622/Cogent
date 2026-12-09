/** 真实受管 worker + 候选工具 + 唯一交付存储，验证同版本、实际送图与最终确认，不用模型自报hash作授权。 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfficeRuntimeOwner } from '../../../src/host/runtime/office/runtime-owner'
import { OfficeCandidates } from '../../../src/host/runtime/office/candidates/service'
import { createOfficeTools } from '../../../src/host/runtime/office/tools'
import { OutputsService } from '../../../src/host/runtime/outputs/service'
import { resizeImage } from '@earendil-works/pi-coding-agent'
import { createCanvas } from '@napi-rs/canvas'
import type { FileLeaseBridge } from '../../../src/host/runtime/file-views/lease-bridge'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const clean of cleanup.splice(0)) await clean() })
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
function fixture(supportsImage = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-candidates-'))), workspace = join(root, 'ws'), worker = join(root, 'worker.mjs')
  mkdirSync(workspace)
  writeFileSync(worker, `import{createInterface}from'node:readline';import{readFileSync,writeFileSync,mkdirSync}from'node:fs';import{join}from'node:path';
    createInterface({input:process.stdin}).on('line',line=>{const f=JSON.parse(line),dir=f.params.outputDir;mkdirSync(dir,{recursive:true});let files=[],details={};
    if(f.op==='inspect'){const checks=[{name:'structure',status:'pass',required:true}];if(readFileSync(f.params.input.path,'utf8').includes('FORMULA'))checks.push({name:'calculation',status:'unverified',required:true});
    details={inspection:{format:'docx',checks}};const path=join(dir,'inspection.json'),data=JSON.stringify(details.inspection);writeFileSync(path,data);files=[{path,relPath:'inspection.json',mime:'application/json',bytes:Buffer.byteLength(data)}];}
    else{const pages=f.params.options?.pages??[1,2];files=pages.map(n=>{const relPath='page-'+n+'.png',path=join(dir,relPath),data=Buffer.from('${PNG}','base64');writeFileSync(path,data);return{path,relPath,mime:'image/png',bytes:data.length}});details={totalPages:2,pages:files.map((file,i)=>({relPath:file.relPath,page:pages[i],width:1,height:1}))};}
    process.stdout.write(JSON.stringify({id:f.id,ok:true,result:{outputDir:dir,files,backend:'javascript',warnings:[],details}})+'\\n');});`)
  const office = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker, concurrency: 1 })
  const run = { turnId: 'turn', owner: {} }, sessionId = 's', source = join(workspace, 'report.docx')
  let active = true, sequence = 0
  writeFileSync(source, 'original')
  const candidates = new OfficeCandidates(root, office, (id, current) => active && id === sessionId && current.owner === run.owner)
  const outputs = new OutputsService(root, () => {}, { resolveOfficeCandidate: (...args) => candidates.resolve(...args) })
  outputs.begin(sessionId, run.turnId, run.owner)
  const tools = createOfficeTools({ sessionId, roots: () => [workspace], cwd: () => workspace, owner: office, candidates, candidateRun: () => run,
    canPrepareCandidate: () => true, officeSkillsActive: () => true, modelSupportsImage: () => supportsImage, leaseBridge: {} as FileLeaseBridge, resolveGrant: () => undefined })
  cleanup.push(async () => { outputs.dispose(); await outputs.drain(); await candidates.dispose(); await office.dispose(); rmSync(root, { recursive: true, force: true }) })
  const execute = async (name: string, params: Record<string, unknown>, successful = true) => {
    const callId = `call-${++sequence}`, result = await tools.find(tool => tool.name === name)!.execute(callId, params, undefined, undefined, {} as never)
    await candidates.settle(sessionId, callId, successful, result.content)
    return result
  }
  const prepare = async () => (await execute('office_prepare', { inputs: [source] })).details as { candidateId: string; snapshots: string[] }
  const render = async (prepared: Awaited<ReturnType<typeof prepare>>, pages?: number[], successful = true) => (await execute('office_render', { input: prepared.snapshots[0], ...(pages === undefined ? {} : { pages }) }, successful)).details as { renderReceiptId: string }
  const review = async (prepared: Awaited<ReturnType<typeof prepare>>, ids: string[], successful = true) => execute('office_review', { candidateId: prepared.candidateId, receiptIds: ids, content: 'pass', visual: 'pass', note: '逐项核对正文与数值，并检查全部页面无阻塞缺陷' }, successful)
  return { root, source, office, candidates, outputs, run, sessionId, tools, execute, prepare, render, review, stop: () => { active = false } }
}

describe('办公候选到交付', () => {
  it('通过真实送图/审阅后复制冻结字节，收尾原文件改变不替换交付；证据同清单保存', async () => {
    const f = fixture(), prepared = await f.prepare()
    expect(f.office.status().busy).toBe(0)
    const rendered = await f.render(prepared); await f.review(prepared, [rendered.renderReceiptId])
    const context = { version: 1 as const, cwd: join(f.root, 'ws'), platform: process.platform, turnId: 'turn', userEntryId: 'entry', roots: [join(f.root, 'ws')] }
    await f.outputs.stage('s', context, f.run.owner, 'publish', [{ path: f.source }]); await f.outputs.settle('s', 'publish', true)
    writeFileSync(f.source, 'changed!')
    await f.outputs.finalize('s', 'turn', f.run.owner, 'completed')
    const item = (await f.outputs.get('s'))[0].published[0]
    expect(item.office?.candidateId).toBe(prepared.candidateId)
    expect(item.office?.evidence.some(entry => entry.kind === 'model-review')).toBe(true)
    expect(readFileSync(await f.outputs.storage.verify(item), 'utf8')).toBe('original')
    await f.candidates.releaseRun('s', f.run.owner)
    expect(existsSync(prepared.snapshots[0])).toBe(false)
    expect(readFileSync(await f.outputs.storage.verify(item), 'utf8')).toBe('original')
  })
  it('拒绝缺页、未知凭据与被最终扩展判错的送图；补齐后才可审阅', async () => {
    const f = fixture(), prepared = await f.prepare()
    const partial = await f.render(prepared, [1])
    await expect(f.review(prepared, [partial.renderReceiptId, 'invented'])).rejects.toThrow('全部页图')
    const rejected = await f.render(prepared, [2], false)
    await expect(f.review(prepared, [partial.renderReceiptId, rejected.renderReceiptId])).rejects.toThrow('全部页图')
    const rest = await f.render(prepared, [2])
    await expect(f.review(prepared, [partial.renderReceiptId, rest.renderReceiptId])).resolves.toBeDefined()
  })
  it('文本模型省图与工具审阅被扩展拒绝都不能建立通过状态', async () => {
    const text = fixture(false), prepared = await text.prepare()
    await text.render(prepared)
    await expect(text.review(prepared, [])).rejects.toThrow('全部页图')
    const f = fixture(), full = await f.prepare(), rendered = await f.render(full)
    await f.review(full, [rendered.renderReceiptId], false)
    await expect(f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)).rejects.toThrow('未验证')
  })
  it('公式未验证不能被模型声明覆盖，原件/冻结副本篡改也不能沿用旧审阅', async () => {
    const f = fixture(); writeFileSync(f.source, 'FORMULA')
    const prepared = await f.prepare(), rendered = await f.render(prepared)
    await f.review(prepared, [rendered.renderReceiptId])
    await expect(f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)).rejects.toThrow('未验证')
    const g = fixture(), complete = await g.prepare(), pages = await g.render(complete)
    await g.review(complete, [pages.renderReceiptId]); writeFileSync(g.source, 'tampered')
    await expect(g.candidates.resolve('s', 'turn', g.run.owner, g.source, new AbortController().signal)).rejects.toThrow('已变化')
    writeFileSync(complete.snapshots[0], 'tampered')
    await expect(g.render(complete)).rejects.toThrow('摘要')
  })
  it('旧回合/跨会话拒绝，回合回收撤销候选且不占worker槽；数量预算明确拒绝', async () => {
    const f = fixture(), prepared = await f.prepare()
    expect(f.candidates.input('other', f.run, prepared.snapshots[0])).toBeUndefined()
    for (let i = 0; i < 3; i++) await f.prepare()
    await expect(f.prepare()).rejects.toThrow('数量超限')
    expect(f.office.status().busy).toBe(0)
    f.stop(); await f.candidates.releaseRun('s', f.run.owner)
    expect(existsSync(prepared.snapshots[0])).toBe(false)
    await expect(f.prepare()).rejects.toThrow('回合已失效')
  })
  it('宽工作区根不开放其他会话的候选；已登记产物篡改不能借prepare取得新身份', async () => {
    const f = fixture(), prepared = await f.prepare()
    const tools = createOfficeTools({ sessionId: 'other', roots: () => [f.root], owner: f.office, candidates: f.candidates, candidateRun: () => f.run,
      leaseBridge: {} as FileLeaseBridge, resolveGrant: () => undefined, modelSupportsImage: () => true, officeSkillsActive: () => true })
    await expect(tools.find(tool => tool.name === 'office_render')!.execute('outside', { input: prepared.snapshots[0] }, undefined, undefined, {} as never)).rejects.toThrow('候选私有目录')
    await expect(f.candidates.resolve('other', 'turn', {}, prepared.snapshots[0], new AbortController().signal)).rejects.toThrow('不能回落普通申报')
    const inspected = await f.office.inspect({ path: f.source }, undefined, 's'), output = inspected.files[0].path
    writeFileSync(output, 'tampered')
    await expect(f.execute('office_prepare', { inputs: [output] })).rejects.toThrow('内容已变化')
  })
  it('pi按模型限制缩图后认领确定性派生并保存送达字节，任意扩展换图不能通过', async () => {
    const f = fixture(), canvas = createCanvas(20, 10)
    const original = canvas.toBuffer('image/png'), expected = await resizeImage(original, 'image/png', { maxWidth: 5, maxHeight: 5 })
    expect(expected).not.toBeNull()
    const prepared = await f.prepare(), path = f.root + '/worker.mjs'
    writeFileSync(path, readFileSync(path, 'utf8').replace(PNG, original.toString('base64')))
    const tool = f.tools.find(tool => tool.name === 'office_render')!
    const result = await tool.execute('resized', { input: prepared.snapshots[0] }, undefined, undefined, {} as never)
    const normalized = result.content.map(block => block.type === 'image' ? { type: 'image', data: expected!.data, mimeType: expected!.mimeType } : block)
    await f.candidates.settle('s', 'resized', true, normalized, { autoResizeImages: true, resizeOptions: { maxWidth: 5, maxHeight: 5 } })
    const receipt = (result.details as { renderReceiptId: string }).renderReceiptId
    await f.review(prepared, [receipt])
    const candidate = await f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)
    expect(candidate?.evidence.some(item => item.kind === 'delivered-page-image')).toBe(true)
    const g = fixture(), other = await g.prepare(), replaced = await g.tools.find(tool => tool.name === 'office_render')!.execute('replaced', { input: other.snapshots[0] }, undefined, undefined, {} as never)
    await g.candidates.settle('s', 'replaced', true, normalized, { autoResizeImages: true, resizeOptions: { maxWidth: 5, maxHeight: 5 } })
    await expect(g.review(other, [(replaced.details as { renderReceiptId: string }).renderReceiptId])).rejects.toThrow('全部页图')
  })
  it('工作区连续两次 prepare→render→review 同一规范路径建立 C2 折叠替代，但不影响不同文件', async () => {
    const f = fixture()
    const v1 = await f.prepare()
    const r1 = await f.render(v1)
    await f.review(v1, [r1.renderReceiptId])
    expect(f.candidates.previewReplacements(f.sessionId)).toEqual([])
    writeFileSync(f.source, 'revised-v2')
    const v2 = await f.prepare()
    const r2 = await f.render(v2)
    await f.review(v2, [r2.renderReceiptId])
    const folded = f.candidates.previewReplacements(f.sessionId)
    expect(folded).toHaveLength(1)
    expect(folded[0].replacementCandidateId).toBe(v2.candidateId)
  })
  it('修改源文件重制或审阅淘汰后连续超过 4 轮 prepare 不阻塞额度，且保底拦截失败后的替代 prepare 绕过', async () => {
    const f = fixture()
    for (let i = 1; i <= 6; i++) {
      writeFileSync(f.source, `draft-v${i}`)
      const next = await f.prepare()
      const rendered = await f.render(next)
      if (i < 6) {
        // 模拟模型显式标未通过后继续改稿，或直接改文件重 prepare
        if (i % 2 === 0) await f.review(next, [rendered.renderReceiptId], false)
      } else {
        await f.review(next, [rendered.renderReceiptId])
      }
    }
    const candidate = await f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)
    expect(candidate).toBeDefined()
    expect(f.candidates.previewReplacements(f.sessionId).length).toBeGreaterThanOrEqual(1)

    // 若淘汰了未验证候选而后续新 prepare 半途失败，仍禁止对原路径回落无认证交付
    const g = fixture()
    const failed = await g.prepare()
    const pages = await g.render(failed)
    await g.review(failed, [pages.renderReceiptId], false)
    const missing = join(g.root, 'ws', 'missing.docx')
    await expect(g.execute('office_prepare', { inputs: [missing] })).rejects.toThrow()
    await expect(g.candidates.resolve('s', 'turn', g.run.owner, g.source, new AbortController().signal)).rejects.toThrow('未验证')
  })
})
