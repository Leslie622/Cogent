/** 仅持有 owner 认领的生成预览来源；确认新版本视觉审阅后才允许折叠同一链的旧物理页。 */
export interface OfficePreviewReplacement { callId: string; images: Array<{ sha256: string; page: number }>; replacementCandidateId: string; reviewCallId: string }
interface Preview {
  sessionId: string; candidateId: string; chain: string; fileSha256: string; callId: string
  images: Array<{ sha256: string; page: number }>; reviewCallId?: string
}
export class OfficePreviewHistory {
  private readonly previews: Preview[] = []
  delivered(preview: Omit<Preview, 'reviewCallId'>): void {
    this.previews.push(preview)
    if (this.previews.length > 512) this.previews.shift()
  }
  reviewed(sessionId: string, candidateId: string, reviewCallId: string): void {
    for (const preview of this.previews) if (preview.sessionId === sessionId && preview.candidateId === candidateId) preview.reviewCallId = reviewCallId
  }
  replacements(sessionId: string): OfficePreviewReplacement[] {
    const output: OfficePreviewReplacement[] = []
    for (const [index, old] of this.previews.entries()) {
      if (old.sessionId !== sessionId) continue
      const newer = this.previews.slice(index + 1).filter(item => item.sessionId === sessionId && item.chain === old.chain && item.fileSha256 !== old.fileSha256 && item.reviewCallId !== undefined)
      const pages = new Set(newer.flatMap(item => item.images.map(image => image.page)))
      // 空白/重复页可能产生相同图像摘要；仅替代该摘要全部对应物理页均已审阅的情况。
      const images = old.images.filter(image => pages.has(image.page) && old.images.filter(other => other.sha256 === image.sha256).every(other => pages.has(other.page)))
      if (images.length > 0) output.push({ callId: old.callId, images, replacementCandidateId: newer.at(-1)!.candidateId, reviewCallId: newer.at(-1)!.reviewCallId! })
    }
    return output
  }
  release(sessionId: string): void { for (let i = this.previews.length - 1; i >= 0; i--) if (this.previews[i].sessionId === sessionId) this.previews.splice(i, 1) }
}
