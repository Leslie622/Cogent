/** 有界流式文件摘要；调用方控制取消，不能按mtime/size把内容当作已验证。 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

export async function fileDigest(path: string, maximumBytes: number, signal?: AbortSignal): Promise<{ sha256: string; bytes: number }> {
  const digest = createHash('sha256'); let bytes = 0
  for await (const chunk of createReadStream(path, { signal })) {
    bytes += (chunk as Buffer).length
    if (bytes > maximumBytes) throw new Error('文件摘要输入超过大小上限')
    digest.update(chunk as Buffer)
  }
  signal?.throwIfAborted()
  return { sha256: digest.digest('hex'), bytes }
}
