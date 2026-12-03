/** 办公子进程内验证同一份 OOXML 字节；第三方库入口不能只信 ZIP 的声明展开量。 */
import { readZipEntries, SafeZipError, visitZip, type ZipLimits } from '../../../shared/safe-zip'
import { OfficeEngineError, OFFICE_LIMITS } from './input'

const LIMITS: ZipLimits = { compressedBytes: OFFICE_LIMITS.inputBytes, entries: 20_000, entryBytes: 256 * 1024 ** 2, totalBytes: 256 * 1024 ** 2 }

function translated<T>(operation: () => T): T {
  try { return operation() }
  catch (error) {
    throw new OfficeEngineError(error instanceof SafeZipError && error.code === 'limit' ? 'OFFICE_LIMIT' : 'OFFICE_CORRUPT',
      `OOXML 解包失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 原始字节交给 ExcelJS/原生引擎前，验证全部成员的实际长度与 CRC，不保留展开副本。 */
export function validateOfficePackage(bytes: Uint8Array): void {
  translated(() => visitZip(bytes, LIMITS))
}

/** 文字/结构解析只留 XML，但其他成员同样计入预算与完整性校验。 */
export function readOfficeXml(bytes: Uint8Array): Record<string, Uint8Array> {
  return translated(() => Object.fromEntries(readZipEntries(bytes, LIMITS, entry => /\.(?:xml|rels)$/i.test(entry.name))))
}
