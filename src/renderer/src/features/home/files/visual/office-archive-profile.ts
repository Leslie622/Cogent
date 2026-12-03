/** Office 原始 ZIP 的纯校验策略；Node 测试和浏览器 Worker 都不需要 React。 */
import { visitZip, type ZipLimits } from '@shared/safe-zip'

export const OFFICE_ARCHIVE_LIMITS: Readonly<ZipLimits> = Object.freeze({
  compressedBytes: 200 * 1024 * 1024,
  entries: 4000,
  entryBytes: 32 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024
})
export interface OfficeArchiveRequest { buffer: ArrayBuffer; name: string }
export type OfficeArchiveReply = { ok: true; buffer: ArrayBuffer } | { ok: false; error: string }

export function isOfficeArchive(buffer: ArrayBuffer, name: string): boolean {
  const bytes = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength))
  // 老 DOC/XLS 可走各自阅读器；改名为老扩展的 ZIP 也必须通过同一门禁。
  return /\.(docx|xlsx|xlsm|pptx)$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)
}
/** 同步入口仅供纯测试或 Worker；生产 UI 通过 client 派发，不在主线程解压。 */
export function validateOfficeArchive(buffer: ArrayBuffer, name: string, limits: ZipLimits = OFFICE_ARCHIVE_LIMITS): void {
  if (buffer.byteLength > limits.compressedBytes) throw new Error('Office 文件压缩字节超过预览预算')
  if (isOfficeArchive(buffer, name)) visitZip(new Uint8Array(buffer), limits)
}
