/** PPTX DOM/媒体渲染属于opaque沙箱，主窗只给当前文件字节并接收窄阅读状态。 */
import { OfficeFrame } from './OfficeFrame'
import type { VisualPreviewProps } from '../types'
export default function PptxPreview(props: VisualPreviewProps) { return <OfficeFrame {...props} kind="pptx" /> }
