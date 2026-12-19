/** MCP 面板引用接线。截图始终绑定最初的实例、选区和附件草稿。 */
import type { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge'
import { OFFICE_REFERENCE_TOOL, type OfficePictureKind, type OfficeReferenceSelection } from '@shared/office-documents'
import type { McpAppsOpenPanel } from '@shared/ipc'
import type { WorkspaceReference } from '@shared/workspace-context'
import { chatDraftId, useAttachmentStore, type DraftAttachment } from '@/stores/attachments'
import { useHomeStore } from '@/stores/home'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace'
import { insertComposerEntity } from '@/lib/composer/insert-bus'
import { referenceOf } from '@/lib/composer/references'
import { unwrapIpcError } from '@/lib/ipc'
import { bindReferenceView } from '@/lib/workspace-context/reference-source'
import { captureRect, officeViewIdentity, panelReference, parseOfficeSelection, sameOfficeSelection } from './reference-selection'

export interface ReferencePicturePreview {
  draftId: string
  reservation: DraftAttachment
  data: string
  label: string
  kind: OfficePictureKind
}

type AppTab = Extract<WorkspaceTab, { kind: 'mcp-app' }>
const draftOf = (tab: AppTab): string => tab.scopeId.startsWith('draft:') ? 'new-' + tab.scopeId.slice(6) : chatDraftId(tab.sessionId)

export function connectPanelReferences(options: {
  bridge: AppBridge
  panel: McpAppsOpenPanel
  tab: () => AppTab
  frame: () => HTMLIFrameElement | null
  requireActive: () => void
  preview: (picture: ReferencePicturePreview) => void
}) {
  const { bridge, panel, tab, frame, requireActive, preview } = options
  const lifetime = new AbortController()
  let view = officeViewIdentity(panel.initialToolResult, panel.instanceId)
  const call = async (args: Record<string, unknown>) => {
    const result = await bridge.callTool({ name: OFFICE_REFERENCE_TOOL, arguments: args }, { signal: lifetime.signal, timeout: 2000 })
    if (result.isError === true) throw new Error(result.content.flatMap(block => 'text' in block ? [block.text] : []).join('\n') || '无法读取办公视图')
    return result.structuredContent
  }
  const readSelection = (value: unknown): OfficeReferenceSelection => {
    if (view === undefined) throw new Error('文档仍在加载，请稍后重试')
    return parseOfficeSelection(value, view)
  }
  const capture = async (draftId: string, key: string, reference: WorkspaceReference, chosen: OfficeReferenceSelection) => {
    if (chosen.picture === undefined) return
    const kind = chosen.picture
    const reservation = useAttachmentStore.getState().reservePicture(draftId, key, kind)
    if (reservation === undefined) throw new Error('引用已经移除或正在处理')
    let changed = false
    const current = frame()
    const check = () => {
      lifetime.signal.throwIfAborted()
      requireActive()
      if (changed || current === null || current !== frame() || draftId !== draftOf(tab()) ||
          useAttachmentStore.getState().drafts[draftId]?.items.includes(reservation) !== true)
        throw new Error('原草稿或面板已变化')
      return current
    }
    // 中途切走再切回，起止采样可能相同，但不能确认截图来自原先可见的面板。
    const unwatch = useWorkspaceStore.subscribe(() => {
      try { check() } catch { changed = true }
    })
    try {
      const capturedFrame = check()
      const sample = async () => readSelection(await call({ action: 'sample', picture: kind }))
      const before = await sample()
      check()
      if (!sameOfficeSelection(chosen, before) || before.layout === undefined)
        throw new Error('选区发生变化或未完整显示，请调整后重试')
      const rect = captureRect(capturedFrame, before.layout)
      const image = await window.cogent.mcpApps.capture({ instanceId: panel.instanceId, purpose: 'office-reference', rect })
      const after = await sample()
      check()
      if (!sameOfficeSelection(before, after) || after.layout === undefined ||
          JSON.stringify(before.layout) !== JSON.stringify(after.layout) ||
          JSON.stringify(rect) !== JSON.stringify(captureRect(capturedFrame, after.layout)))
        throw new Error('截图期间视图已经变化，请重试')
      preview({ draftId, reservation, data: image.data, label: reference.label, kind })
    } catch (error) {
      useAttachmentStore.getState().failPicture(draftId, reservation, unwrapIpcError(error))
    } finally { unwatch() }
  }
  const unbind = panel.officeReferences !== true ? undefined : bindReferenceView(tab().id, panel.instanceId, {
    verify: reference => {
      if (view === undefined) throw new Error('原视图不可用')
      if (reference.source.version !== view.version) throw new Error('原件已更新')
      if (reference.excerpt.length > 1000) throw new Error('摘录较长，无法核对精确位置')
    },
    reveal: async reference => {
      requireActive()
      const found = await call({ action: 'reveal', viewId: reference.source.viewId, version: reference.source.version,
        anchor: reference.source.anchor, quote: reference.excerpt, region: reference.source.region })
      if (found === null || typeof found !== 'object' || !('located' in found) ||
          (found.located !== 'exact' && found.located !== 'page')) throw new Error('原位置不可用')
      return found.located
    },
    retryPicture: async (reference, kind = 'selection') => {
      requireActive()
      const draftId = draftOf(tab())
      const entity = useAttachmentStore.getState().drafts[draftId]?.entities.find(entity => entity.id === reference.refId)
      if (entity?.kind !== 'workspace-reference' || entity.pictureKey === undefined) throw new Error('引用已移除')
      const selection = readSelection(await call({ action: 'sample', picture: kind }))
      if (selection.anchor !== reference.source.anchor || selection.excerpt !== reference.excerpt ||
          selection.version !== reference.source.version ||
          JSON.stringify(selection.region) !== JSON.stringify(reference.source.region))
        throw new Error('请在原文档中重新选取该处')
      await capture(draftId, entity.pictureKey, reference, selection)
    }
  })
  bridge.onupdatemodelcontext = ({ content, structuredContent }) => {
    requireActive()
    const source = tab()
    const session = useHomeStore.getState().session
    const scope = session.kind === 'chat' ? session.chatId : 'draft:' + (session.draftId ?? 'default')
    if (scope !== source.scopeId) throw new Error('面板所属的草稿已变化')
    const draftId = draftOf(source)
    const draft = useAttachmentStore.getState().drafts[draftId]
    if (draft?.loaded !== true || draft.composerUnavailable) throw new Error('输入区尚未就绪')
    const selection = panel.officeReferences === true && structuredContent?.kind === 'office-reference'
      ? readSelection(structuredContent) : undefined
    const text = (content ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const reference = panelReference({ ...source, serverName: panel.serverName }, text, structuredContent, selection)
    const existing = draft.entities.flatMap(entity => referenceOf(entity) ?? [])
    if (existing.length >= 16 || new TextEncoder().encode(JSON.stringify([...existing, reference])).length > 63 * 1024)
      throw new Error('引用数量或总长度已超限，请缩小选区或拆分发送')
    const pictureKey = selection?.picture === undefined ? undefined : crypto.randomUUID()
    if (!insertComposerEntity(draftId, { kind: 'workspace-reference', id: reference.refId, reference, pictureKey }))
      throw new Error('输入区尚未就绪')
    if (selection !== undefined && pictureKey !== undefined) void capture(draftId, pictureKey, reference, selection).catch(() => {})
    return Promise.resolve({})
  }
  return {
    toolResult(result: unknown) {
      if (panel.officeReferences === true) view = officeViewIdentity(result, panel.instanceId) ?? view
    },
    dispose() { lifetime.abort(); unbind?.() }
  }
}
