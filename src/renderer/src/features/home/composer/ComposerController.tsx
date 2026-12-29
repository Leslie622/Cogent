/** 聊天编辑器 ComposerController 职责模块；公开组件负责节点与插件装配。 */
import type { AgentDefinitionSummary, SkillSummary } from '@/env.d'
import { onEngineEvent } from '@/lib/engine-events'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin'
import type { McpPromptInfo, McpResourceInfo } from '@shared/mcp'
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  BLUR_COMMAND,
  CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_HIGH,
  COPY_COMMAND,
  DRAGOVER_COMMAND,
  DROP_COMMAND,
  HISTORY_PUSH_TAG,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  PASTE_COMMAND,
  type EditorState,
  type LexicalEditor,
  type LexicalNode
} from 'lexical'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { z } from 'zod'
import { bindComposerFocus } from '../../../lib/composer/focus-bus'
import { bindComposerInserter, bindComposerRemover } from '../../../lib/composer/insert-bus'
import {
  ENTITY_SENTINEL,
  composerEntityText,
  type ActiveTrigger,
  type ComposerEntity,
  type ComposerSuggestionItem
} from '../../../lib/composer/types'
import {
  buildAgentSuggestions,
  buildCommandSuggestions,
  buildMcpPromptSuggestions,
  buildMcpResourceSuggestions,
  buildSkillSuggestions
} from './commands'
import { CommandSuggestionPanel } from './CommandSuggestionPanel'
import {
  $createComposerEntityNode,
  $isComposerEntityNode
} from './ComposerEntityNode'
import type { ComposerLexicalEditorProps, LocalSlashAction } from './editor-contract'
import { $readDraft, entitiesEqual, isSendKeyEvent, readDraftFromEditorState, writeDraftToEditor } from './editor-draft'
import { McpPromptArgumentsDialog } from './McpPromptArgumentsDialog'
import {
  bestSuggestionIndex,
  extractActiveTrigger,
  filterSuggestions,
  triggerSignature
} from './triggers'
import { referenceOf, referencePlainText } from '@/lib/composer/references'
import { REFERENCE_DRAG_FORMAT, takeReferenceDrag } from '@/lib/composer/reference-drag'
export interface PromptSelection {
  item: ComposerSuggestionItem & { payload: { kind: 'mcp-prompt'; prompt: McpPromptInfo } }
  anchorKey: string
  start: number
  end: number
  token: string
  draftId: string
  scopeKey: string
}
export const mcpResourceList = z.object({ resources: z.array(z.object({ server: z.string(), name: z.string(), uri: z.string(), description: z.string().optional(), mimeType: z.string().optional() })) })
export const mcpPromptList = z.object({ prompts: z.array(z.object({ server: z.string(), name: z.string(), description: z.string().optional(), arguments: z.array(z.object({ name: z.string(), description: z.string().optional(), required: z.boolean().optional() })).optional() })) })
export function EditorControllerPlugin({
  draftId,
  text,
  entities,
  disabled,
  sendShortcut,
  primaryCwd,
  projectId,
  commandContext,
  onChange,
  onSend,
  onExecuteAction,
  onPasteFiles,
  onPasteError,
  suggestionSlot
}: Omit<ComposerLexicalEditorProps, 'placeholder'>) {
  const [editor] = useLexicalComposerContext()
  const [activeTrigger, setActiveTrigger] = useState<ActiveTrigger | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [selectionSource, setSelectionSource] = useState<'keyboard' | 'pointer'>('keyboard')
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [agentTypes, setAgentTypes] = useState<AgentDefinitionSummary[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)
  const scopeKey = JSON.stringify([primaryCwd, projectId])
  const [mcpSnapshot, setMcpSnapshot] = useState<{ scopeKey: string; resources: McpResourceInfo[]; prompts: McpPromptInfo[] }>({ scopeKey: '', resources: [], prompts: [] })
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpError, setMcpError] = useState<string | undefined>()
  const [mcpRevision, setMcpRevision] = useState(0)
  const [pendingPrompt, setPendingPrompt] = useState<PromptSelection | null>(null)
  const statusSignatureRef = useRef('')

  const dismissedSigRef = useRef<string | null>(null)
  const lastDraftIdRef = useRef<string | null>(null)
  const lastSyncedRef = useRef<{ text: string; entities: readonly ComposerEntity[] }>({
    text: '',
    entities: []
  })
  const callbacksRef = useRef({ onChange, onSend, onExecuteAction, onPasteFiles, onPasteError, sendShortcut })
  callbacksRef.current = { onChange, onSend, onExecuteAction, onPasteFiles, onPasteError, sendShortcut }

  // 同步编辑器的只读状态
  useEffect(() => {
    editor.setEditable(!disabled)
  }, [editor, disabled])

  // 外部回填（对话回退）后把焦点交回编辑器；草稿切换由挂载身份兜底，不抢别的会话焦点。
  useEffect(() => bindComposerFocus(draftId, () => editor.focus()), [editor, draftId])

  useEffect(() => bindComposerInserter(draftId, (entities, verify) => {
    if (!editor.isEditable() || editor.isComposing()) return false
    if (verify !== undefined) editor.read(() => {
      const proposed = $readDraft(entities)
      verify(proposed.text, proposed.entities)
    })
    editor.update(() => {
      const nodes = entities.flatMap(entity => [$createComposerEntityNode(entity), $createTextNode(' ')])
      const selection = $getSelection()
      if ($isRangeSelection(selection) && $getRoot().isParentOf(selection.focus.getNode())) {
        if (!selection.isCollapsed()) selection.anchor.set(selection.focus.key, selection.focus.offset, selection.focus.type)
        selection.insertNodes(nodes)
        return
      }
      const root = $getRoot()
      let paragraph = root.getLastChild()
      if (!$isParagraphNode(paragraph)) {
        paragraph = $createParagraphNode()
        root.append(paragraph)
      }
      if ($isParagraphNode(paragraph)) paragraph.append(...nodes)
    }, { discrete: true, tag: HISTORY_PUSH_TAG })
    return true
  }), [editor, draftId])

  useEffect(() => bindComposerRemover(draftId, refId => {
    if (!editor.isEditable() || editor.isComposing()) return false
    let removed = false
    editor.update(() => {
      const visit = (node: LexicalNode): void => {
        if ($isComposerEntityNode(node) && referenceOf(node.getEntity())?.refId === refId) {
          const next = node.getNextSibling()
          if ($isTextNode(next) && next.getTextContent() === ' ') next.remove()
          node.remove()
          removed = true
          return
        }
        if ('getChildren' in node && typeof node.getChildren === 'function') {
          for (const child of (node as { getChildren: () => LexicalNode[] }).getChildren()) visit(child)
        }
      }
      visit($getRoot())
    }, { discrete: true, tag: HISTORY_PUSH_TAG })
    return removed
  }), [editor, draftId])

  // 草稿切换、初载或发送清空时水合到 Lexical
  useEffect(() => {
    const draftSwitched = lastDraftIdRef.current !== draftId
    const externallyChanged =
      text !== lastSyncedRef.current.text || !entitiesEqual(entities, lastSyncedRef.current.entities)
    if (!draftSwitched && !externallyChanged) return
    lastDraftIdRef.current = draftId
    lastSyncedRef.current = { text, entities }
    writeDraftToEditor(editor, text, entities)
    if (draftSwitched) {
      // 切换草稿时清空撤销栈，避免 Ctrl+Z 把上一会话的草稿恢复到当前会话。
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined)
      dismissedSigRef.current = null
      setActiveTrigger(null)
      setPendingPrompt(null)
    }
  }, [editor, draftId, text, entities])

  // 打开面板或切换工作区时刷新可用技能快照（与 Host 活快照对齐）
  useEffect(() => {
    if (activeTrigger === null || activeTrigger.kind === '@') return
    let cancelled = false
    setSkillsLoading(true)
    void window.cogent
      .engineRequest('skills.list', primaryCwd !== undefined ? { cwd: primaryCwd } : {})
      .then((result) => {
        if (!cancelled) setSkills(result.skills)
      })
      .catch(() => {
        if (!cancelled) setSkills([])
      })
      .finally(() => {
        if (!cancelled) setSkillsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeTrigger?.kind, primaryCwd])

  // `/` 面板的子智能体类型（子会话座）：只在这类触发下取已启用清单；失败按空处理（不影响技能与命令）
  useEffect(() => {
    if (activeTrigger?.kind !== '/') return
    let cancelled = false
    void window.cogent
      .engineRequest('agents.list', primaryCwd !== undefined ? { cwd: primaryCwd } : {})
      .then((result) => {
        if (!cancelled) setAgentTypes(Array.isArray(result.agents) ? result.agents : [])
      })
      .catch(() => {
        if (!cancelled) setAgentTypes([])
      })
    return () => { cancelled = true }
  }, [activeTrigger?.kind, primaryCwd])

  // 状态通知只按实际能力修订刷新；不同项目的迟到回包不得出现在当前候选列表。
  useEffect(() => onEngineEvent(event => {
    if (event.method !== 'mcp.statusChanged') return
    if (event.params.projectId !== undefined && event.params.projectId !== projectId) return
    if (event.params.cwd !== undefined && event.params.cwd !== primaryCwd) return
    const signature = JSON.stringify(event.params.servers.map(server => [server.poolKey, server.state, server.revision]))
    if (signature === statusSignatureRef.current) return
    statusSignatureRef.current = signature
    setMcpRevision(revision => revision + 1)
  }), [primaryCwd, projectId])

  useEffect(() => {
    if (activeTrigger === null || activeTrigger.kind === '$') return
    let cancelled = false
    setMcpLoading(true)
    setMcpError(undefined)
    const scope = { ...(primaryCwd !== undefined && { cwd: primaryCwd }), ...(projectId !== undefined && { projectId }) }
    const request = activeTrigger.kind === '@'
      ? window.cogent.engineRequest('mcp.resources.list', scope).then((value: unknown) => {
        const result = mcpResourceList.safeParse(value)
        if (!result.success) throw new Error('MCP 资源目录响应格式不合法，请重试连接')
        return { resources: result.data.resources, prompts: [] }
      })
      : window.cogent.engineRequest('mcp.prompts.list', scope).then((value: unknown) => {
        const result = mcpPromptList.safeParse(value)
        if (!result.success) throw new Error('MCP 提示词目录响应格式不合法，请重试连接')
        return { resources: [], prompts: result.data.prompts }
      })
    void request.then(result => {
      if (!cancelled) setMcpSnapshot({ scopeKey, ...result })
    }).catch((error: unknown) => {
      if (cancelled) return
      setMcpSnapshot({ scopeKey, resources: [], prompts: [] })
      setMcpError(`MCP 候选加载失败：${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => { if (!cancelled) setMcpLoading(false) })
    return () => { cancelled = true }
  }, [activeTrigger?.kind, primaryCwd, projectId, scopeKey, mcpRevision])

  useEffect(() => { setPendingPrompt(null) }, [scopeKey])

  const allSuggestions = useMemo<ComposerSuggestionItem[]>(() => {
    if (activeTrigger === null) return []
    if (activeTrigger.kind === '@') return buildMcpResourceSuggestions(mcpSnapshot.scopeKey === scopeKey ? mcpSnapshot.resources : [])
    const skillItems = buildSkillSuggestions(skills)
    if (activeTrigger.kind === '$') return skillItems
    return [...buildCommandSuggestions(commandContext), ...buildAgentSuggestions(agentTypes), ...skillItems, ...buildMcpPromptSuggestions(mcpSnapshot.scopeKey === scopeKey ? mcpSnapshot.prompts : [])]
  }, [activeTrigger?.kind, skills, agentTypes, commandContext, mcpSnapshot, scopeKey])

  const filteredSuggestions = useMemo(
    () => (activeTrigger === null ? [] : filterSuggestions(allSuggestions, activeTrigger.query)),
    [allSuggestions, activeTrigger]
  )

  const isOpen = !disabled && activeTrigger !== null

  useEffect(() => {
    if (disabled || activeTrigger === null) {
      setSelectedIndex(0)
      return
    }
    setSelectionSource('keyboard')
    setSelectedIndex(bestSuggestionIndex(filteredSuggestions, activeTrigger.query))
  }, [disabled, activeTrigger, filteredSuggestions])

  const applySuggestion = useCallback(
    (item: ComposerSuggestionItem, promptArguments?: Record<string, string>, savedSelection?: PromptSelection) => {
      if (item.payload.kind === 'mcp-prompt' && (item.payload.prompt.arguments?.length ?? 0) > 0 && promptArguments === undefined) {
        const payload = item.payload
        editor.getEditorState().read(() => {
          const selection = $getSelection()
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return
          const node = selection.anchor.getNode()
          if (!$isTextNode(node)) return
          const trigger = extractActiveTrigger(node.getTextContent().slice(0, selection.anchor.offset))
          if (trigger === null) return
          setPendingPrompt({
            item: { ...item, payload }, anchorKey: node.getKey(), start: trigger.start, end: trigger.end,
            token: node.getTextContent().slice(trigger.start, trigger.end), draftId, scopeKey
          })
        })
        dismissedSigRef.current = triggerSignature(activeTrigger)
        setActiveTrigger(null)
        return
      }
      if (savedSelection !== undefined && (savedSelection.draftId !== draftId || savedSelection.scopeKey !== scopeKey)) return
      let pendingAction: LocalSlashAction | undefined
      editor.update(
        () => {
          if (savedSelection !== undefined) {
            const node = $getNodeByKey(savedSelection.anchorKey)
            if (!$isTextNode(node) || node.getTextContent().slice(savedSelection.start, savedSelection.end) !== savedSelection.token) return
            const restored = $createRangeSelection()
            restored.setTextNodeRange(node, savedSelection.end, node, savedSelection.end)
            $setSelection(restored)
          }
          const selection = $getSelection()
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return
          const anchorNode = selection.anchor.getNode()
          if (!$isTextNode(anchorNode)) return
          const offset = selection.anchor.offset
          const before = anchorNode.getTextContent().slice(0, offset)
          const trigger = extractActiveTrigger(before)
          if (trigger === null) return

          selection.setTextNodeRange(anchorNode, trigger.start, anchorNode, trigger.end)
          if (item.payload.kind === 'agent') {
            // 子智能体点名是键入式前缀（Host 受理时展开成回合指令）：插入纯文本，不做实体
            selection.removeText()
            const text = $createTextNode(`/agent:${item.payload.name} `)
            selection.insertNodes([text])
            text.selectEnd()
            return
          }
          if (item.payload.kind === 'command') {
            const exec = item.payload.command.execution
            if (exec.kind === 'action') {
              selection.removeText()
              pendingAction = exec.action
              return
            }
            const entity: ComposerEntity = {
              id: crypto.randomUUID(),
              kind: 'command',
              name: exec.name,
              mode: exec.kind === 'standalone' ? 'standalone' : 'prompt'
            }
            const entityNode = $createComposerEntityNode(entity)
            const trailingSpace = $createTextNode(' ')
            selection.insertNodes([entityNode, trailingSpace])
            trailingSpace.selectEnd()
            return
          }

          const payload = item.payload
          const entity: ComposerEntity = payload.kind === 'mcp-resource' ? {
            id: crypto.randomUUID(), kind: 'mcp-resource', name: payload.name, server: payload.server, uri: payload.uri
          } : payload.kind === 'mcp-prompt' ? {
            id: crypto.randomUUID(), kind: 'mcp-prompt', name: payload.prompt.name, server: payload.prompt.server,
            ...(promptArguments !== undefined && { arguments: promptArguments })
          } : {
            id: crypto.randomUUID(),
            kind: 'skill',
            name: payload.name,
            scope: payload.scope,
            ...(payload.eco === true && { eco: true }),
            ...(payload.pluginId !== undefined && { pluginId: payload.pluginId }),
            ...(payload.ref !== undefined && { ref: payload.ref })
          }

          const entityNode = $createComposerEntityNode(entity)
          const trailingSpace = $createTextNode(' ')
          selection.insertNodes([entityNode, trailingSpace])
          trailingSpace.selectEnd()
        },
        {
          // Lexical 的 editor.update 默认微任务批处理；动作回调必须在 onUpdate 内触发，
          // 否则同步读取时 pendingAction 仍为 undefined
          onUpdate: () => {
            if (pendingAction !== undefined) {
              callbacksRef.current.onExecuteAction(pendingAction)
            }
            requestAnimationFrame(() => editor.focus())
          }
        }
      )

      dismissedSigRef.current = null
      setActiveTrigger(null)
      setSelectedIndex(0)
    },
    [editor, draftId, scopeKey, activeTrigger]
  )

  // 监听选区与文本变化提取触发词
  useEffect(() => {
    return editor.registerUpdateListener(({ editorState, tags }) => {
      if (tags.has('cogent-hydrate') || editor.isComposing()) return
      editorState.read(() => {
        const selection = $getSelection()
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          // 选区展开（如全选）意味着当前触发词已不活跃，抑制记录随之作废
          dismissedSigRef.current = null
          setActiveTrigger(null)
          return
        }
        const anchorNode = selection.anchor.getNode()
        if (!$isTextNode(anchorNode)) {
          // 锚点不在文本节点（如全删后的空段落）：触发词已不存在，抑制记录随之作废
          dismissedSigRef.current = null
          setActiveTrigger(null)
          return
        }
        const before = anchorNode.getTextContent().slice(0, selection.anchor.offset)
        const next = extractActiveTrigger(before)
        if (next === null) {
          dismissedSigRef.current = null
          setActiveTrigger(null)
          return
        }
        next.anchorKey = anchorNode.getKey()
        const sig = triggerSignature(next)
        if (dismissedSigRef.current !== null && dismissedSigRef.current !== sig) {
          dismissedSigRef.current = null
        }
        if (dismissedSigRef.current === sig) {
          setActiveTrigger(null)
          return
        }
        setActiveTrigger((prev) =>
          prev?.kind === next.kind && prev.query === next.query && prev.start === next.start &&
            prev.anchorKey === next.anchorKey
            ? prev
            : next
        )
      })
    })
  }, [editor])

  // 失焦收起面板（点击浮层选项时由 onMouseDown preventDefault 保护不失焦）
  useEffect(() => {
    return editor.registerCommand(
      BLUR_COMMAND,
      () => {
        setActiveTrigger(null)
        return false
      },
      COMMAND_PRIORITY_HIGH
    )
  }, [editor])

  // 粘贴拦截：图片/文件附件沿用原逻辑，纯文本剥离伪造哨兵
  useEffect(() => {
    const dragOver = editor.registerCommand(DRAGOVER_COMMAND, event => {
      if (!editor.isEditable() || !event.dataTransfer?.types.includes(REFERENCE_DRAG_FORMAT)) return false
      event.preventDefault()
      return true
    }, COMMAND_PRIORITY_HIGH)
    const drop = editor.registerCommand(DROP_COMMAND, event => {
      const transfer = event.dataTransfer
      if (!editor.isEditable() || transfer === null || !transfer.types.includes(REFERENCE_DRAG_FORMAT)) return false
      event.preventDefault()
      const key = takeReferenceDrag(editor, event)
      const target = document.caretRangeFromPoint(event.clientX, event.clientY)
      if (target === null || !editor.getRootElement()?.contains(target.startContainer)) return true
      const node = key === undefined ? null : $getNodeByKey(key)
      if ($isComposerEntityNode(node) && editor.getElementByKey(node.getKey())?.contains(target.startContainer)) return true
      const selection = $createRangeSelection()
      selection.applyDOMRange(target)
      $setSelection(selection)
      if ($isComposerEntityNode(node)) selection.insertNodes([node])
      else selection.insertRawText(transfer.getData('text/plain').replaceAll(ENTITY_SENTINEL, ''))
      return true
    }, COMMAND_PRIORITY_HIGH)
    const uncopy = editor.registerCommand(COPY_COMMAND, event => {
      if (!(event instanceof ClipboardEvent) || event.clipboardData === null) return false
      const selection = $getSelection()
      if (selection === null) return false
      const nodes = selection.getNodes().filter($isComposerEntityNode)
      if (!nodes.some(node => referenceOf(node.getEntity()) !== undefined)) return false
      let index = 0
      const plain = selection.getTextContent().replaceAll(ENTITY_SENTINEL, () => {
        const entity = nodes.at(index++)?.getEntity()
        if (entity === undefined) return ''
        const reference = referenceOf(entity)
        return reference === undefined ? composerEntityText(entity) : referencePlainText(reference)
      })
      event.preventDefault()
      event.clipboardData.setData('text/plain', plain)
      return true
    }, COMMAND_PRIORITY_HIGH)
    const unpaste = editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        if (!(event instanceof ClipboardEvent)) return false
        const data = event.clipboardData
        if (data === null) return false
        const plain = data.getData('text/plain')
        if (plain !== '' && /<table[\s>]/i.test(data.getData('text/html'))) return false
        const files = Array.from(data.files)
        if (files.length > 0) {
          event.preventDefault()
          callbacksRef.current.onPasteFiles(files)
          return true
        }
        if (
          plain === '' ||
          data.getData('text/uri-list').split(/\r?\n/).some((line) => line.startsWith('file://')) ||
          data.types.includes('Files')
        ) {
          event.preventDefault()
          void window.cogent
            .clipboardFiles(draftId)
            .then(callbacksRef.current.onPasteFiles, callbacksRef.current.onPasteError)
          return true
        }
        if (plain.includes(ENTITY_SENTINEL)) {
          event.preventDefault()
          editor.update(() => {
            const selection = $getSelection()
            if ($isRangeSelection(selection)) {
              selection.insertRawText(plain.replaceAll(ENTITY_SENTINEL, ''))
            }
          })
          return true
        }
        return false
      },
      COMMAND_PRIORITY_HIGH
    )
    return () => { dragOver(); drop(); uncopy(); unpaste() }
  }, [editor, draftId])

  // 键盘导航、实体整块删除与发送快捷键
  useEffect(() => {
    const unregisters = [
      editor.registerCommand(
        KEY_BACKSPACE_COMMAND,
        (event) => {
          const selection = $getSelection()
          if ($isNodeSelection(selection)) {
            const nodes = selection.getNodes()
            if (nodes.some($isComposerEntityNode)) {
              event.preventDefault()
              for (const node of nodes) node.remove()
              return true
            }
            return false
          }
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false
          const anchorNode = selection.anchor.getNode()
          const offset = selection.anchor.offset
          if ($isTextNode(anchorNode) && offset === 0) {
            const prev = anchorNode.getPreviousSibling()
            if ($isComposerEntityNode(prev)) {
              event.preventDefault()
              prev.remove()
              return true
            }
          } else if ($isElementNode(anchorNode) && offset > 0) {
            const prev = anchorNode.getChildAtIndex(offset - 1)
            if ($isComposerEntityNode(prev)) {
              event.preventDefault()
              prev.remove()
              return true
            }
          }
          return false
        },
        COMMAND_PRIORITY_HIGH
      ),
      editor.registerCommand(
        KEY_DELETE_COMMAND,
        (event) => {
          const selection = $getSelection()
          if ($isNodeSelection(selection)) {
            const nodes = selection.getNodes()
            if (nodes.some($isComposerEntityNode)) {
              event.preventDefault()
              for (const node of nodes) node.remove()
              return true
            }
            return false
          }
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false
          const anchorNode = selection.anchor.getNode()
          const offset = selection.anchor.offset
          if ($isTextNode(anchorNode) && offset === anchorNode.getTextContentSize()) {
            const next = anchorNode.getNextSibling()
            if ($isComposerEntityNode(next)) {
              event.preventDefault()
              next.remove()
              return true
            }
          } else if ($isElementNode(anchorNode)) {
            const next = anchorNode.getChildAtIndex(offset)
            if ($isComposerEntityNode(next)) {
              event.preventDefault()
              next.remove()
              return true
            }
          }
          return false
        },
        COMMAND_PRIORITY_HIGH
      ),
      editor.registerCommand(
        KEY_ARROW_DOWN_COMMAND,
        (event) => {
          if (!isOpen || filteredSuggestions.length === 0) return false
          event.preventDefault()
          setSelectionSource('keyboard')
          setSelectedIndex((prev) => (prev + 1) % filteredSuggestions.length)
          return true
        },
        COMMAND_PRIORITY_HIGH
      ),
      editor.registerCommand(
        KEY_ARROW_UP_COMMAND,
        (event) => {
          if (!isOpen || filteredSuggestions.length === 0) return false
          event.preventDefault()
          setSelectionSource('keyboard')
          setSelectedIndex((prev) => (prev - 1 + filteredSuggestions.length) % filteredSuggestions.length)
          return true
        },
        COMMAND_PRIORITY_HIGH
      ),
      editor.registerCommand(
        KEY_TAB_COMMAND,
        (event) => {
          if (!isOpen || filteredSuggestions.length === 0) return false
          event.preventDefault()
          const picked = filteredSuggestions.at(selectedIndex) ?? filteredSuggestions.at(0)
          if (picked !== undefined) applySuggestion(picked)
          return true
        },
        COMMAND_PRIORITY_HIGH
      ),
      editor.registerCommand(
        KEY_ESCAPE_COMMAND,
        (event) => {
          if (!isOpen) return false
          event.preventDefault()
          dismissedSigRef.current = triggerSignature(activeTrigger)
          setActiveTrigger(null)
          return true
        },
        COMMAND_PRIORITY_HIGH
      ),
      editor.registerCommand(
        KEY_ENTER_COMMAND,
        (event) => {
          if (event === null) return false
          // 引用按钮等嵌入控件交给浏览器处理 Enter，拦住 Lexical 的发送和换行命令。
          if (event.target !== editor.getRootElement()) return true
          if (event.isComposing || event.keyCode === 229) return false
          if (isOpen && filteredSuggestions.length > 0) {
            event.preventDefault()
            const picked = filteredSuggestions.at(selectedIndex) ?? filteredSuggestions.at(0)
            if (picked !== undefined) applySuggestion(picked)
            return true
          }
          if (isSendKeyEvent(event, callbacksRef.current.sendShortcut)) {
            event.preventDefault()
            callbacksRef.current.onSend()
            return true
          }
          return false
        },
        COMMAND_PRIORITY_HIGH
      )
    ]
    return () => {
      for (const unregister of unregisters) unregister()
    }
  }, [editor, isOpen, filteredSuggestions, selectedIndex, activeTrigger, applySuggestion])

  const handleEditorChange = useCallback((editorState: EditorState, _ed: LexicalEditor, tags: Set<string>) => {
    if (tags.has('cogent-hydrate')) return
    const next = readDraftFromEditorState(editorState)
    if (
      next.text === lastSyncedRef.current.text &&
      entitiesEqual(next.entities, lastSyncedRef.current.entities)
    ) {
      return
    }
    lastSyncedRef.current = next
    callbacksRef.current.onChange(next.text, next.entities)
  }, [])

  // 候选面板自身带毛玻璃。输入卡透光后卡片也是 backdrop-filter 元素，成为模糊的采样
  // 边界：面板留在卡内就采不到卡片外面的消息，只剩透明底色（2026-12-06 用户实况）。
  // 有停靠槽就 portal 到卡片外侧，定位仍以卡片为准；没有槽则就地渲染。
  const suggestionPanel = disabled || activeTrigger === null ? null : (
    <CommandSuggestionPanel
      triggerKind={activeTrigger.kind}
      items={filteredSuggestions}
      selectedIndex={selectedIndex}
      selectionSource={selectionSource}
      loading={activeTrigger.kind === '@' ? mcpLoading : skillsLoading || mcpLoading}
      error={mcpError}
      onSelectIndex={(index) => {
        setSelectionSource('pointer')
        setSelectedIndex(index)
      }}
      onPick={applySuggestion}
    />
  )

  return (
    <>
      <OnChangePlugin onChange={handleEditorChange} ignoreSelectionChange />
      {suggestionPanel !== null && (suggestionSlot != null ? createPortal(suggestionPanel, suggestionSlot) : suggestionPanel)}
      {pendingPrompt !== null && <McpPromptArgumentsDialog key={`${pendingPrompt.draftId}:${pendingPrompt.scopeKey}:${pendingPrompt.item.id}`}
        prompt={pendingPrompt.item.payload.prompt}
        onCancel={() => { setPendingPrompt(null); requestAnimationFrame(() => editor.focus()) }}
        onConfirm={args => { applySuggestion(pendingPrompt.item, args, pendingPrompt); setPendingPrompt(null) }} />}
    </>
  )
}
