/** 离线 MCP App：格式视图 + 精确定位 + 可见引用；报告当前视图，不自动提交用户消息。 */
import { App } from '@modelcontextprotocol/ext-apps/app-with-deps'
import type { DocumentModel, OfficeDocumentState } from '../../shared/office-documents'
import { OfficeViewer, type ViewerSelection } from './ui-view'
const app = new App({ name: 'Cogent Office', version: '1.1.0' }, { tools: { listChanged: true } })
const status = document.querySelector<HTMLElement>('#status')!
let current: OfficeDocumentState | undefined, model: DocumentModel | undefined, receiveGeneration = 0
let reportSeq = Date.now(), reportTimer: ReturnType<typeof setTimeout> | undefined, active = false
const fail = (error: unknown): void => { status.textContent = error instanceof Error ? error.message : String(error) }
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
    void app.callServerTool({ name: 'report_view', arguments: { seq: ++reportSeq, anchor: selection.anchor, text: selection.text.slice(0, 10000), active } }).then(result => {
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
    document.querySelector('#title')!.textContent = state.name
    status.textContent = `只读 · ${state.version.slice(0, 12)}${state.warnings.length ? ` · ${state.warnings.join('；')}` : ''}`
    await viewer.load(state, model)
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
app.oncalltool = ({ name }) => {
  if (current === undefined)
    throw new Error('文档尚未打开')
  if (name === 'get_selection')
    return Promise.resolve({ content: [{ type: 'text' as const, text: JSON.stringify({ viewId: current.viewId, version: current.version, ...viewer.getSelection() }) }] })
  throw new Error('capture_view 需要 Cogent 壳的屏幕捕获能力，请从模型页面工具入口调用')
}
document.querySelector('#quote')!.addEventListener('click', () => {
  if (current === undefined)
    return
  const selection = viewer.getSelection()
  void app.updateModelContext({
    content: [{ type: 'text', text: selection.text || `${current.name}：${selection.anchor}` }], structuredContent: { ...selection, viewId: current.viewId, version: current.version }
  }).then(() => { status.textContent = '选区已加入输入区，可删除后再发送。' }).catch(fail)
})
document.querySelector('#search')!.addEventListener('input', event => {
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
    status.textContent = `已导入工作区副本：${imported.path}`
    await app.updateModelContext({ content: [{ type: 'text', text: status.textContent }], structuredContent: { anchor: '工作区副本', path: imported.path } })
  }).catch(fail)
})
void app.connect().then(() => { active = app.getHostContext()?.['com.cogent/active'] === true }).catch(fail)
