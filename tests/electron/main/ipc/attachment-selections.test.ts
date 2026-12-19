/** 使用真实文档守卫和文件元数据，覆盖凭证绑定、重复导入与导航撤销。 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import type { HostManager } from '../../../../src/electron/main/host/manager'
import type { AttachmentRef } from '../../../../src/shared/attachments'
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
import { registerTrustedContents } from '../../../../src/electron/main/ipc/trusted'
import { AttachmentSelections } from '../../../../src/electron/main/ipc/attachment-selections'

const roots: string[] = []
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })) })
const ref: AttachmentRef = { id: '11111111-1111-1111-1111-111111111111', name: '文件.txt', size: 3, mime: 'text/plain', sha256: 'a'.repeat(64) }
function page() {
  const url = 'https://cogent.test/index.html', frame = { url, isDestroyed: () => false }
  const contents = Object.assign(new EventEmitter(), { getURL: () => url, mainFrame: frame, isDestroyed: () => false })
  registerTrustedContents(contents as unknown as WebContents, 'main', url)
  return { contents, event: { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent }
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cogent-native-selection-')); roots.push(root)
  const path = join(root, ref.name); writeFileSync(path, 'abc')
  const host = { getGeneration: vi.fn(() => 7), requestAtGeneration: vi.fn().mockResolvedValue(ref), cleanupAttachmentImport: vi.fn().mockResolvedValue(undefined) }
  return { path, host, selections: new AttachmentSelections(host as unknown as HostManager), ...page() }
}

it('选择凭证不接受任意字符串、其他草稿/窗口；同代合法选择只导入一次', async () => {
  const { path, host, selections, event } = setup()
  const selected = await selections.issue(event, 'draft-a', path), operationId = crypto.randomUUID()
  expect(selected.info).toMatchObject({ name: ref.name, size: 3 })
  await expect(selections.import(event, 'draft-a', path, operationId)).rejects.toThrow('选择已失效')
  await expect(selections.import(event, 'draft-b', selected.selectionId, operationId)).rejects.toThrow('不属于')
  await expect(selections.import(page().event, 'draft-a', selected.selectionId, operationId)).rejects.toThrow('不属于')
  expect(host.requestAtGeneration).not.toHaveBeenCalled()
  await expect(selections.import(event, 'draft-a', selected.selectionId, operationId)).resolves.toEqual(ref)
  expect(host.requestAtGeneration).toHaveBeenCalledExactlyOnceWith('attachments.importPath', { path: realpathSync.native(path), operationId, draftId: 'draft-a' }, 7)
  await expect(selections.import(event, 'draft-a', selected.selectionId, crypto.randomUUID())).rejects.toThrow('选择已失效')
})

it('文件在选择后变化时拒绝复制，Host 重启也不能消费旧凭证', async () => {
  const { path, host, selections, event } = setup()
  const selected = await selections.issue(event, 'draft-a', path)
  writeFileSync(path, 'new bytes')
  await expect(selections.import(event, 'draft-a', selected.selectionId, crypto.randomUUID())).rejects.toThrow('选择后已变化')
  host.getGeneration.mockReturnValue(8)
  await expect(selections.import(event, 'draft-a', selected.selectionId, crypto.randomUUID())).rejects.toThrow('选择已失效')
  expect(host.requestAtGeneration).not.toHaveBeenCalled()
})

it('首个 await 前预留同一凭证；导航撤销在途导入，迟到副本主动释放', async () => {
  const { path, host, selections, event, contents } = setup()
  const selected = await selections.issue(event, 'draft-a', path), operationId = crypto.randomUUID()
  let finish!: (value: AttachmentRef) => void, started!: () => void
  const importing = new Promise<void>(resolve => { started = resolve })
  host.requestAtGeneration.mockImplementation(() => { started(); return new Promise(resolve => { finish = resolve }) })
  const pending = selections.import(event, 'draft-a', selected.selectionId, operationId)
  const rejected = expect(pending).rejects.toThrow('选择已失效')
  await expect(selections.import(event, 'draft-a', selected.selectionId, crypto.randomUUID())).rejects.toThrow('正在导入')
  await importing
  contents.emit('did-start-navigation', {}, 'https://cogent.test/index.html', false, true)
  expect(host.cleanupAttachmentImport).toHaveBeenCalledWith(7, { operationId })
  finish(ref); await rejected
  expect(host.cleanupAttachmentImport).toHaveBeenCalledWith(7, { attachmentId: ref.id })
})

it('已选择但尚未开始导入的凭证在 renderer 崩溃后也会撤销', async () => {
  const { path, host, selections, event, contents } = setup()
  const selected = await selections.issue(event, 'draft-a', path)
  contents.emit('render-process-gone')
  await expect(selections.import(event, 'draft-a', selected.selectionId, crypto.randomUUID())).rejects.toThrow('选择已失效')
  expect(host.requestAtGeneration).not.toHaveBeenCalled()
})

it('原生目录登记期间导航，迟到登记被撤销，不能由新文档恢复该结果', async () => {
  const { path, host, selections, event, contents } = setup()
  let finish!: (value: unknown) => void, started!: () => void
  const registering = new Promise<void>(resolve => { started = resolve })
  host.requestAtGeneration.mockImplementation(() => { started(); return new Promise(resolve => { finish = resolve }) })
  const pending = selections.issue(event, 'draft-a', dirname(path))
  const rejected = expect(pending).rejects.toThrow('文档已失效')
  await registering
  contents.emit('did-start-navigation', {}, 'https://cogent.test/index.html', false, true)
  const id = crypto.randomUUID()
  finish({ kind: 'directory', name: '目录', path: dirname(path), id, owner: { kind: 'draft', draftId: 'draft-a' } })
  await rejected
  expect(host.cleanupAttachmentImport).toHaveBeenCalledWith(7, { directory: { id, draftId: 'draft-a' } })
})
