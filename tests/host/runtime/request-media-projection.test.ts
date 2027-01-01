/** 真实 pi 消息形状的请求投影回归：原文无损、当前输入硬保护、候选回执不半裁及可执行恢复。 */
import { createHash } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Api, ImageContent, Model, UserMessage } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { createRequestMediaProjector, projectRequestMedia, type RequestMediaReceipt } from '../../../src/host/runtime/attachments/request-media-projection'

const picture = (text: string): ImageContent => ({ type: 'image', mimeType: 'image/png', data: Buffer.from(text).toString('base64') })
const hash = (image: ImageContent): string => createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex')
const model = (images?: { maxPerMessage?: number; maxPerRequest?: number }, imageInput = true): Model<Api> => ({ input: imageInput ? ['text', 'image'] : ['text'], inputLimits: images === undefined ? undefined : { images } } as Model<Api>)
const user = (...images: ImageContent[]): UserMessage => ({ role: 'user', content: [{ type: 'text', text: '真实用户要求' }, ...images], timestamp: 1 })
const tool = (callId: string, ...images: ImageContent[]): AgentMessage => ({ role: 'toolResult', toolCallId: callId, toolName: 'office_render', content: [{ type: 'text', text: `原始标签与工具说明 ${callId}` }, ...images], isError: false, timestamp: 2 })
const custom = (...images: ImageContent[]): AgentMessage => ({ role: 'custom', customType: 'extension-next-turn', content: [{ type: 'text', text: '本轮关联输入' }, ...images], display: false, timestamp: 3 })
const receipt = (callId: string, images: ImageContent[], pages = images.map((_, index) => index + 1)): RequestMediaReceipt => ({
  receiptId: `receipt-${callId}`, candidateId: 'candidate', callId, fileSha256: 'frozen-file', total: Math.max(...pages), pages,
  images: images.map((image, index) => ({ page: pages[index], sha256: hash(image), base64Bytes: image.data.length }))
})

