/** 覆盖父页取消、子页排空和旧端口的迟到回执。 */
import { expect, it, vi } from 'vitest'
import { OfficeReferenceClient, OfficeReferenceSurface, type OfficeMaterial } from '@/features/files/references/office/channel'

const material: OfficeMaterial = {
  target: { kind: 'cells', sheet: '差旅', row: 8, endRow: 8, column: 1, endColumn: 1 },
  excerpt: 'A8 "BX-104"'
}

it('父页关闭待答会取消子页，底层读完前拒绝重试，旧回包不能恢复引用', async () => {
  const requested: Array<Record<string, unknown>> = []
  const receipts: Array<Record<string, unknown>> = []
  const parentPort = { postMessage: (data: Record<string, unknown>) => { requested.push(data); child.receive(data) } } as unknown as MessagePort
  const childPort = { postMessage: (data: Record<string, unknown>) => { receipts.push(data); parent.receive(data) } } as unknown as MessagePort
  const parent = new OfficeReferenceClient(() => parentPort)
  const child = new OfficeReferenceSurface(childPort)
  const read = Promise.withResolvers<OfficeMaterial>()
  const getSelection = vi.fn<(signal: AbortSignal) => Promise<OfficeMaterial>>()
    .mockReturnValueOnce(read.promise).mockResolvedValue(material)
  child.bind({ read: getSelection, reveal: async () => {} })
  child.setActive(true)

  const first = expect(parent.request({ method: 'read' })).rejects.toThrow('文档选区操作已取消')
  const request = requested[0]
  parent.close()
  expect(getSelection.mock.calls[0][0].aborted).toBe(true)
  expect(requested[1]).toEqual({ type: 'reference-cancel', id: request.id })
  await first
  await expect(parent.request({ method: 'read' })).rejects.toThrow('上一笔文档选区操作仍在进行')
  read.resolve(material)
  // 等待第一次 read 的 then/finally 完成并归还子页占用。
  await read.promise
  await Promise.resolve()
  await Promise.resolve()
  expect(receipts.some(reply => reply.id === request.id)).toBe(false)
  await expect(parent.request({ method: 'read' })).resolves.toEqual(material)
  expect(getSelection).toHaveBeenCalledTimes(2)
})

it('文档端口换代后，迟到结果无法完成旧请求或覆盖新请求', async () => {
  const requests: Array<{ id: string }> = []
  const makePort = () => ({ postMessage: (request: { id: string }) => requests.push(request) }) as unknown as MessagePort
  let current = makePort()
  const client = new OfficeReferenceClient(() => current)
  const previous = expect(client.request({ method: 'read' })).rejects.toThrow('文档预览已变化')
  current = makePort()
  const incoming = client.request({ method: 'read' })
  client.receive({ id: requests[0].id, ok: true, value: '不可复用的旧选区' })
  await previous
  client.receive({ id: requests[1].id, ok: true, value: material })
  await expect(incoming).resolves.toEqual(material)
})
