/** 桌面呈现合同：角色仍是 main/console，内嵌与移窗不改变文档身份。 */
export type PresentationMode = 'standalone' | 'embedded' | 'detached'
export interface PresentationState { readonly mode: PresentationMode; readonly migrating: boolean }
export interface CogentHostApi {
  getPresentation: () => PresentationState
  onPresentationChanged: (listener: (state: PresentationState) => void) => () => void
  detach: () => Promise<PresentationState>
  attach: () => Promise<PresentationState>
}
export const STANDALONE_PRESENTATION: PresentationState = Object.freeze({ mode: 'standalone', migrating: false })
export const IM3_HOST_IPC = {
  get: 'im3:presentation:get', changed: 'im3:presentation:changed',
  detach: 'im3:presentation:detach', attach: 'im3:presentation:attach'
} as const

export function initialPresentation(args: readonly string[]): PresentationState {
  const option = args.find(arg => arg.startsWith('--im3-plugin-presentation='))
  if (option === undefined) return STANDALONE_PRESENTATION
  const mode = option.slice('--im3-plugin-presentation='.length)
  if (mode !== 'embedded' && mode !== 'detached') throw new Error('无效的插件宿主呈现参数')
  return Object.freeze({ mode, migrating: false })
}