describe('请求级媒体投影', () => {
  it('Pi每轮克隆图片对象后仍复用摘要，离开上下文后不保留base64索引', () => {
    const project = createRequestMediaProjector(), image = picture('cloned history'), expected = hash(image)
    const messages = [user(), tool('repeated', image, image)]
    const decode = vi.spyOn(Buffer, 'from')
    try {
      const first = project(structuredClone(messages), model())
      const second = project(structuredClone(messages), model())
      const text = project(structuredClone(messages), model(undefined, false))
      const restored = project(structuredClone(messages), model())
      expect(decode).toHaveBeenCalledTimes(1)
      expect(second.retainedSignature).toBe(first.retainedSignature)
      expect(text.expectedImageSha256s).toEqual([])
      expect(restored.expectedImageSha256s).toEqual([expected, expected])
      expect(restored.metrics.requestSentMediaBase64Bytes).toBe(image.data.length * 2)
      project([user()], model())
      project(structuredClone(messages), model())
      expect(decode).toHaveBeenCalledTimes(2)
    } finally { decode.mockRestore() }
  })

  it('克隆路径按完整data区分同长替换，并使旧回执失效', () => {
    const project = createRequestMediaProjector(), image = picture('old'), replacement = picture('new')
    const trusted = receipt('render', [image]), expected = hash(replacement)
    const messages = [user(), tool('render', image)]
    project(structuredClone(messages), model(), { receipts: [trusted] })
    const changed = structuredClone(messages)
    const result = changed[1]
    if (result.role !== 'toolResult') throw new Error('Expected tool result')
    const block = result.content[1]
    if (block.type !== 'image') throw new Error('Expected image')
    block.data = replacement.data
    const projected = project(changed, model(), { receipts: [trusted] })
    expect(block.data.length).toBe(image.data.length)
    expect(projected.pendingReceipts).toEqual([])
    expect(projected.expectedImageSha256s).toEqual([expected])
  })

  it('未变化的历史图片跨请求复用摘要，仍按每次出现保留重数和预算', () => {
    const image = picture('stable history'), expected = hash(image)
    const messages = [user(), tool('repeated', image, image)]
    const decode = vi.spyOn(Buffer, 'from')
    try {
      const first = projectRequestMedia(messages, model())
      const repeated = projectRequestMedia(messages, model())
      const narrow = projectRequestMedia(messages, model({ maxPerRequest: 1 }))
      expect(decode).toHaveBeenCalledTimes(1)
      expect(first.expectedImageSha256s).toEqual([expected, expected])
      expect(repeated.expectedImageSha256s).toEqual(first.expectedImageSha256s)
      expect(repeated.retainedSignature).toBe(first.retainedSignature)
      expect(repeated.metrics.requestSentMediaBase64Bytes).toBe(image.data.length * 2)
      expect(narrow.omittedImages).toBe(1)
      expect(narrow.expectedImageSha256s).toEqual([expected])
    } finally { decode.mockRestore() }
  })

  it('同对象原地换图或新对象替图必须重算，旧回执不能借缓存认领', () => {
    const image = picture('original'), replacement = picture('changed bytes'), trusted = receipt('page', [image])
    const expected = hash(replacement), messages = [user(), tool('page', image)]
    const decode = vi.spyOn(Buffer, 'from')
    try {
      const original = projectRequestMedia(messages, model(), { receipts: [trusted] })
      image.data = replacement.data
      const mutated = projectRequestMedia(messages, model(), { receipts: [trusted] })
      const replaced = projectRequestMedia([user(), tool('page', replacement)], model(), { receipts: [trusted] })
      expect(decode).toHaveBeenCalledTimes(3)
      expect(original.pendingReceipts).toHaveLength(1)
      expect(mutated.pendingReceipts).toEqual([])
      expect(replaced.pendingReceipts).toEqual([])
      expect(mutated.expectedImageSha256s).toEqual([expected])
      expect(replaced.expectedImageSha256s).toEqual([expected])
      expect(mutated.retainedSignature).not.toBe(original.retainedSignature)
      expect(mutated.metrics.requestSentMediaBase64Bytes).toBe(replacement.data.length)
    } finally { decode.mockRestore() }
  })

  it('未超限保持原消息引用、全部文字/系统/工具声明与重复图重数', () => {
    const image = picture('same')
    const messages: AgentMessage[] = [
      { role: 'system', content: '系统说明', toolsAdded: [{ name: 'example', description: '工具', parameters: { type: 'object', properties: {} } }], timestamp: 0 },
      user(image), tool('read', image)
    ]
    const original = JSON.stringify(messages)
    const result = projectRequestMedia(messages, model())
    expect(result.messages).toBe(messages)
    expect(result.expectedImageSha256s).toEqual([hash(image), hash(image)])
    expect(result.metrics.requestSentImages).toBe(2)
    expect(result.omittedImages).toBe(0)
    expect(JSON.stringify(messages)).toBe(original)
  })

  it('未声明图数上限的模型不硬编码 40/50 张', () => {
    const images = Array.from({ length: 60 }, (_, index) => picture(`page-${index}`))
    const messages = [user(), tool('large', ...images)]
    expect(projectRequestMedia(messages, model()).messages).toBe(messages)
    expect(projectRequestMedia(messages, model()).metrics.requestSentImages).toBe(60)
  })

  it('超额度时保护最新用户，余量优先最新历史，零改写原文或原图', () => {
    const oldUser = picture('old-user'), oldTool = picture('old-tool'), current = picture('current'), recent = picture('recent')
    const messages = [user(oldUser), tool('old', oldTool), user(current), tool('new', recent)]
    const original = structuredClone(messages)
    const result = projectRequestMedia(messages, model({ maxPerRequest: 2 }))
    expect(result.expectedImageSha256s).toEqual([hash(current), hash(recent)])
    expect(result.omittedImages).toBe(2)
    expect(result.messages).not.toBe(messages)
    expect(result.metrics.firstOmittedMessageIndex).toBe(0)
    expect(JSON.stringify(result.messages)).toContain('原始标签与工具说明 old')
    expect(messages).toEqual(original)
    expect(JSON.stringify(result.messages)).toContain('在目标模型及宿主媒体预算允许时自动恢复')
  })

  it('媒体预算按 base64 UTF8 字节计量，不能按 raw 字节放行', () => {
    const old = picture('123'), latest = picture('123456')
    const messages = [user(), tool('old', old), tool('latest', latest)]
    const result = projectRequestMedia(messages, model(), { maxMediaBase64Bytes: 8 })
    expect(result.expectedImageSha256s).toEqual([hash(latest)])
    expect(result.metrics.sessionRetainedMediaBase64Bytes).toBe(12)
    expect(result.metrics.requestSentMediaBase64Bytes).toBe(8)
    expect(result.metrics.omittedReasons).toContain('host-media-budget')
  })

  it.each([
    { images: { maxPerRequest: 1 }, bytes: undefined },
    { images: { maxPerMessage: 1 }, bytes: undefined },
    { images: undefined, bytes: 3 }
  ])('当前用户输入本身装不下时显式拒绝，绝不静默裁掉', ({ images, bytes }) => {
    expect(() => projectRequestMedia([user(picture('a'), picture('b'))], model(images), { maxMediaBase64Bytes: bytes })).toThrow('未静默省略用户图片')
  })

  it('custom/nextTurn 关联图片计入并硬保护，不让系统提醒伪装最新用户', () => {
    const real = picture('real'), injected = picture('injected')
    const reminder = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: '<system-reminder>内部提醒</system-reminder>' }, injected],
      timestamp: 2,
      cogentHostOrigin: { version: 1 as const, kind: 'subagent' as const, names: ['worker'] }
    } as AgentMessage
    const result = projectRequestMedia([user(real), reminder], model({ maxPerRequest: 1 }))
    expect(result.expectedImageSha256s).toEqual([hash(real)])
    expect(() => projectRequestMedia([user(real), custom(injected)], model({ maxPerRequest: 1 }))).toThrow('当前用户输入图片')
    expect(() => projectRequestMedia([user(), tool('next-input', injected)], model({ maxPerRequest: 1 }), { protectedMessageIndices: [1], maxMediaBase64Bytes: 1 })).toThrow('当前用户输入图片')
  })

  it('宿主可传真实用户身份，显式 -1 不把元 user 冒认成当前输入', () => {
    const image = picture('meta')
    const result = projectRequestMedia([user(image)], model({ maxPerRequest: 1 }), { latestRealUserMessageIndex: -1, maxMediaBase64Bytes: 0 })
    expect(result.omittedImages).toBe(1)
  })

  it.each([{ blockImages: false, imagesSupported: false }, { blockImages: true, imagesSupported: true }])('纯文本/禁止图像只投影当前请求，保留全部文字与原图', ({ blockImages, imagesSupported }) => {
    const image = picture('private original'), messages = [user(image), tool('read', image), custom(image)]
    const original = JSON.stringify(messages)
    const result = projectRequestMedia(messages, model({ maxPerRequest: 1 }, imagesSupported), { blockImages })
    expect(result.metrics.imageEligible).toBe(false)
    expect(result.expectedImageSha256s).toEqual([])
    expect(result.omittedImages).toBe(3)
    expect(JSON.stringify(result.messages)).not.toContain(image.data)
    expect(JSON.stringify(result.messages)).toContain('真实用户要求')
    expect(JSON.stringify(result.messages)).toContain('本轮关联输入')
    expect(JSON.stringify(messages)).toBe(original)
  })

  it('A→窄B→A/文本B→A 恢复相同摘要与投影身份，超宿主预算仍诚实省略', () => {
    const images = [picture('a'), picture('b'), picture('c')], messages = [user(), tool('all', ...images)]
    const first = projectRequestMedia(messages, model())
    expect(projectRequestMedia(messages, model({ maxPerRequest: 1 })).omittedImages).toBe(2)
    expect(projectRequestMedia(messages, model(undefined, false)).omittedImages).toBe(3)
    const restored = projectRequestMedia(messages, model())
    expect(restored.expectedImageSha256s).toEqual(first.expectedImageSha256s)
    expect(restored.retainedSignature).toBe(first.retainedSignature)
    expect(projectRequestMedia(messages, model({ maxPerRequest: 1500 }), { maxMediaBase64Bytes: 4 }).omittedImages).toBe(2)
  })

  it('只在最终 payload 检查完整 body，不以投影估计或工具 schema 大小误拒', () => {
    const messages: AgentMessage[] = [{ role: 'system', content: '大文本'.repeat(1000), timestamp: 0 }, user(picture('a'))]
    const target = { ...model(), inputLimits: { maxRequestBytes: 1 } }
    expect(projectRequestMedia(messages, target).messages).toBe(messages)
  })
})

