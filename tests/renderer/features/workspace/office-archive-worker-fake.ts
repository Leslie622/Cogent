/** 真实消息/transfer 形状，测试显式触发校验完成或迟到消息。 */
import { validateOfficeArchive, type OfficeArchiveReply, type OfficeArchiveRequest } from '@/features/files/visual/office/office-archive-profile'

export class ArchiveWorkerFake extends EventTarget {
  static instances: ArchiveWorkerFake[] = []
  request?: OfficeArchiveRequest
  transfers?: Transferable[]
  terminateCount = 0
  constructor() { super(); ArchiveWorkerFake.instances.push(this) }
  postMessage(request: OfficeArchiveRequest, transfers: Transferable[]): void { this.request = request; this.transfers = transfers }
  terminate(): void { this.terminateCount++ }
  reply(reply: OfficeArchiveReply): void { this.dispatchEvent(new MessageEvent('message', { data: reply })) }
  complete(): void {
    if (this.request === undefined) throw new Error('尚未收到验证请求')
    try {
      validateOfficeArchive(this.request.buffer, this.request.name)
      this.reply({ ok: true, buffer: this.request.buffer })
    } catch (cause) { this.reply({ ok: false, error: cause instanceof Error ? cause.message : String(cause) }) }
  }
}
