/** 候选的确定性检查在办公 worker 中执行；冷重算经调用方受管通道执行，不私起第二份引擎。 */
import { XMLValidator } from 'fast-xml-parser'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { readInput, OfficeEngineError, type OfficeInput } from './input'
import { readOfficeXml } from './archive'
import { parseDocumentModel } from './document-model'
import type { OfficeJobResult } from './engine'
import { compareCalculation } from './engines/calculation-check'

export interface CandidateCheck {
  name: string
  status: 'pass' | 'fail' | 'unverified' | 'not-applicable'
  required: boolean
  reason?: string
}
export interface CandidateInspection { format: 'pdf' | 'docx' | 'pptx' | 'xlsx'; checks: CandidateCheck[]; visualSupported?: boolean }

export async function inspectCandidate(
  input: OfficeInput,
  outputDir: string,
  signal?: AbortSignal,
  options: {
    skipColdCalc?: boolean
    recalculate?: (input: OfficeInput, dir: string, signal?: AbortSignal) => Promise<OfficeJobResult>
    visualSupported?: (format: CandidateInspection['format']) => boolean
  } = {}
): Promise<OfficeJobResult> {
  const { bytes, name } = await readInput(input, signal)
  const format = /\.(pdf|docx|pptx|xlsx)$/i.exec(name)?.[1].toLowerCase() as CandidateInspection['format'] | undefined
  if (format === undefined) throw new OfficeEngineError('OFFICE_UNSUPPORTED', '终审候选仅支持 PDF/DOCX/PPTX/XLSX；XLSM 不能经 XLSX 路径认证')
  const checks: CandidateCheck[] = []
  let calculationEvidence: Record<string, unknown> | undefined
  if (format !== 'pdf') {
    const entries = readOfficeXml(bytes)
    const main = { docx: 'word/document.xml', pptx: 'ppt/presentation.xml', xlsx: 'xl/workbook.xml' }[format]
    if (!Object.hasOwn(entries, main) || !Object.hasOwn(entries, '[Content_Types].xml')) throw new OfficeEngineError('OFFICE_CORRUPT', '候选缺少 OOXML 主部件或内容类型')
    for (const [path, data] of Object.entries(entries)) {
      const xml = new TextDecoder('utf-8', { fatal: true }).decode(data)
      if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) throw new OfficeEngineError('OFFICE_CORRUPT', `XML 非法或包含实体声明：${path}`)
    }
    checks.push({ name: 'archive-xml', status: 'pass', required: true, reason: '已验证受限 ZIP 路径/真实展开量/CRC、主部件及 XML 格式；不含完整 XSD/关系与业务校验' })
    if (format === 'xlsx') {
      const sheets = Object.entries(entries).filter(([path]) => /^xl\/worksheets\/.*\.xml$/.test(path)).map(([, data]) => new TextDecoder().decode(data))
      const errors = sheets.some(xml => /<(?:[\w.-]+:)?c\b[^>]*\bt=["']e["']/.test(xml))
      const formulas = sheets.some(xml => /<(?:[\w.-]+:)?f(?:\s|\/?>)/.test(xml))
      checks.push({ name: 'calculation', status: errors ? 'fail' : formulas ? 'unverified' : 'not-applicable', required: errors || formulas,
        reason: errors ? '冻结工作簿中存在错误值单元格' : formulas ? '存在公式；本检查不证明缓存新鲜或业务计算正确，需后续真实重算/探针能力' : '未发现公式与错误单元格' })
      if (!options.skipColdCalc && formulas && !errors && process.env.COGENT_OFFICE_COLD_CALC === '1') {
        const temporary = mkdtempSync(join(tmpdir(), 'cogent-cold-calc-'))
        try {
          const result = options.recalculate !== undefined
            ? await options.recalculate(input, temporary, signal)
            : await (await import('./engine')).createEngine().recalculate(input, temporary, signal)
          const comparison = await compareCalculation(bytes, readFileSync(result.files[0].path))
          checks[checks.length - 1] = comparison.check
          calculationEvidence = { ...comparison.evidence, backend: result.backend, execution: result.details }
        } catch (error) {
          signal?.throwIfAborted()
          calculationEvidence = { status: 'unverified', error: error instanceof Error ? error.message : String(error) }
        } finally { rmSync(temporary, { recursive: true, force: true }) }
      }
    }
  }
  signal?.throwIfAborted()
  await parseDocumentModel(bytes, format)
  checks.push({ name: 'readable-structure', status: 'pass', required: true, reason: '受支持结构可解析；不证明高级格式、逻辑页码或原稿保真' })
  const visualSupported = options.visualSupported?.(format) ?? true
  const inspection = { format, checks, visualSupported, ...(calculationEvidence === undefined ? {} : { calculationEvidence }) } satisfies CandidateInspection & { calculationEvidence?: Record<string, unknown> }
  mkdirSync(outputDir, { recursive: true })
  const path = join(outputDir, 'inspection.json'), text = JSON.stringify(inspection)
  writeFileSync(path, text)
  return { outputDir, files: [{ path, relPath: 'inspection.json', mime: 'application/json', bytes: Buffer.byteLength(text) }], backend: 'javascript', warnings: [], details: { inspection } }
}
