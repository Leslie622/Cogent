/** 聊天编辑器 editor-contract 职责模块；公开组件负责节点与插件装配。 */
import type { SendShortcut } from '@/stores/engine'
import {
  type ComposerEntity,
  type SlashCommandExecution
} from '../../../lib/composer/types'
import {
  type CommandAvailabilityContext
} from './commands'
export type LocalSlashAction = Extract<SlashCommandExecution, { kind: 'action' }>['action']
export interface ComposerLexicalEditorProps {
  draftId: string
  text: string
  entities: readonly ComposerEntity[]
  disabled: boolean
  placeholder?: string
  sendShortcut: SendShortcut
  primaryCwd?: string
  projectId?: string
  commandContext: CommandAvailabilityContext
  onChange: (text: string, entities: ComposerEntity[]) => void
  onSend: () => void
  onExecuteAction: (action: LocalSlashAction) => void
  onPasteFiles: (files: import('@shared/attachments').AttachmentSource[]) => void
  onPasteError: (error: unknown) => void
}