describe('候选回执原子投影与恢复建议', () => {
  it('旧七页回执遇两图限额时全部临时省略，不半裁、不确认，给有限分页建议', () => {
    const images = Array.from({ length: 7 }, (_, index) => picture(`page-${index}`))
    const messages = [user(), tool('seven', ...images)]
    const result = projectRequestMedia(messages, model({ maxPerRequest: 2 }), { receipts: [receipt('seven', images)] })
    expect(result.expectedImageSha256s).toEqual([])
    expect(result.pendingReceipts).toEqual([])
    expect(result.omittedImages).toBe(7)
    expect(JSON.stringify(result.messages)).toContain('不能用于 office_review')
    expect(JSON.stringify(result.messages)).toContain('每批不超过 2 页')
    expect(projectRequestMedia(messages, model(), { receipts: [receipt('seven', images)] }).pendingReceipts).toHaveLength(1)
  })

  it('两个并行回执各自可装但合计超限时选较新完整批次，下轮可发送另一批', () => {
    const old = [picture('1'), picture('2')], newer = [picture('3'), picture('4')]
    const messages = [user(), tool('old', ...old), tool('new', ...newer)]
    const oldReceipt = receipt('old', old), newReceipt = receipt('new', newer, [3, 4])
    const first = projectRequestMedia(messages, model({ maxPerRequest: 2 }), { receipts: [oldReceipt, newReceipt] })
    expect(first.expectedImageSha256s).toEqual(newer.map(hash))
    expect(first.pendingReceipts.map(item => item.receiptId)).toEqual(['receipt-new'])
    expect(first.metrics.receiptOmissions[0].reason).toBe('receipt-competition')
    expect(first.metrics.receiptOmissions[0].recoveryHint).toContain('先查看本次已发送批次')
    const next = projectRequestMedia(messages, model({ maxPerRequest: 2 }), { receipts: [oldReceipt] })
    expect(next.expectedImageSha256s).toEqual(old.map(hash))
    expect(next.pendingReceipts.map(item => item.receiptId)).toEqual(['receipt-old'])
  })

  it('用户硬保护图占满请求额度时不诱导无效重渲', () => {
    const image = picture('candidate')
    const result = projectRequestMedia([user(picture('u1'), picture('u2')), tool('page', image)], model({ maxPerRequest: 2 }), { receipts: [receipt('page', [image])] })
    expect(result.metrics.requestSentImages).toBe(2)
    expect(result.pendingReceipts).toEqual([])
    expect(result.metrics.receiptOmissions[0].recoveryHint).toContain('请勿重复执行相同渲染')
    expect(result.metrics.receiptOmissions[0].recoveryHint).not.toContain('每批不超过')
  })

  it('只受字节限制时不误报张数或 Infinity，单页装不下则准确报告边界', () => {
    const image = picture('larger-page')
    const result = projectRequestMedia([user(), tool('page', image)], model(), { receipts: [receipt('page', [image])], maxMediaBase64Bytes: 4 })
    expect(result.metrics.receiptOmissions[0].reason).toBe('host-media-budget')
    expect(JSON.stringify(result.messages)).not.toContain('Infinity')
    expect(JSON.stringify(result.messages)).not.toContain('超过模型 cap')
    expect(result.metrics.receiptOmissions[0].recoveryHint).toContain('单页也无法容纳')
  })

  it('所有候选页与预期摘要一致才进入待最终核验集合，重复图保留重数', () => {
    const image = picture('same'), images = [image, image]
    const trusted = receipt('same', images), messages = [user(), tool('same', ...images)]
    expect(projectRequestMedia(messages, model(), { receipts: [trusted] }).pendingReceipts[0].expectedSha256s).toEqual([hash(image), hash(image)])
    const mutated = [user(), tool('same', image, picture('replaced'))]
    expect(projectRequestMedia(mutated, model(), { receipts: [trusted] }).pendingReceipts).toEqual([])
  })

  it('单消息额度分别检查，不在 Host 猜测 provider 的消息归并', () => {
    const images = [picture('1'), picture('2')]
    const result = projectRequestMedia([user(), tool('pages', ...images)], model({ maxPerMessage: 1 }), { receipts: [receipt('pages', images)] })
    expect(result.omittedImages).toBe(2)
    expect(result.metrics.receiptOmissions[0].reason).toBe('max-per-message')
  })

  it('只凭结构化宿主来源跳过内部提醒；用户发送 <system-reminder> 文本与图片时仍按最新真实用户输入硬保护', () => {
    const earlierPic = picture('earlier')
    const currentPic = picture('current')
    const userWithTag: UserMessage = {
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>用户粘贴的示例</system-reminder>' }, currentPic],
      timestamp: 2
    }
    const hostContinuation = {
      role: 'user' as const,
      content: '[cogent:continue]\n<system-reminder>续写</system-reminder>',
      timestamp: 3,
      cogentHostOrigin: { version: 1 as const, kind: 'continue' as const }
    } as AgentMessage
    const projected = projectRequestMedia([user(earlierPic), userWithTag, hostContinuation], model({ maxPerRequest: 1 }))
    expect(projected.expectedImageSha256s).toEqual([hash(currentPic)])
    expect(projected.omittedImages).toBe(1)
  })
})
