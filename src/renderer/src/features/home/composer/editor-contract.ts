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
  scopeId?: string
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
  /** 命令候选面板的停靠槽：给了就 portal 进去，不再渲染在输入卡内部（带毛玻璃的卡片
   *  是模糊的采样边界，卡内的面板采不到卡片外面的内容）；不给则就地渲染。 */
  suggestionSlot?: HTMLElement | null
}
