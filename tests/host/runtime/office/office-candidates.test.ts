/** 真实受管 worker + 候选工具 + 唯一交付存储，验证同版本、实际送图与最终确认，不用模型自报hash作授权。 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfficeRuntimeOwner } from '../../../../src/host/runtime/office/runtime-owner'
import { OfficeCandidates } from '../../../../src/host/runtime/office/candidates/service'
import { createOfficeTools } from '../../../../src/host/runtime/office/tools'
import { OutputsService } from '../../../../src/host/runtime/outputs/service'
import { resizeImage, SessionManager, SettingsManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import { Agent } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Model, type ToolCall } from '@earendil-works/pi-ai'
import { convertResponsesMessages } from '@earendil-works/pi-ai/api/openai-responses-shared'
import { createCanvas } from '@napi-rs/canvas'
import { createHash } from 'node:crypto'
import type { OfficePreviewEvent } from '../../../../src/host/runtime/office/candidates/preview-history'
import { installRequestMediaSeat, type RequestMediaStreamOwner } from '../../../../src/host/runtime/attachments/request-media-seat'
import type { FileLeaseBridge } from '../../../../src/host/runtime/file-views/lease-bridge'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const clean of cleanup.splice(0)) await clean() })
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
function fixture(supportsImage = true, totalPages = 2, visualSupported = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-candidates-'))), workspace = join(root, 'ws'), worker = join(root, 'worker.mjs')
  mkdirSync(workspace)
  writeFileSync(worker, `import{createInterface}from'node:readline';import{readFileSync,writeFileSync,mkdirSync}from'node:fs';import{join}from'node:path';
    createInterface({input:process.stdin}).on('line',line=>{const f=JSON.parse(line),dir=f.params.outputDir;mkdirSync(dir,{recursive:true});let files=[],details={};
    if(f.op==='inspect'){const checks=[{name:'structure',status:'pass',required:true}];if(readFileSync(f.params.input.path,'utf8').includes('FORMULA'))checks.push({name:'calculation',status:'unverified',required:true});
    details={inspection:{format:'docx',checks,visualSupported:${visualSupported}}};const path=join(dir,'inspection.json'),data=JSON.stringify(details.inspection);writeFileSync(path,data);files=[{path,relPath:'inspection.json',mime:'application/json',bytes:Buffer.byteLength(data)}];}
    else{const pages=f.params.options?.pages??Array.from({length:${totalPages}},(_,i)=>i+1);files=pages.map(n=>{const relPath='page-'+n+'.png',path=join(dir,relPath),data=Buffer.from('${PNG}','base64');writeFileSync(path,data);return{path,relPath,mime:'image/png',bytes:data.length}});details={totalPages:${totalPages},pages:files.map((file,i)=>({relPath:file.relPath,page:pages[i],width:1,height:1}))};}
    process.stdout.write(JSON.stringify({id:f.id,ok:true,result:{outputDir:dir,files,backend:'javascript',warnings:[],details}})+'\\n');});`)
  const office = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker, concurrency: 1 })
  const run = { turnId: 'turn', owner: {} }, sessionId = 's', source = join(workspace, 'report.docx')
  let active = true, sequence = 0
  let imageLimits: { maxPerMessage?: number; maxPerRequest?: number } | undefined
  const events: OfficePreviewEvent[] = []
  writeFileSync(source, 'original')
  const candidates = new OfficeCandidates(root, office, (id, current) => active && id === sessionId && current.owner === run.owner)
  const outputs = new OutputsService(root, () => {}, { resolveOfficeCandidate: (...args) => candidates.resolve(...args) })
  outputs.begin(sessionId, run.turnId, run.owner)
  const tools = createOfficeTools({ sessionId, roots: () => [workspace], cwd: () => workspace, owner: office, candidates, candidateRun: () => run,
    canPrepareCandidate: () => true, officeSkillsActive: () => true, modelSupportsImage: () => supportsImage, modelImageLimits: () => imageLimits, leaseBridge: {} as FileLeaseBridge, resolveGrant: () => undefined })
  cleanup.push(async () => { outputs.dispose(); await outputs.drain(); await candidates.dispose(); await office.dispose(); rmSync(root, { recursive: true, force: true }) })
  const execute = async (name: string, params: Record<string, unknown>, successful = true) => {
    const callId = `call-${++sequence}`, result = await tools.find(tool => tool.name === name)!.execute(callId, params, undefined, undefined, {} as never)
    events.push(...await candidates.settle(sessionId, callId, successful, result.content))
    return result
  }
  const prepare = async () => (await execute('office_prepare', { inputs: [source] })).details as { candidateId: string; snapshots: string[] }
  const render = async (prepared: Awaited<ReturnType<typeof prepare>>, pages?: number[], successful = true) => (await execute('office_render', { input: prepared.snapshots[0], ...(pages === undefined ? {} : { pages }) }, successful)).details as { renderReceiptId: string }
  const deliver = (rendered: { renderReceiptId: string }) => {
    const confirmed = candidates.confirmModelDelivered(sessionId, [rendered.renderReceiptId], `assistant-${++sequence}`)
    events.push(...confirmed)
    return confirmed
  }
  const renderAndDeliver = async (prepared: Awaited<ReturnType<typeof prepare>>, pages?: number[], successful = true) => {
    const rendered = await render(prepared, pages, successful)
    if (successful) deliver(rendered)
    return rendered
  }
  const review = async (prepared: Awaited<ReturnType<typeof prepare>>, ids: string[], successful = true) => execute('office_review', { candidateId: prepared.candidateId, receiptIds: ids, content: 'pass', visual: 'pass', note: '逐项核对正文与数值，并检查全部页面无阻塞缺陷' }, successful)
  return { root, source, office, candidates, outputs, run, sessionId, tools, execute, prepare, render, renderAndDeliver, deliver, events, review,
    setImageLimits: (limits: typeof imageLimits) => { imageLimits = limits }, stop: () => { active = false } }
}

describe('办公候选到交付', () => {
  it('真实Agent+Office+Responses序列化：七页遇两图额度后分四批送达，首轮终审无误拒', async () => {
    const f = fixture(true, 7), prepared = await f.prepare(), manager = SessionManager.inMemory()
    f.setImageLimits({ maxPerRequest: 2 })
    const target: Model<'openai-responses'> = { id: 'glm', name: 'glm', api: 'openai-responses', provider: 'custom/glm', baseUrl: 'https://example.invalid',
      input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 4096, inputLimits: { images: { maxPerRequest: 2 } }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
    const ids: string[] = [], sent: number[] = [], reviewed: boolean[] = []
    let requests = 0
    const agent = new Agent({ sessionId: manager.getSessionId(), initialState: { model: target, tools: f.tools.filter(tool => ['office_render', 'office_review'].includes(tool.name)).map(tool => ({
      name: tool.name, label: tool.label, description: tool.description, parameters: tool.parameters,
      execute: (id, args, signal, onUpdate) => tool.execute(id, args, signal, onUpdate, {} as never)
    })) }, afterToolCall: async context => {
      const events = await f.candidates.settle(f.sessionId, context.toolCall.id, !context.isError, context.result.content)
      for (const event of events) manager.appendCustomEntry('cogent.office-preview.v1', event)
      if (context.toolCall.name === 'office_review') reviewed.push(!context.isError)
      return undefined
    }, streamFn: async (model, context, options) => {
      const step = requests++, input = convertResponsesMessages(target, context, new Set([target.provider]))
      const count = input.flatMap(item => item.type === 'function_call_output' && Array.isArray(item.output) ? item.output.filter(block => block.type === 'input_image') : []).length
      sent.push(count)
      expect(count).toBeLessThanOrEqual(2)
      await options?.onPayload?.({ input }, model)
      const last = context.messages.findLast(message => message.role === 'toolResult')
      const lastText = last?.role === 'toolResult' ? last.content.filter(block => block.type === 'text').map(block => block.text).join('\n') : ''
      if (step === 1) expect(lastText).toContain('每批不超过 2 页')
      if (step >= 2 && step <= 5) {
        const receiptId = /"renderReceiptId":"([^"]+)"/.exec(lastText)?.[1]
        expect(receiptId).toBeDefined(); ids.push(receiptId!)
      }
      const batches = [undefined, [1, 2], [3, 4], [5, 6], [7]]
      const tool: Pick<ToolCall, 'name' | 'arguments'> | undefined = step <= 4 ? { name: 'office_render', arguments: { input: prepared.snapshots[0], ...(batches[step] === undefined ? {} : { pages: batches[step] }) } }
        : step === 5 ? { name: 'office_review', arguments: { candidateId: prepared.candidateId, receiptIds: ids, content: 'pass', visual: 'pass', note: '逐批核对全部七页，立即提交终审' } } : undefined
      const stream = createAssistantMessageEventStream()
      queueMicrotask(() => stream.push({ type: 'done', reason: tool === undefined ? 'stop' : 'toolUse', message: {
        role: 'assistant', content: tool === undefined ? [{ type: 'text', text: 'done' }] : [{ type: 'toolCall', id: `call_render_${step}|fc_call_render_${step}`, ...tool }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: tool === undefined ? 'stop' : 'toolUse',
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      } }))
      return stream
    } })
    const runtime: RequestMediaStreamOwner = { streamSimple: agent.streamFunction }
    // 对齐SDK：Agent原生流只转调共享runtime，媒体座不能替换该原生函数身份。
    agent.streamFunction = (model, context, options) => runtime.streamSimple(model, context, options)
    const sdkStream = agent.streamFunction
    agent.subscribe(event => {
      if (event.type === 'message_end' && (event.message.role === 'assistant' || event.message.role === 'user' || event.message.role === 'toolResult' || event.message.role === 'system')) manager.appendMessage(event.message)
    })
    const session = { agent, settingsManager: SettingsManager.inMemory(), dispose: () => {} } as unknown as AgentSession
    installRequestMediaSeat(session, manager, { receipts: () => f.candidates.undeliveredReceipts(f.sessionId), confirm: (receipts, assistantEntryId) => f.candidates.confirmModelDelivered(f.sessionId, receipts, assistantEntryId) }, runtime)
    expect(agent.streamFunction).toBe(sdkStream)
    await agent.prompt('请逐批核对七页')
    session.dispose()
    expect(requests).toBe(7)
    expect(sent).toEqual([0, 0, 2, 2, 2, 2, 2])
    expect(reviewed).toEqual([true])
    expect(f.candidates.undeliveredReceipts(f.sessionId)).toEqual([])
    expect((await f.candidates.resolve(f.sessionId, f.run.turnId, f.run.owner, f.source, new AbortController().signal))?.candidateId).toBe(prepared.candidateId)
    expect(manager.getBranch().filter(entry => entry.type === 'custom' && entry.customType === 'cogent.office-preview.v1' && (entry.data as OfficePreviewEvent).kind === 'model_delivered')).toHaveLength(4)
  })
  it('工具结果落盘尚不能终审；成功模型响应确认后同一份回执立即可用', async () => {
    const f = fixture(), prepared = await f.prepare(), rendered = await f.render(prepared)
    const pending = f.candidates.undeliveredReceipts(f.sessionId)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ receiptId: rendered.renderReceiptId, candidateId: prepared.candidateId, total: 2, pages: [1, 2] })
    expect(pending[0].images.every(image => image.base64Bytes > 0 && /^[a-f0-9]{64}$/.test(image.sha256))).toBe(true)
    await expect(f.review(prepared, [rendered.renderReceiptId])).rejects.toThrow('全部页图')
    expect(f.deliver(rendered)).toHaveLength(1)
    expect(f.deliver(rendered)).toEqual([])
    expect(f.candidates.undeliveredReceipts(f.sessionId)).toEqual([])
    await expect(f.review(prepared, [rendered.renderReceiptId])).resolves.toBeDefined()
    expect(f.events.map(event => event.kind)).toEqual(['delivered', 'model_delivered', 'reviewed'])
  })
  it('窄模型先拒绝整稿且不留死回执；宽切窄后的旧未送达回执可由同稿新批次页并集覆盖', async () => {
    const narrow = fixture(true, 7), prepared = await narrow.prepare()
    narrow.setImageLimits({ maxPerRequest: 2 })
    const omitted = await narrow.execute('office_render', { input: prepared.snapshots[0] })
    expect(omitted.content.every(block => block.type === 'text')).toBe(true)
    expect(JSON.stringify(omitted.content)).toContain('每批不超过 2 页')
    expect(JSON.stringify(omitted.content)).toContain('静态上限不等于本次剩余额度')
    expect(JSON.stringify(omitted.content)).toContain('余量为零时请调整本轮输入')
    expect(narrow.candidates.undeliveredReceipts(narrow.sessionId)).toEqual([])
    const ids: string[] = []
    for (const pages of [[1, 2], [3, 4], [5, 6], [7]]) ids.push((await narrow.renderAndDeliver(prepared, pages)).renderReceiptId)
    await expect(narrow.review(prepared, ids)).resolves.toBeDefined()

    const switched = fixture(true, 7), other = await switched.prepare(), old = await switched.render(other)
    switched.setImageLimits({ maxPerMessage: 2, maxPerRequest: 2 })
    expect(switched.candidates.undeliveredReceipts(switched.sessionId).map(item => item.receiptId)).toEqual([old.renderReceiptId])
    const replacements: string[] = []
    for (const pages of [[1, 2], [3, 4], [5, 6]]) replacements.push((await switched.renderAndDeliver(other, pages)).renderReceiptId)
    expect(switched.candidates.undeliveredReceipts(switched.sessionId).map(item => item.receiptId)).toEqual([old.renderReceiptId])
    replacements.push((await switched.renderAndDeliver(other, [7])).renderReceiptId)
    expect(switched.candidates.undeliveredReceipts(switched.sessionId)).toEqual([])
    await expect(switched.review(other, [old.renderReceiptId])).rejects.toThrow('全部页图')
    await expect(switched.review(other, replacements)).resolves.toBeDefined()
  })
  it('不同候选的已送达页不能覆盖旧候选的未送达需求，失效回合不能被迟到确认复活', async () => {
    const f = fixture(), first = await f.prepare(), old = await f.render(first), second = await f.prepare()
    await f.renderAndDeliver(second)
    expect(f.candidates.undeliveredReceipts(f.sessionId).map(item => item.receiptId)).toEqual([old.renderReceiptId])
    f.stop()
    expect(f.deliver(old)).toEqual([])
    expect(f.candidates.undeliveredReceipts(f.sessionId)).toEqual([])
  })
  it('通过真实送图/审阅后复制冻结字节，收尾原文件改变不替换交付；证据同清单保存', async () => {
    const f = fixture(), prepared = await f.prepare()
    expect(f.office.status().busy).toBe(0)
    const rendered = await f.renderAndDeliver(prepared); await f.review(prepared, [rendered.renderReceiptId])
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
    const partial = await f.renderAndDeliver(prepared, [1])
    await expect(f.review(prepared, [partial.renderReceiptId, 'invented'])).rejects.toThrow('全部页图')
    const rejected = await f.renderAndDeliver(prepared, [2], false)
    await expect(f.review(prepared, [partial.renderReceiptId, rejected.renderReceiptId])).rejects.toThrow('全部页图')
    const rest = await f.renderAndDeliver(prepared, [2])
    await expect(f.review(prepared, [partial.renderReceiptId, rest.renderReceiptId])).resolves.toBeDefined()
  })
  it('文本模型省图与工具审阅被扩展拒绝都不能建立通过状态', async () => {
    const text = fixture(false), prepared = await text.prepare()
    await text.renderAndDeliver(prepared)
    await expect(text.review(prepared, [])).rejects.toThrow('全部页图')
    const f = fixture(), full = await f.prepare(), rendered = await f.renderAndDeliver(full)
    await f.review(full, [rendered.renderReceiptId], false)
    await expect(f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)).rejects.toThrow('未验证')
  })
  it('公式未验证不能被模型声明覆盖，原件/冻结副本篡改也不能沿用旧审阅', async () => {
    const f = fixture(); writeFileSync(f.source, 'FORMULA')
    const prepared = await f.prepare(), rendered = await f.renderAndDeliver(prepared)
    await f.review(prepared, [rendered.renderReceiptId])
    await expect(f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)).rejects.toThrow('未验证')
    const g = fixture(), complete = await g.prepare(), pages = await g.renderAndDeliver(complete)
    await g.review(complete, [pages.renderReceiptId]); writeFileSync(g.source, 'tampered')
    await expect(g.candidates.resolve('s', 'turn', g.run.owner, g.source, new AbortController().signal)).rejects.toThrow('已变化')
    writeFileSync(complete.snapshots[0], 'tampered')
    await expect(g.renderAndDeliver(complete)).rejects.toThrow('摘要')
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
    expect(f.candidates.undeliveredReceipts('s')[0].images.every(image => image.sha256 === createHash('sha256').update(Buffer.from(expected!.data, 'base64')).digest('hex') && image.base64Bytes === Buffer.byteLength(expected!.data))).toBe(true)
    f.deliver({ renderReceiptId: receipt })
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
    const r1 = await f.renderAndDeliver(v1)
    await f.review(v1, [r1.renderReceiptId])
    expect(f.candidates.previewReplacements(f.sessionId)).toEqual([])
    writeFileSync(f.source, 'revised-v2')
    const v2 = await f.prepare()
    const r2 = await f.renderAndDeliver(v2)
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
      const rendered = await f.renderAndDeliver(next)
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
    const pages = await g.renderAndDeliver(failed)
    await g.review(failed, [pages.renderReceiptId], false)
    const missing = join(g.root, 'ws', 'missing.docx')
    await expect(g.execute('office_prepare', { inputs: [missing] })).rejects.toThrow()
    await expect(g.candidates.resolve('s', 'turn', g.run.owner, g.source, new AbortController().signal)).rejects.toThrow('未验证')
  })

  it('无可用 LibreOffice 视觉渲染时 visualSupported=false 降级 visual-review 为可选，允许 visual=unverified 交付且拒绝无图强标 pass', async () => {
    const f = fixture(true, 2, false)
    const prepared = await f.prepare()
    await expect(f.execute('office_review', {
      candidateId: prepared.candidateId,
      receiptIds: [],
      content: 'pass',
      visual: 'pass',
      note: '无截图强行声称视觉通过'
    })).rejects.toThrow()

    await f.execute('office_review', {
      candidateId: prepared.candidateId,
      receiptIds: [],
      content: 'pass',
      visual: 'unverified',
      note: '当前环境未配置 LibreOffice 视觉渲染，仅完成正文与结构审阅'
    })
    const candidate = await f.candidates.resolve('s', 'turn', f.run.owner, f.source, new AbortController().signal)
    expect(candidate).toBeDefined()
  })
})
