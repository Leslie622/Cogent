/** 归档 Worker 的内部合同：只传源路径、私有暂存路径与预算，不跨线程回传展开对象。 */
import type { ZipLimits, ZipStats } from '../../../shared/safe-zip'

export interface ArchiveRequest { sourcePath: string; destination: string; limits: ZipLimits }
export interface ArchiveExtractRequest extends ArchiveRequest { signal?: AbortSignal }
export type ArchiveExtract = (request: ArchiveExtractRequest) => Promise<ZipStats>
export type ArchiveReply = { ok: true; stats: ZipStats } | { ok: false; error: string }
