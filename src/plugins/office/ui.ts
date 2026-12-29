/** 离线 MCP App：格式视图 + 精确定位 + 可见引用；报告当前视图，不自动提交用户消息。 */
import { App } from '@modelcontextprotocol/ext-apps/app-with-deps'
import { OFFICE_REFERENCE_TOOL, OFFICE_VIEW_REPORT_TOOL, type DocumentModel, type OfficeDocumentState, type OfficePictureKind } from '../../shared/office-documents'
import { parseReferenceRegion } from '../../protocol'
import { OfficeViewer, type ViewerSelection } from './ui-view'
const app = new App({ name: 'Cogent Office', version: '1.1.0' }, { tools: { listChanged: true } })
const status = document.querySelector<HTMLElement>('#status')!
const infoButton = document.querySelector<HTMLButtonElement>('#toggle-info')!
const searchPopover = document.querySelector<HTMLElement>('#search-popover')!
const searchButton = document.querySelector<HTMLButtonElement>('#toggle-search')!
const searchInput = document.querySelector<HTMLInputElement>('#search')!
let statusSummary = '请从工作区打开文档；原文件保持只读。'
let statusTimer: ReturnType<typeof setTimeout> | undefined
let infoOpen = false
let searchOpen = false
let current: OfficeDocumentState | undefined, model: DocumentModel | undefined, receiveGeneration = 0
let reportSeq = 0, reportTimer: ReturnType<typeof setTimeout> | undefined, active = false
let displayedGeneration = 0
const showStatus = (message: string, kind: 'info' | 'error' | 'success'): void => {
  clearTimeout(statusTimer)
  status.textContent = message
  status.dataset.kind = kind
  status.dataset.open = String(kind === 'info' && infoOpen)
  status.hidden = kind === 'info' && !infoOpen
  if (kind === 'error' || kind === 'success') {
    statusTimer = setTimeout(() => {
      status.dataset.kind = 'info'
      status.textContent = statusSummary
      status.dataset.open = String(infoOpen)
      status.hidden = !infoOpen
    }, kind === 'error' ? 5000 : 3200)
  }
}
const fail = (error: unknown): void => { showStatus(error instanceof Error ? error.message : String(error), 'error') }
const applyTheme = (theme: unknown): void => {
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme
}
const setSearchOpen = (open: boolean): void => {
  searchOpen = open
  searchPopover.hidden = !open
  searchButton.setAttribute('aria-pressed', String(open))
  if (open) searchInput.focus()
}
const setInfoOpen = (open: boolean): void => {
  infoOpen = open
  infoButton.setAttribute('aria-pressed', String(open))
  if (status.dataset.kind !== 'error' && status.dataset.kind !== 'success') showStatus(statusSummary, 'info')
  else status.dataset.open = String(open)
}
const viewer = new OfficeViewer(async (uri) => {
  const result = await app.readServerResource({ uri }), block = result.contents[0]
  if (!('blob' in block))
    throw new Error('页面资源缺少图像')
  return `data:image/png;base64,${block.blob}`
}, report, fail)
function report(selection: ViewerSelection): void {
  clearTimeout(reportTimer)
  reportTimer = setTimeout(() => {
    if (current === undefined)
      return
    void app.callServerTool({ name: OFFICE_VIEW_REPORT_TOOL, arguments: { seq: ++reportSeq, anchor: selection.anchor, text: selection.text.slice(0, 10000), active } }).then(result => {
      if (result.isError === true)
        fail('视图报告失败，请检查文档租约')
    }).catch(fail)
  }, 200)
}
app.onhostcontextchanged = context => {
  if (typeof context['com.cogent/active'] === 'boolean') {
    active = context['com.cogent/active']
    report(viewer.getSelection())
  }
  applyTheme(context.theme)
}
app.ontoolresult = result => {
  const state = result.structuredContent as OfficeDocumentState | undefined
  if (state === undefined || !Array.isArray(state.pages) || typeof state.structureUri !== 'string')
    return
  const generation = ++receiveGeneration
  void (async () => {
    if (current?.version !== state.version || current.viewId !== state.viewId || model === undefined) {
      const response = await app.readServerResource({ uri: state.structureUri })
      const text = response.contents.map(block => 'text' in block ? block.text : '').join('')
      const parsed = JSON.parse(text) as DocumentModel
      if (generation !== receiveGeneration)
        return
      model = parsed
    }
    current = state
    if (state.report !== undefined) reportSeq = Math.max(reportSeq, state.report.seq)
    document.querySelector('#title')!.textContent = state.name
    statusSummary = `只读 · ${state.version.slice(0, 12)}${state.warnings.length ? ` · ${state.warnings.join('；')}` : ''}`
    if (status.dataset.kind !== 'error' && status.dataset.kind !== 'success') showStatus(statusSummary, 'info')
    await viewer.load(state, model)
    if (generation === receiveGeneration) displayedGeneration = generation
  })().catch(fail)
}
app.onlisttools = () => Promise.resolve({
  tools: [
    {
      name: 'capture_view', description: '截取此活面板当前可见内容和高亮的真实像素，由 Cogent 壳执行。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false }
    },
    {
      name: 'get_selection', description: '读取当前文档选区的来源、锚点与版本。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false }
    }
  ]
})
app.oncalltool = async ({ name, arguments: args }) => {
  if (current === undefined)
    throw new Error('文档尚未打开')
  if (name === 'get_selection')
    return { content: [{ type: 'text', text: JSON.stringify({ viewId: current.viewId, version: current.version, ...viewer.getSelection() }) }] }
  if (name === OFFICE_REFERENCE_TOOL) {
    const generation = displayedGeneration
    if (generation !== receiveGeneration) throw new Error('文档正在加载，请稍后重试')
    if (args?.action === 'sample') {
      if (args.picture !== 'selection' && args.picture !== 'panel') throw new Error('截图范围不合法')
      return { content: [], structuredContent: { ...viewer.referenceSelection(args.picture) } }
    }
    if (args?.action !== 'reveal' || typeof args.anchor !== 'string' || typeof args.quote !== 'string' || args.quote.length > 1000)
      throw new Error('原位置无法核实')
    if (args.viewId !== current.viewId) throw new Error('原视图已关闭')
    if (args.version !== current.version) throw new Error('原件已更新')
    const region = parseReferenceRegion(args.region)
    if (args.region !== undefined && region === undefined) throw new Error('原区域无法定位')
    const located = await viewer.revealReference(args.anchor, args.quote, region)
    if (generation !== receiveGeneration) throw new Error('定位期间原件已更新')
    return { content: [], structuredContent: { located } }
  }
  throw new Error('capture_view 需要 Cogent 壳的屏幕捕获能力，请从模型页面工具入口调用')
}
function quote(picture?: OfficePictureKind): void {
  try {
    if (displayedGeneration !== receiveGeneration) throw new Error('文档正在加载，请稍后重试')
    const selection = viewer.referenceSelection(picture)
    void app.updateModelContext({
      content: selection.excerpt === '' ? [] : [{ type: 'text', text: selection.excerpt }],
      structuredContent: { ...selection, kind: 'office-reference' }
    }).catch(fail)
  } catch (error) { fail(error) }
}
const quotePicture = document.querySelector<HTMLButtonElement>('#quote-picture')!
quotePicture.hidden = true
const preserveSelection = (event: PointerEvent): void => event.preventDefault()
document.querySelector<HTMLButtonElement>('#quote')!.addEventListener('pointerdown', preserveSelection)
quotePicture.addEventListener('pointerdown', preserveSelection)
document.querySelector('#quote')!.addEventListener('click', () => quote())
quotePicture.addEventListener('click', () => quote('selection'))
searchButton.addEventListener('click', () => setSearchOpen(!searchOpen))
document.querySelector('#search-close')!.addEventListener('click', () => setSearchOpen(false))
infoButton.addEventListener('click', () => setInfoOpen(!infoOpen))
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (searchOpen) setSearchOpen(false)
    if (infoOpen) setInfoOpen(false)
    viewer.closeOverlays()
  }
})
searchInput.addEventListener('input', event => {
  const query = (event.target as HTMLInputElement).value, results = document.querySelector('#search-results')!
  results.replaceChildren(...viewer.search(query).map(hit => { const button = document.createElement('button'); button.textContent = `${hit.anchor} · ${hit.text.slice(0, 80)}`; button.onclick = () => { void viewer.reveal(hit.anchor, query).catch(fail) }; return button }))
})
document.querySelector('#import')!.addEventListener('click', () => {
  if (current === undefined)
    return
  void app.callServerTool({ name: 'import_copy', arguments: {} }).then(async (result) => {
    if (result.isError === true)
      throw new Error(result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
    const imported = result.structuredContent as {
      path?: unknown
    } | undefined
    if (typeof imported?.path !== 'string')
      throw new Error('副本导入未返回路径')
    showStatus(`已导入工作区副本：${imported.path}`, 'success')
    await app.updateModelContext({ content: [{ type: 'text', text: '已导入工作区副本' }], structuredContent: { anchor: '工作区副本' } })
  }).catch(fail)
})
void app.connect().then(() => {
  const context = app.getHostContext()
  active = context?.['com.cogent/active'] === true
  applyTheme(context?.theme)
  quotePicture.hidden = context?.['com.cogent/officeReferences'] !== true
}).catch(fail)
