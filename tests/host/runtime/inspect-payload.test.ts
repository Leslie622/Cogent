/** 请求观测的摘要引用必须保全真实请求与导出闭包，并随内存/落盘引用滚动回收。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionInspector } from '../../../src/host/runtime/inspector'
import { InspectStore } from '../../../src/host/storage/inspect-store'
import { projectInspectPayload, restoreInspectPayload } from '../../../src/host/runtime/inspect-payload'
import type { InspectEntryDetail } from '../../../src/protocol'

const roots: string[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const model = { provider: 'p', id: 'm', api: 'openai-completions' }
const image = Buffer.alloc(12_000, 123).toString('base64')
function request() { return { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }] }, { role: 'user', content: [{ source: { type: 'base64', data: image } }] }], tools: [{ name: 'x' }] } }

describe('inspect 请求二进制观测投影', () => {
  it('重复二进制只留一份，同摘要引用可重建原请求且不改调用方对象', () => {
    const payload = request(), original = JSON.stringify(payload), inspector = new SessionInspector(() => {})
    inspector.apiRequest(payload, model); inspector.apiRequest(payload, model)
    const [a, b] = inspector.entries().filter(entry => entry.kind === 'api.request').map(entry => inspector.detail(entry.seq)!)
    expect(JSON.stringify(payload)).toBe(original)
    expect(a.blocks[0].name).toContain('请求观测投影')
    expect(a.blocks[0].content).not.toContain(image)
    expect(a.binary).toHaveLength(1); expect(a.binary![0]).toBe(b.binary![0])
    const projection = JSON.parse(a.blocks[0].content) as { originalBytes: number; payload: unknown }
    expect(projection.originalBytes).toBe(Buffer.byteLength(original))
    expect(restoreInspectPayload(projection.payload, a.binary!)).toEqual(payload)
    const exported = JSON.parse(JSON.stringify({ entries: inspector.entries(), details: [a, b] })) as { details: InspectEntryDetail[] }
    const exportedProjection = JSON.parse(exported.details[0].blocks[0].content) as { payload: unknown }
    expect(restoreInspectPayload(exportedProjection.payload, exported.details[0].binary!)).toEqual(payload)
    for (let index = 0; index < 150; index++) inspector.toolStarted('read', { path: `${index}` })
    expect(inspector.detail(a.seq)).toBeUndefined(); expect(inspector.detail(b.seq)).toBeUndefined()
  })

  it('落盘按摘要只存一份，重启可读闭包；滚动丢完引用后清理对象', () => {
    const root = mkdtempSync(join(tmpdir(), 'cogent-inspect-projection-')); roots.push(root)
    const store = new InspectStore(root), inspector = new SessionInspector(() => {}, [], record => store.append('session', record))
    inspector.apiRequest(request(), model); inspector.apiRequest(request(), model)
    expect(readdirSync(join(root, 'inspect/session.binary'))).toHaveLength(1)
    expect(readFileSync(join(root, 'inspect/session.jsonl'), 'utf8')).not.toContain(image)
    const restored = new SessionInspector(() => {}, new InspectStore(root).load('session'))
    const detail = restored.detail(restored.entries()[0].seq)!
    const projection = JSON.parse(detail.blocks[0].content) as { payload: unknown }
    expect(restoreInspectPayload(projection.payload, detail.binary!)).toEqual(request())
    for (let index = 0; index < 1250; index++) inspector.turnStarted()
    expect(readdirSync(join(root, 'inspect/session.binary'))).toEqual([])
  })

  it('独立关闭开关恢复原生观测，普通长文字不误识别二进制', () => {
    vi.stubEnv('COGENT_INSPECT_BINARY_PROJECTION', '0')
    const inspector = new SessionInspector(() => {})
    inspector.apiRequest(request(), model)
    expect(inspector.detail(inspector.entries()[0].seq)?.binary).toBeUndefined()
    expect(inspector.detail(inspector.entries()[0].seq)?.blocks[0].content).toContain(image)
    vi.stubEnv('COGENT_INSPECT_BINARY_PROJECTION', '1')
    inspector.apiRequest({ messages: [{ content: 'Abcd'.repeat(4000) }] }, model)
    expect(inspector.detail(inspector.entries().at(-1)!.seq)?.binary).toBeUndefined()
  })

  it('累计二进制超 16MiB 时按单块降级标注，不整条抛错且保留前序去重引用', () => {
    const big1 = Buffer.alloc(10 * 1024 * 1024, 65).toString('base64')
    const big2 = Buffer.alloc(9 * 1024 * 1024, 66).toString('base64')
    const projection = projectInspectPayload({
      messages: [
        { content: [{ data: `data:image/png;base64,${big1}` }, { data: `data:image/png;base64,${big1}` }] },
        { content: [{ data: `data:image/png;base64,${big2}` }] }
      ]
    })
    expect(projection.binary).toHaveLength(1)
    const serialized = JSON.stringify(projection.value)
    expect(serialized).toContain('$cogentBinary')
    expect(serialized).toContain('$cogentBinaryOmitted')
    expect(serialized).toContain('exceeds-16MiB-budget')
    expect(serialized).not.toContain(big2)
  })
})
