/**
 * 办公引擎子进程入口（由 OfficeRuntimeOwner 池化复用，也兼容 cogent-office 一次一帧后退出；out/main/office-worker.js）。
 * 协议：stdin 每行一帧 `{ id, op, params }`，stdout 每行一回 `{ id, ok: true, result } | { id, ok: false, error: { code, message } }`；
 * 同进程持有单一 ResidentUnoSession，避免每单冷启动 soffice；stdin 关闭或收到信号时优雅清理 UNO 子树。
 */
import { createInterface } from 'node:readline'
import { createEngine, OfficeEngineError, type OfficeEngine } from './engine'
import { ResidentUnoSession } from './engines/full-office'
import { inspectCandidate } from './candidate-checks'

interface Frame { id: string; op: string; params: Record<string, unknown> }

const unoSession = new ResidentUnoSession()
const engine: OfficeEngine = createEngine(unoSession)
let chain: Promise<unknown> = Promise.resolve()

async function handle(frame: Frame): Promise<unknown> {
  if (frame.op === 'inspect') {
    const skipColdCalc = frame.params.skipColdCalc === true
    return inspectCandidate(frame.params.input as never, String(frame.params.outputDir), undefined, {
      skipColdCalc,
      recalculate: (input, dir, signal) => engine.recalculate(input, dir, signal),
      visualSupported: format => engine.capabilities().render.includes(format)
    })
  }
  switch (frame.op) {
    case 'capabilities': return engine.capabilities()
    case 'convert': return engine.convert(frame.params.input as never, String(frame.params.targetFormat), String(frame.params.outputDir))
    case 'render': {
      const raw = typeof frame.params.options === 'object' && frame.params.options !== null ? frame.params.options as Record<string, unknown> : {}
      const options: { pages?: number[]; scale?: number } = {
        ...(Array.isArray(raw.pages) ? { pages: raw.pages.filter((p): p is number => typeof p === 'number') } : {}),
        ...(typeof raw.scale === 'number' ? { scale: raw.scale } : {})
      }
      return engine.render(frame.params.input as never, String(frame.params.outputDir), options)
    }
    case 'recalculate': return engine.recalculate(frame.params.input as never, String(frame.params.outputDir))
    case 'update_fields': return engine.updateFields(frame.params.input as never, String(frame.params.outputDir))
    default: throw new OfficeEngineError('OFFICE_UNSUPPORTED', `未知作业：${frame.op}`)
  }
}

const send = (frame: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(frame)}\n`) }

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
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

const shutdown = (): void => {
  chain = chain.finally(async () => {
    await engine.dispose()
    process.exit(0)
  })
}
rl.once('close', shutdown)
process.once('SIGTERM', () => { rl.close(); void engine.dispose().finally(() => process.exit(0)) })
process.once('SIGINT', () => { rl.close(); void engine.dispose().finally(() => process.exit(0)) })
