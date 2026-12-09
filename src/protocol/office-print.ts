/** Host→Main 的受限静态打印合同；字节传输不开放任意文件或 renderer 调用。 */
export interface OfficePrintRequest { requestId: string; html: string; landscape?: boolean }
export interface OfficePrintResult { requestId: string; pdfBase64?: string; error?: string }
export interface OfficePrintMethods { 'office.print.result': { params: OfficePrintResult; result: { accepted: boolean } } }
export interface OfficePrintEvents {
  'office.print.request': OfficePrintRequest
  'office.print.cancel': { requestId: string }
}
