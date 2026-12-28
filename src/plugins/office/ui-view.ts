import { indexed } from '../../shared/indexed'
/** 格式视图：文档流、分页文本层、幻灯片与表格网格；所有正文用 textContent，禁止注入文档 HTML。 */
import { cellPosition, columnName, normalizeDocumentText, selectDocumentBlocks, sheetAnchor, type DocumentModel, type OfficeDocumentState, type OfficeReferenceSelection, type OfficePictureKind } from '../../shared/office-documents'
import type { ReferenceRegion } from '../../protocol'
export interface ViewerSelection {
  anchor: string
  text: string
  region?: {
    x: number
    y: number
    width: number
    height: number
  }
}
export class OfficeViewer {
  private state?: OfficeDocumentState
  private model?: DocumentModel
  private page = 0;
  private scale = 1;
  private faithful = false;
  private rowStart = 1;
  private columnStart = 1;
  private selected?: ViewerSelection
  private captureTarget?: Element | Range
  private layoutRevision = 0
  private dragCell?: {
    row: number
    column: number
  }
  private generation = 0;
  private regionMode = false;
  private regionStart?: {
    x: number
    y: number
    surface: HTMLElement
  }
  private images = new Map<string, string>();
  private observers: IntersectionObserver[] = [];
  private thumbnailsOpen = false;
  private notesOpen = false;
  private activeSurface?: { element: HTMLElement; naturalWidth: number; naturalHeight: number };
  readonly main = document.querySelector<HTMLElement>('#document')!;
  readonly viewport = document.querySelector<HTMLElement>('#viewport')!;
  readonly select = document.querySelector<HTMLSelectElement>('#pages')!;
  readonly zoomSelect = document.querySelector<HTMLSelectElement>('#zoom')!;
  readonly modeButton = document.querySelector<HTMLButtonElement>('#mode')!;
  readonly thumbsButton = document.querySelector<HTMLButtonElement>('#toggle-thumbs')!;
  readonly notesButton = document.querySelector<HTMLButtonElement>('#toggle-notes')!;
  readonly prevButton = document.querySelector<HTMLButtonElement>('#previous')!;
  readonly nextButton = document.querySelector<HTMLButtonElement>('#next')!;
  readonly zoomOutButton = document.querySelector<HTMLButtonElement>('#zoom-out')!;
  readonly zoomInButton = document.querySelector<HTMLButtonElement>('#zoom-in')!;
  constructor(private readonly readImage: (uri: string) => Promise<string>, private readonly changed: (selection: ViewerSelection) => void, private readonly failed: (error: unknown) => void) {
    this.select.onchange = () => { this.page = Number(this.select.value); this.rowStart = 1; this.columnStart = 1; void this.draw().catch(this.failed) }
    this.prevButton.addEventListener('click', () => this.navigate(-1))
    this.nextButton.addEventListener('click', () => this.navigate(1))
    this.zoomSelect.onchange = event => { this.scale = Number((event.target as HTMLSelectElement).value); this.syncZoomControls(); this.layoutCurrentSurface() }
    this.zoomOutButton.addEventListener('click', () => this.stepZoom(-1))
    this.zoomInButton.addEventListener('click', () => this.stepZoom(1))
    this.modeButton.addEventListener('click', () => { this.faithful = !this.faithful; this.syncModeButton(); void this.draw().catch(this.failed) })
    this.thumbsButton.addEventListener('click', () => { this.thumbnailsOpen = !this.thumbnailsOpen; this.thumbsButton.setAttribute('aria-pressed', String(this.thumbnailsOpen)); void this.draw().catch(this.failed) })
    this.notesButton.addEventListener('click', () => { this.notesOpen = !this.notesOpen; this.syncNotesVisibility() })
    document.querySelector('#region')!.addEventListener('click', event => { this.regionMode = !this.regionMode; (event.currentTarget as HTMLElement).setAttribute('aria-pressed', String(this.regionMode)); this.main.style.cursor = this.regionMode ? 'crosshair' : '' })
    this.main.addEventListener('pointerdown', event => this.pointerDown(event))
    this.main.addEventListener('pointerover', event => this.pointerOver(event))
    this.main.addEventListener('pointermove', event => {
      const start = this.regionStart
      if (start === undefined)
        return
      const bounds = start.surface.getBoundingClientRect(), x = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left)), y = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top))
      const region = { x: Math.min(start.x, x), y: Math.min(start.y, y), width: Math.abs(start.x - x), height: Math.abs(start.y - y) }
      let box = start.surface.querySelector<HTMLElement>('.region-box')
      if (box === null) {
        box = document.createElement('div')
        box.className = 'region-box'
        start.surface.append(box)
      }
      box.style.cssText = `left:${region.x}px;top:${region.y}px;width:${region.width}px;height:${region.height}px`
      this.selected = { anchor: this.currentAnchor(), text: '', region }
      this.captureTarget = start.surface
      this.changed(this.selected)
    })
    document.addEventListener('pointerup', () => {
      this.dragCell = undefined; this.regionStart = undefined; if (!this.regionMode)
        this.captureTextSelection()
    })
    document.addEventListener('scroll', () => { this.layoutRevision++ }, true)
    window.addEventListener('resize', () => { this.layoutRevision++; this.layoutCurrentSurface() })
    new ResizeObserver(() => { this.layoutRevision++; this.layoutCurrentSurface() }).observe(this.viewport)
    this.syncZoomControls()
  }
  closeOverlays(): void {
    if (this.thumbnailsOpen) {
      this.thumbnailsOpen = false
      this.thumbsButton.setAttribute('aria-pressed', 'false')
      document.querySelector<HTMLElement>('#thumbnails')!.hidden = true
    }
    if (this.notesOpen) {
      this.notesOpen = false
      this.syncNotesVisibility()
    }
  }
  private stepZoom(delta: number): void {
    const levels = [...this.zoomSelect.options].map(option => Number(option.value))
    let index = levels.findIndex(value => Math.abs(value - this.scale) < 0.001)
    if (index < 0) index = levels.findIndex(value => value >= this.scale)
    if (index < 0) index = levels.length - 1
    const next = Math.max(0, Math.min(levels.length - 1, index + delta))
    this.scale = levels[next]
    this.zoomSelect.value = String(this.scale)
    this.syncZoomControls()
    this.layoutCurrentSurface()
  }
  private syncZoomControls(): void {
    const levels = [...this.zoomSelect.options].map(option => Number(option.value))
    this.zoomOutButton.disabled = this.scale <= levels[0] + 0.001
    this.zoomInButton.disabled = this.scale >= levels[levels.length - 1] - 0.001
  }
  private syncModeButton(): void {
    if (this.model === undefined || this.model.format === 'pdf' || this.model.format === 'pptx') {
      this.modeButton.hidden = true
      return
    }
    this.modeButton.hidden = false
    this.modeButton.textContent = this.faithful ? '保真' : '结构'
    this.modeButton.setAttribute('aria-pressed', String(this.faithful))
    this.modeButton.title = this.faithful ? '当前：保真分页，点击切换结构视图' : '当前：结构视图，点击切换保真分页'
  }
  private syncNotesVisibility(): void {
    const isPptx = this.model?.format === 'pptx'
    const notes = document.querySelector<HTMLElement>('#notes')!
    this.notesButton.hidden = !isPptx
    this.notesButton.setAttribute('aria-pressed', String(isPptx && this.notesOpen))
    notes.hidden = !isPptx || !this.notesOpen
  }
  private layoutCurrentSurface(): void {
    const current = this.activeSurface
    if (current === undefined || !current.element.isConnected || current.naturalWidth <= 0 || current.naturalHeight <= 0) return
    const width = Math.max(1, this.viewport.clientWidth - 32)
    const height = Math.max(1, this.viewport.clientHeight - 84)
    const fit = this.model?.format === 'pptx'
      ? Math.min(width / current.naturalWidth, height / current.naturalHeight)
      : width / current.naturalWidth
    const displayScale = Math.max(0.05, fit) * this.scale
    current.element.style.width = `${current.naturalWidth * displayScale}px`
    current.element.style.height = `${current.naturalHeight * displayScale}px`
    current.element.querySelectorAll<HTMLElement>('.text-item').forEach(span => {
      const base = Number(span.dataset.baseFont)
      if (Number.isFinite(base)) span.style.fontSize = `${Math.max(6, base * displayScale)}px`
    })
    this.layoutRevision++
  }
  async load(state: OfficeDocumentState, model: DocumentModel): Promise<void> {
    const changed = this.state?.version !== state.version || this.state.viewId !== state.viewId
    this.state = state
    this.model = model
    if (changed) {
      this.page = 0
      this.rowStart = 1
      this.columnStart = 1
      this.selected = undefined
      this.images.clear()
    }
    const labels = model.format === 'xlsx' ? model.sheets.map(sheet => sheet.name) : state.pages.map((page, index) => model.format === 'pptx' || model.format === 'pdf' ? String(index + 1) : page.label)
    this.select.replaceChildren(...labels.map((label, index) => { const option = document.createElement('option'); option.value = String(index); option.textContent = label; option.title = state.pages[index]?.label ?? label; return option }))
    if (model.format === 'xlsx')
      this.page = Math.min(this.page, Math.max(0, model.sheets.length - 1))
    this.syncModeButton()
    await this.draw()
    if (state.reveal === true)
      await this.reveal(state.anchor, state.quote)
  }
  private navigate(delta: number): void {
    if (this.model?.format === 'xlsx' && !this.faithful) {
      const rows = this.model.sheets[this.page]?.rows ?? 1
      this.rowStart = Math.max(1, Math.min(Math.max(1, rows - 99), this.rowStart + delta * 100))
    }
    else
      this.page = Math.max(0, Math.min((this.state?.pages.length ?? 1) - 1, this.page + delta))
    void this.draw().catch(this.failed)
  }
  private async image(uri: string): Promise<string> {
    let value = this.images.get(uri)
    if (value === undefined) {
      value = await this.readImage(uri)
      this.images.set(uri, value)
      while (this.images.size > 6)
        this.images.delete(this.images.keys().next().value!)
    }
    return value
  }
  async draw(): Promise<void> {
    const state = this.state, model = this.model
    if (state === undefined || model === undefined)
      return
    const generation = ++this.generation
    this.layoutRevision++
    this.selected = undefined
    this.captureTarget = undefined
    this.activeSurface = undefined
    for (const observer of this.observers)
      observer.disconnect()
    this.observers = []
    this.select.value = String(this.page)
    this.main.replaceChildren()
    this.main.style.fontSize = `${14 * this.scale}px`
    this.syncModeButton()
    const isXlsxGrid = model.format === 'xlsx' && !this.faithful
    const maxPages = state.pages.length
    this.prevButton.disabled = isXlsxGrid ? this.rowStart <= 1 : this.page <= 0
    this.nextButton.disabled = isXlsxGrid ? this.rowStart + 99 >= Math.max(1, model.sheets[this.page]?.rows ?? 1) : this.page >= maxPages - 1
    const notes = document.querySelector<HTMLElement>('#notes')!
    notes.textContent = ''
    const thumbnails = document.querySelector<HTMLElement>('#thumbnails')!
    thumbnails.replaceChildren()
    this.thumbsButton.hidden = model.format !== 'pptx'
    this.thumbsButton.setAttribute('aria-pressed', String(model.format === 'pptx' && this.thumbnailsOpen))
    thumbnails.hidden = model.format !== 'pptx' || !this.thumbnailsOpen
    if (model.format === 'pptx') {
      if (this.thumbnailsOpen) {
        const candidates = new Map<Element, {
          uri: string
          index: number
        }>()
        const observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting)
              continue
            observer.unobserve(entry.target)
            const candidate = candidates.get(entry.target)
            candidates.delete(entry.target)
            if (candidate === undefined)
              continue
            void this.image(candidate.uri).then(src => {
              if (generation !== this.generation)
                return
              const image = new Image()
              image.src = src
              image.alt = `第 ${candidate.index + 1} 页`
              entry.target.prepend(image)
            }).catch(this.failed)
          }
        }, { root: thumbnails })
        this.observers.push(observer)
        for (const [index, page] of state.pages.entries()) {
          const button = document.createElement('button')
          button.className = 'thumbnail'
          button.textContent = String(index + 1)
          button.setAttribute('aria-label', `幻灯片 ${index + 1}`)
          button.dataset.active = String(index === this.page)
          button.onclick = () => { this.page = index; void this.draw().catch(this.failed) }
          thumbnails.append(button)
          // 当前和相邻页优先，其余缩略图按需加载，避免一次拉取全部大图。
          candidates.set(button, { uri: page.uri, index })
          observer.observe(button)
        }
      }
      const noteText = model.pages[this.page]?.notes ?? ''
      notes.textContent = noteText || '本页没有备注'
      this.notesButton.dataset.hasNotes = String(noteText.trim() !== '')
    }
    else
      this.notesButton.dataset.hasNotes = 'false'
    this.syncNotesVisibility()
    if (model.format === 'xlsx' && !this.faithful)
      this.drawGrid(model)
    else if (model.format === 'docx' && !this.faithful)
      this.drawDocument(model)
    else {
      const page = indexed(state.pages, this.page)
      if (page === undefined) {
        this.main.textContent = '没有可渲染页面'
        return
      }
      const src = await this.image(page.uri)
      if (generation !== this.generation)
        return
      const surface = document.createElement('div')
      surface.className = 'page-surface'
      surface.dataset.surface = this.currentAnchor()
      const image = new Image()
      image.src = src
      image.alt = page.label
      await image.decode()
      if (generation !== this.generation)
        return
      image.className = 'page-image'
      surface.append(image)
      if (model.format === 'pdf' || model.format === 'pptx') {
        const size = indexed(model.pages, this.page)
        if (size !== undefined && size.width > 0 && size.height > 0 && image.naturalWidth > 0 && image.naturalHeight > 0)
          for (const block of model.blocks.filter(block => block.page === this.page + 1)) {
            if (block.box === undefined)
              continue
            const span = document.createElement('span')
            span.className = 'text-item'
            span.dataset.anchor = block.anchor
            span.textContent = block.text
            const box = block.textBox ?? block.box
            const baseFont = model.format === 'pptx' ? (block.fontSize ?? 18) * 12700 / size.width * image.naturalWidth : (block.fontSize ?? box.height) / size.height * image.naturalHeight
            span.dataset.baseFont = String(baseFont)
            span.style.cssText = `left:${box.x / size.width * 100}%;top:${box.y / size.height * 100}%;width:${box.width / size.width * 100}%;height:${box.height / size.height * 100}%;font-size:${Math.max(6, baseFont)}px;line-height:${model.format === 'pptx' ? 1.2 : 1}`
            if (block.fontFamily !== undefined)
              span.style.fontFamily = block.fontFamily
            surface.append(span)
          }
      }
      this.main.append(surface)
      this.activeSurface = { element: surface, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight }
      this.layoutCurrentSurface()
    }
    const anchor = this.currentAnchor()
    document.querySelector('#position')!.textContent = model.format === 'xlsx' && !this.faithful ? `行 ${this.rowStart}–${Math.min(Math.max(1, model.sheets[this.page]?.rows ?? 1), this.rowStart + 99)}` : `/ ${state.pages.length}`
    this.changed({ anchor, text: '' })
  }
  private drawDocument(model: DocumentModel): void {
    const article = document.createElement('article')
    article.className = 'document-flow'
    let table: HTMLTableElement | undefined, tableId: number | undefined, rowId: number | undefined, row: HTMLTableRowElement | undefined
    for (const block of model.blocks) {
      if (block.kind === 'paragraph') {
        table = undefined
        tableId = undefined
        rowId = undefined
        const paragraph = document.createElement(block.heading === undefined ? 'p' : `h${block.heading}`)
        paragraph.dataset.anchor = block.anchor
        paragraph.textContent = block.text || '\u00a0'
        article.append(paragraph)
      }
      else if (block.kind === 'cell') {
        if (tableId !== block.table || table === undefined) {
          table = document.createElement('table')
          table.dataset.anchor = `t:${block.table}`
          tableId = block.table
          rowId = undefined
          article.append(table)
        }
        if (rowId !== block.row) {
          row = document.createElement('tr')
          table.append(row)
          rowId = block.row
        }
        const cell = document.createElement('td')
        cell.dataset.anchor = block.anchor
        cell.textContent = block.text
        row!.append(cell)
      }
    }
    this.main.append(article)
  }
  private drawGrid(model: DocumentModel): void {
    const sheet = indexed(model.sheets, this.page)
    if (sheet === undefined)
      return
    const cells = new Map(model.blocks.filter(block => block.sheet === sheet.name).map(block => [`${block.row}:${block.column}`, block]))
    const table = document.createElement('table')
    table.className = 'sheet-grid'
    table.setAttribute('aria-label', sheet.name)
    const rowEnd = Math.min(Math.max(1, sheet.rows), this.rowStart + 99), columnEnd = Math.min(Math.max(8, sheet.columns), this.columnStart + 39)
    const heading = document.createElement('tr')
    heading.append(document.createElement('th'))
    for (let c = this.columnStart;c <= columnEnd;c++) {
      const cell = document.createElement('th')
      cell.textContent = columnName(c)
      heading.append(cell)
    }
    const head = document.createElement('thead')
    head.append(heading)
    table.append(head)
    const body = document.createElement('tbody')
    table.append(body)
    for (let r = this.rowStart;r <= rowEnd;r++) {
      const row = document.createElement('tr'), label = document.createElement('th')
      label.textContent = String(r)
      row.append(label)
      for (let c = this.columnStart;c <= columnEnd;c++) {
        const block = cells.get(`${r}:${c}`), cell = document.createElement('td')
        cell.dataset.row = String(r)
        cell.dataset.column = String(c)
        cell.dataset.anchor = `${sheetAnchor(sheet.name)}!${columnName(c)}${r}`
        cell.textContent = block?.text ?? ''
        cell.title = block?.formula === undefined ? cell.textContent : `公式：=${block.formula}\n缓存值：${block.cached ?? '无'}`
        if (block?.formula !== undefined)
          cell.dataset.formula = block.formula
        row.append(cell)
      }
      body.append(row)
    }
    this.main.append(table)
  }
  currentAnchor(): string {
    if (this.model?.format === 'xlsx')
      return sheetAnchor(this.model.sheets[this.page]?.name ?? '')
    return this.model?.format === 'pdf' ? `page:${this.page + 1}` : this.model?.format === 'pptx' ? `slide:${this.page + 1}` : 'p:1'
  }
  private pointerDown(event: PointerEvent): void {
    const surface = (event.target as HTMLElement).closest<HTMLElement>('.page-surface')
    if (this.regionMode && surface !== null) {
      event.preventDefault()
      const bounds = surface.getBoundingClientRect()
      this.regionStart = { x: event.clientX - bounds.left, y: event.clientY - bounds.top, surface }
      surface.setPointerCapture(event.pointerId)
      return
    }
    const element = (event.target as HTMLElement).closest<HTMLElement>('[data-anchor]')
    if (element === null)
      return
    if (this.model?.format === 'xlsx' && element.dataset.row !== undefined) {
      event.preventDefault()
      this.dragCell = { row: Number(element.dataset.row), column: Number(element.dataset.column) }
      this.pointerOver(event)
    }
    else {
      this.selected = { anchor: element.dataset.anchor!, text: element.textContent }
      this.captureTarget = element
      this.changed(this.selected)
    }
  }
  private pointerOver(event: PointerEvent): void {
    if (this.dragCell === undefined)
      return
    const cell = (event.target as HTMLElement).closest<HTMLElement>('td[data-row]')
    if (cell === null)
      return
    const r1 = Math.min(this.dragCell.row, Number(cell.dataset.row)), r2 = Math.max(this.dragCell.row, Number(cell.dataset.row)), c1 = Math.min(this.dragCell.column, Number(cell.dataset.column)), c2 = Math.max(this.dragCell.column, Number(cell.dataset.column))
    const sheet = this.model!.sheets[this.page]
    const anchor = `${sheetAnchor(sheet.name)}!${columnName(c1)}${r1}:${columnName(c2)}${r2}`
    const blocks = selectDocumentBlocks(this.model!, anchor)
    this.selected = { anchor, text: blocks.map(block => `${block.anchor}\t${block.text}${block.formula === undefined ? '' : ` (=${block.formula})`}`).join('\n') }
    this.captureTarget = undefined
    this.main.querySelectorAll<HTMLElement>('td[data-row]').forEach(element => { const r = Number(element.dataset.row), c = Number(element.dataset.column); element.classList.toggle('selected', r >= r1 && r <= r2 && c >= c1 && c <= c2) })
    const formula = document.querySelector('#formula')!
    formula.textContent = `${anchor}  ${cell.dataset.formula === undefined || cell.dataset.formula === 'undefined' ? cell.textContent : `=${cell.dataset.formula}  · 缓存值 ${cell.textContent}`}`
    this.changed(this.selected)
  }
  private captureTextSelection(): void {
    const selection = window.getSelection()
    if (selection === null || selection.isCollapsed || !this.main.contains(selection.anchorNode) || !this.main.contains(selection.focusNode))
      return
    const parent = selection.anchorNode?.parentElement?.closest<HTMLElement>('[data-anchor]')
    this.selected = { anchor: parent?.dataset.anchor ?? this.currentAnchor(), text: selection.toString() }
    this.captureTarget = selection.getRangeAt(0).cloneRange()
    this.changed(this.selected)
  }
  getSelection(): ViewerSelection { return this.selected ?? { anchor: this.currentAnchor(), text: window.getSelection()?.toString() ?? '' } }

  referenceSelection(picture?: OfficePictureKind): OfficeReferenceSelection {
    if (this.state === undefined || this.model === undefined || this.main.childElementCount === 0)
      throw new Error('请等待文档显示后再引用')
    const { viewId, version } = this.state
    const { anchor, text, region } = this.selected ?? { anchor: this.currentAnchor(), text: '' }
    const target = this.captureTarget
    let normalized: ReferenceRegion | undefined
    let rect = target?.getBoundingClientRect()
    if (region !== undefined && target instanceof HTMLElement && rect !== undefined && rect.width > 0 && rect.height > 0) {
      if (region.width > 0 && region.height > 0) normalized = {
        surface: target.dataset.surface ?? anchor,
        x: region.x / rect.width, y: region.y / rect.height,
        width: region.width / rect.width, height: region.height / rect.height
      }
      rect = new DOMRect(rect.left + region.x, rect.top + region.y, region.width, region.height)
    } else if (this.model.format === 'xlsx' && rect === undefined) {
      const cells = [...this.main.querySelectorAll('td.selected')].map(cell => cell.getBoundingClientRect())
      if (cells.length > 0) {
        const x = Math.min(...cells.map(cell => cell.left)), y = Math.min(...cells.map(cell => cell.top))
        rect = new DOMRect(x, y, Math.max(...cells.map(cell => cell.right)) - x, Math.max(...cells.map(cell => cell.bottom)) - y)
      }
    }
    const viewport = document.querySelector<HTMLElement>('#viewport')!
    const bounds = viewport.getBoundingClientRect()
    if (picture === 'panel') rect = new DOMRect(0, 0, innerWidth, innerHeight)
    const validSelection = (box: DOMRect): boolean => {
      const right = bounds.left + viewport.clientWidth, bottom = bounds.top + viewport.clientHeight
      if (box.width < 2 || box.height < 2 || box.left < Math.max(bounds.left, 0) || box.top < Math.max(bounds.top, 0) ||
          box.right > Math.min(right, innerWidth) || box.bottom > Math.min(bottom, innerHeight)) return false
      for (const x of [box.left + 1, (box.left + box.right) / 2, box.right - 1]) {
        for (const y of [box.top + 1, (box.top + box.bottom) / 2, box.bottom - 1]) {
          const element = document.elementFromPoint(x, y)
          if (!this.main.contains(element) || element?.closest('th') !== null) return false
        }
      }
      return true
    }
    const layout = picture !== undefined && rect !== undefined && (picture === 'panel' || validSelection(rect))
      ? { revision: this.layoutRevision, viewportWidth: innerWidth, viewportHeight: innerHeight,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
      : undefined
    return { viewId, version, anchor, excerpt: text, ...(normalized && { region: normalized }), ...(picture && { picture }), ...(layout && { layout }) }
  }

  async revealReference(anchor: string, quote: string, region?: ReferenceRegion): Promise<'exact' | 'page'> {
    const model = this.model
    if (model === undefined) throw new Error('原视图不可用')
    const blocks = selectDocumentBlocks(model, anchor)
    const state = this.state
    if (region !== undefined) {
      if (region.surface !== anchor) throw new Error('原区域无法定位')
      // 区域来自保真表面。确保重绘后依旧使用同一页的表面。
      this.faithful = true
    }
    if (blocks.length === 0 && !model.pages.some(page => anchor === `page:${page.number}` || anchor === `slide:${page.number}`) &&
      !model.sheets.some(sheet => anchor === sheetAnchor(sheet.name))) throw new Error('原位置不可用')
    await this.reveal(anchor, quote === '' || model.format === 'xlsx' ? undefined : quote)
    if (state !== this.state) throw new Error('原件已更新')
    if (region !== undefined) {
      const surface = this.main.querySelector<HTMLElement>('.page-surface')
      if (surface?.dataset.surface !== region.surface) throw new Error('原区域无法定位')
      const box = document.createElement('div')
      box.className = 'region-box'
      box.style.cssText = `left:${region.x * 100}%;top:${region.y * 100}%;width:${region.width * 100}%;height:${region.height * 100}%`
      surface.append(box)
      box.scrollIntoView({ block: 'center', inline: 'nearest' })
      return 'exact'
    }
    if (!quote) return 'page'
    if (model.format === 'xlsx') {
      const value = blocks.map(block => `${block.anchor}\t${block.text}${block.formula === undefined ? '' : ` (=${block.formula})`}`).join('\n')
      const selected = new Set([...this.main.querySelectorAll<HTMLElement>('td.selected')].map(cell => cell.dataset.anchor))
      if (value === quote && blocks.length > 0 && blocks.every(block => selected.has(block.anchor))) return 'exact'
    } else if (this.main.querySelector('mark') !== null) return 'exact'
    return 'page'
  }
  async reveal(anchor?: string, quote?: string): Promise<void> {
    const model = this.model
    if (model === undefined)
      return
    const blocks = selectDocumentBlocks(model, anchor)
    if (model.format === 'xlsx') {
      const wholeSheet = model.sheets.find(sheet => sheet.name === anchor || sheetAnchor(sheet.name) === anchor)
      const bang = wholeSheet === undefined ? anchor?.lastIndexOf('!') ?? -1 : -1
      const sheetName = wholeSheet?.name ?? (bang >= 0 ? anchor!.slice(0, bang).replace(/^'(.*)'$/, '$1').replaceAll("''", "'") : blocks[0]?.sheet)
      const sheet = model.sheets.findIndex(sheet => sheet.name === sheetName)
      if (sheet >= 0)
        this.page = sheet
      const start = bang >= 0 ? cellPosition(anchor!.slice(bang + 1).split(':')[0]) : undefined
      this.rowStart = Math.floor(((start?.row ?? 1) - 1) / 100) * 100 + 1
      this.columnStart = Math.floor(((start?.column ?? 1) - 1) / 40) * 40 + 1
    }
    else if (model.format !== 'docx')
      this.page = Math.max(0, (blocks[0]?.page ?? (Number(/\d+/.exec(anchor ?? '')?.[0]) || 1)) - 1)
    const drawing = this.draw()
    const generation = this.generation
    await drawing
    if (generation !== this.generation) throw new Error('定位期间视图已变化')
    const targets = new Set(blocks.map(block => block.anchor))
    const elements = [...this.main.querySelectorAll<HTMLElement>('[data-anchor]')].filter(element => targets.has(element.dataset.anchor!))
    if (quote === undefined)
      for (const element of elements)
        element.classList.add('selected')
    else {
      // 跨 PDF 文本项也按精确字符串匹配；不以宽松搜索结果冒充 quote。
      const full = elements.map(element => element.textContent).join('')
      const firstMatch = full.indexOf(quote)
      const index = firstMatch >= 0 && full.indexOf(quote, firstMatch + 1) < 0 ? firstMatch : -1
      let offset = 0
      for (const element of elements) {
        const value = element.textContent, start = Math.max(0, index - offset), end = Math.min(value.length, index + quote.length - offset)
        if (index >= 0 && end > start) {
          const mark = document.createElement('mark')
          mark.textContent = value.slice(start, end)
          element.replaceChildren(document.createTextNode(value.slice(0, start)), mark, document.createTextNode(value.slice(end)))
        }
        offset += value.length
      }
    }
    const first = this.main.querySelector('mark,.selected') ?? indexed(elements, 0)
    first?.scrollIntoView({ block: 'center', inline: 'nearest' })
    this.selected = { anchor: anchor ?? this.currentAnchor(), text: quote ?? blocks.map(block => block.text).join('\n') }
    this.changed(this.selected)
  }
  search(query: string): Array<{
    anchor: string
    text: string
  }> {
    if (this.model === undefined || query === '')
      return []
    const needle = normalizeDocumentText(query)
    return this.model.blocks.filter(block => normalizeDocumentText(block.text).includes(needle)).slice(0, 100).map(block => ({ anchor: block.anchor, text: block.text }))
  }
}
