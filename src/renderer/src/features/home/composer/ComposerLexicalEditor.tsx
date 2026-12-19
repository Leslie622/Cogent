import { EditorControllerPlugin } from './ComposerController'
import type { ComposerLexicalEditorProps } from './editor-contract'
export type { ComposerLexicalEditorProps, LocalSlashAction } from './editor-contract'
/**
 * 基于 Lexical 的聊天输入编辑器：
 * - 承载纯文本与行内原子实体（ComposerEntityNode：技能与命令，不支持纯文本触发）；
 * - 监听 `/` 与 `$`/`￥`/`¥` 触发词并驱动毛玻璃候选浮层；
 * - 完整接管中文 IME、发送快捷键、粘贴图片/文件、草稿双向同步与独占命令插入。
 */
import { cn } from 'cn'
import { LexicalComposer } from '@lexical/react/LexicalComposer'
import { ContentEditable } from '@lexical/react/LexicalContentEditable'
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary'
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin'
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin'
import {
  ComposerDraftContext, ComposerEntityNode
} from './ComposerEntityNode'

const COMPOSER_INITIAL_CONFIG = {
  namespace: 'cogent-composer',
  editable: true,
  nodes: [ComposerEntityNode],
  theme: {
    paragraph: 'm-0 leading-relaxed'
  },
  onError: (error: Error) => {
    console.error('[composer] lexical error:', error)
  }
}

export function ComposerLexicalEditor(props: ComposerLexicalEditorProps) {
  return (
    <LexicalComposer initialConfig={COMPOSER_INITIAL_CONFIG}>
      <ComposerDraftContext.Provider value={{ draftId: props.draftId, scopeId: props.scopeId }}>
      <div className="relative w-full min-w-0">
        <PlainTextPlugin
          contentEditable={
            <ContentEditable
              data-slot="input-group-control"
              aria-label="聊天输入框"
              aria-placeholder={props.placeholder ?? '随心输入'}
              placeholder={
                <div className="content-typography pointer-events-none absolute top-3 right-4 left-4 text-placeholder select-none">
                  {props.placeholder ?? '随心输入'}
                </div>
              }
              className={cn(
                'scroll-fade-y scroll-fade-edges content-typography max-h-52 min-h-[4.5rem] w-full overflow-y-auto px-4 pt-3 pb-2 outline-none break-words',
                props.disabled && 'cursor-not-allowed opacity-60'
              )}
            />
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <EditorControllerPlugin
          draftId={props.draftId}
          text={props.text}
          entities={props.entities}
          disabled={props.disabled}
          sendShortcut={props.sendShortcut}
          primaryCwd={props.primaryCwd}
          projectId={props.projectId}
          commandContext={props.commandContext}
          onChange={props.onChange}
          onSend={props.onSend}
          onExecuteAction={props.onExecuteAction}
          onPasteFiles={props.onPasteFiles}
          onPasteError={props.onPasteError}
          suggestionSlot={props.suggestionSlot}
        />
      </div>
      </ComposerDraftContext.Provider>
    </LexicalComposer>
  )
}
