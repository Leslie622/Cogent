/** 独立解析执行单元；父进程持有超时/取消和输出预算。 */
import { parentPort, workerData } from 'node:worker_threads'
import { parseAttachment, type ParseRequest } from './parser'
import { inspectSheetSelection, type SheetParseRequest } from '../office/file-selection'

const diagnostics: string[] = []
for (const method of ['log', 'warn'] as const) {
  const original = console[method].bind(console)
  console[method] = (...values: unknown[]) => {
    if (diagnostics.length < 8) diagnostics.push(values.map((value) => String(value)).join(' ').slice(0, 512))
    original(...values)
  }
}

const request = workerData as ParseRequest | SheetParseRequest
const result = 'kind' in request
  ? inspectSheetSelection(request)
  : parseAttachment(request).then(parsed => ({ ...parsed, warnings: [...parsed.warnings, ...diagnostics] }))
void result.then(
  (value) => { parentPort!.postMessage({ result: value }); parentPort!.close() },
  (error: unknown) => { parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) }); parentPort!.close() }
)
