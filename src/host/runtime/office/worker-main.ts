/**
 * 办公引擎子进程入口（由 OfficeRuntimeOwner spawn；out/main/office-worker.js）。
 * 协议：stdin 每行一帧 `{ id, op, params }`，stdout 每行一回 `{ id, ok: true, result } | { id, ok: false, error: { code, message } }`；
 * 走 stdio 而非 fork IPC，避免 ESM 入口在部分 Node 版本上 IPC 通道初始化时序差异。
 * 一个子进程可串行处理多个作业；父侧按作业 spawn 以获得干净的崩溃隔离与进程树回收。
 */
import { createInterface } from 'node:readline'
import { createEngine, loadNativeBackend, OfficeEngineError, type OfficeEngine } from './engine'

interface Frame { id: string; op: string; params: Record<string, unknown> }

let engine: OfficeEngine | undefined
let chain: Promise<unknown> = Promise.resolve()

async function handle(frame: Frame): Promise<unknown> {
  engine ??= createEngine(await loadNativeBackend(process.env.COGENT_LIBREOFFICE_KIT_ROOT))
  switch (frame.op) {
    case 'capabilities': return engine.capabilities()
    case 'convert': return engine.convert(frame.params.input as never, String(frame.params.targetFormat), String(frame.params.outputDir))
    case 'render': return engine.render(frame.params.input as never, String(frame.params.outputDir), (frame.params.options ?? {}))
    case 'recalculate': return engine.recalculate(frame.params.input as never, String(frame.params.outputDir))
    default: throw new OfficeEngineError('OFFICE_UNSUPPORTED', `未知作业：${frame.op}`)
  }
}

const send = (frame: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(frame)}\n`) }

createInterface({ input: process.stdin }).on('line', (line) => {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return }
  if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { id?: unknown }).id !== 'string') return
  const frame = parsed as Frame
  chain = chain.then(async () => {
    try { send({ id: frame.id, ok: true, result: await handle(frame) }) }
    catch (error) {
      const code = error instanceof OfficeEngineError ? error.code : 'OFFICE_CORRUPT'
      const message = error instanceof Error ? error.message : String(error)
      if (!(error instanceof OfficeEngineError)) process.stderr.write(`[office-worker] ${message}\n`)
      send({ id: frame.id, ok: false, error: { code, message } })
    }
  })
})
