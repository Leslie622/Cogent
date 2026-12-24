/** 浏览器专用执行入口；只校验 ZIP，查看器代码仍按决定 41 随主应用加载。 */
import { validateOfficeArchive, type OfficeArchiveReply, type OfficeArchiveRequest } from './office-archive-profile'

interface Scope {
  onmessage: ((event: MessageEvent<OfficeArchiveRequest>) => void) | null
  postMessage(reply: OfficeArchiveReply, transfer?: Transferable[]): void
  close(): void
}
const scope = globalThis as unknown as Scope
scope.onmessage = ({ data }) => {
  try {
    if (!(data.buffer instanceof ArrayBuffer) || typeof data.name !== 'string') throw new Error('Office 文档校验请求无效')
    validateOfficeArchive(data.buffer, data.name)
    scope.postMessage({ ok: true, buffer: data.buffer }, [data.buffer])
  } catch (cause) {
    scope.postMessage({ ok: false, error: cause instanceof Error ? cause.message : String(cause) })
  } finally { scope.close() }
}
