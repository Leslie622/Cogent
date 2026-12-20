/** 原件核对等待时，后续标签选择决定是否继续定位。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FileReferenceSource, WorkspaceReference } from '@shared/workspace-context'
import { revealFileReference } from '@/lib/files/reference-navigation'
import { fileReferenceContent, fileReferenceOrigin } from '@/lib/files/reference-identity'
import { bindFileReferenceView } from '@/lib/files/reference-views'
import { useFilePreviewStore, type Preview } from '@/stores/file-preview'
import { useWorkspaceStore } from '@/stores/workspace'

vi.mock('@/lib/files/reference-identity', () => ({ fileReferenceOrigin: vi.fn(), fileReferenceContent: vi.fn() }))

const scope = { sessionId: 'reference-scope', refs: [] }
const origin = '1'.repeat(64), content = '2'.repeat(64)
const descriptor: NonNullable<Preview['descriptor']> = {
  fileId: 'fixture', serviceId: 'host', path: 'C:/fixture/a.md', name: 'a.md', kind: 'markdown',
  mime: 'text/markdown', size: 7, version: 'v1', source: 'saved'
}

function tabs() {
  const workspace = useWorkspaceStore.getState()
  const tabId = workspace.openFile({ scope, target: descriptor.path }, scope.sessionId)
  const other = workspace.openFile({ scope, target: 'b.md' }, scope.sessionId)
  const preview: Preview = {
    tabId, leaseId: null, scope, rawTarget: descriptor.path, operationId: 'load', generation: 1,
    descriptor, loading: false, error: null, text: 'excerpt', encoding: 'utf8', url: null,
    document: null, bytes: 14, touchedAt: 0, evicted: false
  }
  useFilePreviewStore.setState({ byTab: { [tabId]: preview } })
  const reference: WorkspaceReference & { source: FileReferenceSource } = {
    refId: 'reference', capturedAt: 1, label: descriptor.name, excerpt: 'excerpt', source: {
      kind: 'file', tabId, origin, content, anchor: '第 1 行',
      target: { kind: 'code', start: 0, end: 7, line: 1, endLine: 1, context: '3'.repeat(64) }
    }
  }
  return { tabId, other, reference }
}

beforeEach(() => {
  useWorkspaceStore.getState().setScope(scope.sessionId)
  vi.mocked(fileReferenceOrigin).mockReset().mockResolvedValue(origin)
  vi.mocked(fileReferenceContent).mockReset().mockResolvedValue(content)
})

afterEach(() => {
  useFilePreviewStore.setState({ byTab: {}, views: {}, current: null })
  useWorkspaceStore.getState().reset()
})

it('原件身份尚在核对时，手动切换标签取消激活原件', async () => {
  const { reference } = tabs()
  const workspace = useWorkspaceStore.getState()
  const third = workspace.openFile({ scope, target: 'c.md' }, scope.sessionId)
  const initial = workspace.openFile({ scope, target: 'b.md' }, scope.sessionId)
  const check = Promise.withResolvers<string>()
  vi.mocked(fileReferenceOrigin).mockReturnValueOnce(check.promise)
  const result = revealFileReference(scope.sessionId, reference, new AbortController().signal)
  const rejected = expect(result).rejects.toThrow('原文件核对期间已切换标签')
  expect(useWorkspaceStore.getState().scopes[scope.sessionId].activeId).toBe(initial)
  workspace.activate(third)
  workspace.activate(initial)
  check.resolve(origin)
  await rejected
  expect(useWorkspaceStore.getState().scopes[scope.sessionId].activeId).toBe(initial)
})

it('核对已显示字节期间切走再回来，旧请求仍不高亮', async () => {
  const { tabId, other, reference } = tabs()
  const check = Promise.withResolvers<string>()
  vi.mocked(fileReferenceContent).mockReturnValueOnce(check.promise)
  const highlight = vi.fn().mockResolvedValue('exact')
  const unbind = bindFileReferenceView(tabId, 'code', highlight)
  try {
    const result = revealFileReference(scope.sessionId, reference, new AbortController().signal)
    const rejected = expect(result).rejects.toThrow('引用定位期间已切换标签')
    await vi.waitFor(() => expect(fileReferenceContent).toHaveBeenCalledTimes(1))
    useWorkspaceStore.getState().activate(other)
    useWorkspaceStore.getState().activate(tabId)
    check.resolve(content)
    await rejected
    expect(highlight).not.toHaveBeenCalled()
  } finally { unbind() }
})

it('查看器卸载后取消已开始的定位，新实例保留自己的高亮', async () => {
  const { tabId, reference } = tabs()
  const started = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<'exact'>()
  const dispose = bindFileReferenceView(tabId, 'code', async (_target, signal) => {
    started.resolve(signal)
    return finish.promise
  })
  const locate = () => revealFileReference(scope.sessionId, reference, new AbortController().signal)
  const rejected = expect(locate()).rejects.toThrow('原查看器已退出')
  const lifetime = await started.promise
  const next = vi.fn().mockResolvedValue('exact')
  const disposeNext = bindFileReferenceView(tabId, 'code', next)
  try {
    dispose()
    expect(lifetime.aborted).toBe(true)
    await expect(locate()).resolves.toBe('exact')
    finish.resolve('exact')
    await rejected
    expect(next).toHaveBeenCalledTimes(1)
  } finally { disposeNext() }
})
