/** 不可信DOC/DOCX解析与排版只在无同源权限的Office沙箱执行。 */
import { OfficeFrame } from './OfficeFrame'
import type { VisualPreviewProps } from './types'
export default function DocxPreview(props: VisualPreviewProps) { return <OfficeFrame {...props} kind="docx" /> }
