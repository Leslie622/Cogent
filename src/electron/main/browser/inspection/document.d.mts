/** 在 CDP 隔离世界里运行的固定查询。只读 DOM/几何，唯一的写操作是用户要求的滚动。 */
import type { ReferenceBox, ReferencePoint } from '../../../../shared/browser/reference'

export interface ElementDetails {
  id: number
  tag: string
  role: string
  name: string
  text: string
  context: string
  key: string
  formKey?: string
  domPath?: string
  rowKey?: string
  clickable?: boolean
  field?: FieldState | null
  nearby: string
  box: ReferenceBox
  clips: ReferenceBox[]
  styles: Record<string, string>
}
export interface Viewport {
  width: number
  height: number
  offsetX: number
  offsetY: number
  visibleWidth: number
  visibleHeight: number
  surfaceWidth: number
  surfaceHeight: number
  scrollX: number
  scrollY: number
  locked: boolean
}
interface Caret { id: number; offset: number }
export interface TextDetails { element: ElementDetails; start: number; end: number; text: string; rects: ReferenceBox[] }
interface BoxTarget { id: number; box: ReferenceBox }
export interface RiskDetails { masks: ReferenceBox[]; frames: BoxTarget[]; possibleShadowHosts: BoxTarget[]; complete: boolean }
export interface FieldState { type: string; value: string; checked: boolean; focused: boolean; disabled?: boolean; readOnly?: boolean; sensitive?: boolean; options?: string[]; optionCount?: number; selectedValue?: string; href?: string; linkTarget?: 'same-tab' | 'new-tab' | 'named-window'; accept?: string; files?: number; multiple?: boolean }
interface DocumentCommands {
  field: { args: [number]; result: FieldState | null }
  chosenFile: { args: [number]; result: { count: number; name?: string; size?: number; files?: Array<{ name: string; size: number }> } | null }
  focusControl: { args: [number, boolean]; result: boolean }
  setOption: { args: [number, string]; result: boolean }
  setDate: { args: [number, string]; result: boolean }
  blurControl: { args: [number]; result: boolean }
  markSecret: { args: [number]; result: boolean }
  isFocused: { args: [number]; result: boolean }
  focusedElement: { args: []; result: { id: number; tag: string; frame: boolean; editable: boolean; multiline: boolean } | null }
  pageMeta: { args: []; result: { title: string; url: string; readyState: string; scrollX: number; scrollY: number; scrollWidth: number; scrollHeight: number } }
  visibleText: { args: [number?, number?, number?]; result: { text: string; tail?: string; totalLength: number; offset: number; nextOffset?: number; truncated: boolean } }
  scrollContainer: { args: [number, number, number]; result: boolean }
  receipt: { args: []; result: string }
  viewport: { args: []; result: Viewport }
  headings: { args: []; result: string[] }
  dirty: { args: []; result: boolean }
  controls: { args: [{ includeFields?: boolean }?]; result: { elements: ElementDetails[]; complete: boolean; truncated?: boolean } }
  visibleContent: { args: []; result: string | null }
  address: { args: []; result: { url: string; timeOrigin: number } }
  hit: { args: [ReferencePoint, number]; result: { element: ElementDetails; depth: number; level: number; frame?: number } | null }
  caret: { args: [ReferencePoint]; result: Caret | null }
  text: { args: [Caret, Caret]; result: TextDetails | null }
  selected: { args: []; result: TextDetails | null }
  textAt: { args: [number, number, number]; result: TextDetails | null }
  sensitive: { args: [ReferenceBox]; result: RiskDetails }
  frames: { args: []; result: Array<{ id: number; box: ReferenceBox }> | null }
  enumerate: { args: [string, number]; result: { elements: ElementDetails[]; complete: boolean } }
  next: { args: [ReferencePoint | undefined, -1 | 1]; result: ReferencePoint | null }
  inspect: { args: [number]; result: ElementDetails | null }
  contains: { args: [number, number]; result: boolean }
  scroll: { args: [ReferencePoint, number, number]; result: boolean }
  reveal: { args: [number, ('nearest' | 'center')?]; result: boolean }
}
export type DocumentCommand = keyof DocumentCommands
export type DocumentArgs<K extends DocumentCommand> = DocumentCommands[K]['args']
export type DocumentResult<K extends DocumentCommand> = DocumentCommands[K]['result']
export function installDocumentQueries(): unknown
