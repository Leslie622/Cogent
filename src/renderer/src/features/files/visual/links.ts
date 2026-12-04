/** 文档作者控制href；应用协议和脚本不得跨进文件查看器的可信页面。 */
export type DocumentLinkRoot = HTMLElement | ShadowRoot
export function documentUrl(value: string): string | null {
  if (/[\u0000-\u0020\u007f]/.test(value)) return null
  try {
    const url = new URL(value.startsWith('//') ? 'https:' + value : value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}

/** 监听必须挂在包含链接的那棵树上：Shadow DOM 内的点击从树外看会被重定向到宿主，拿不到真正的 `<a>`。 */
export function installDocumentLinks(root: DocumentLinkRoot, open: (url: string) => void): () => void {
  const click = (event: Event) => {
    // ShadowRoot 的 addEventListener 不带 HTMLElementEventMap，这里自行收窄到鼠标事件。
    if (!(event instanceof MouseEvent)) return
    if (event.type === 'auxclick' && event.button !== 1) return
    if (!(event.target instanceof Element)) return
    const anchor = event.target.closest('a')
    if (anchor === null || !root.contains(anchor)) return
    const href = anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href') ?? ''
    event.preventDefault()
    event.stopPropagation()
    if (href.startsWith('#')) {
      let id: string
      try { id = decodeURIComponent(href.slice(1)) } catch { return }
      root.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"],[name="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' })
      return
    }
    const url = documentUrl(href)
    if (url !== null) open(url)
  }
  root.addEventListener('click', click, true)
  root.addEventListener('auxclick', click, true)
  return () => { root.removeEventListener('click', click, true); root.removeEventListener('auxclick', click, true) }
}
