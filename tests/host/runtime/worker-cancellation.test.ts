/** 真实阻塞线程必须在取消后释放；下一请求使用新线程，迟到工作不能继续占据服务。 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkerDirectoryScanner } from '../../../src/host/runtime/file-views/scanner'
import { WorkerDiffCalculator } from '../../../src/host/runtime/changes/diff-client'

const roots: string[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
it.each(['directory', 'diff'] as const)('%s 取消阻塞线程后下一请求可完成', async kind => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-worker-cancel-')); roots.push(root)
  const worker = join(root, 'worker.mjs'), marker = join(root, 'entered')
  writeFileSync(worker, `import { parentPort } from 'node:worker_threads'; import { writeFileSync } from 'node:fs'; parentPort.on('message', m => { const block = m.request?.query === 'block' || m.before?.[0] === 1; if(block) { writeFileSync(${JSON.stringify(marker)}, 'started'); for(;;) {} } parentPort.postMessage({id:m.id,result:m.request ? {ok:true} : {status:'text',added:0,deleted:0}}) })`)
  vi.stubEnv('COGENT_FILE_VIEW_WORKER', worker)
  const scanner = new WorkerDirectoryScanner(), calculator = new WorkerDiffCalculator(worker)
  const controller = new AbortController()
  try {
    const first = kind === 'directory'
      ? scanner.run({ kind: 'search', contextId: 'x', roots: [], query: 'block', includeIgnored: false, limit: 1, operationId: 'first' }, controller.signal)
      : calculator.stat(Buffer.from([1]), null, 1000, controller.signal)
    const rejected = expect(first).rejects.toThrow('取消')
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
    controller.abort()
    await rejected
    if (kind === 'directory') await expect(scanner.run({ kind: 'search', contextId: 'x', roots: [], query: 'safe', includeIgnored: false, limit: 1, operationId: 'second' })).resolves.toEqual({ ok: true })
    else await expect(calculator.stat(Buffer.from([2]), null, 1000)).resolves.toMatchObject({ added: 0 })
  } finally { scanner.dispose(); calculator.dispose() }
})
