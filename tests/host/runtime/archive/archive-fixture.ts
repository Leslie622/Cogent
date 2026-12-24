/** store 源码测试的显式 ZIP 适配器，只处理小夹具；生产默认与生命周期另由真实 Worker 回归验证。 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readZipEntries } from '../../../../src/shared/safe-zip'
import type { ArchiveExtract } from '../../../../src/host/runtime/archive/types'

export const extractZipFixture: ArchiveExtract = ({ sourcePath, destination, limits, signal }) => {
  return Promise.resolve().then(() => {
    signal?.throwIfAborted()
    const entries = readZipEntries(readFileSync(sourcePath), limits)
    mkdirSync(destination, { mode: 0o700 })
    let totalBytes = 0
    for (const [name, bytes] of entries) {
      const target = join(destination, ...name.split('/'))
      mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, bytes)
      totalBytes += bytes.length
    }
    return { entries: entries.size, totalBytes, compressedBytesRead: 0 }
  })
}
