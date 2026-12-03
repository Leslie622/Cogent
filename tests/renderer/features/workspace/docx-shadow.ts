/** DOCX 正文与样式渲染进 open Shadow DOM；查询须绑定到该树，`screen`/容器查询看不进影子树。 */
import { screen, waitFor, within } from '@testing-library/react'

function shadowRootOf(container: HTMLElement): ShadowRoot {
  const host = container.querySelector('[data-docx-document]')
  if (host === null || host.shadowRoot === null) throw new Error('DOCX 尚未挂载 Shadow DOM 根')
  return host.shadowRoot
}

/** 与 `screen` 同一套已解析的查询签名（直接用 `BoundFunctions<Queries>` 会把 get/query/find 混成联合类型）。 */
export type DocxQueries = typeof screen

export interface DocxTree { root: ShadowRoot; doc: DocxQueries }

/** 解析是异步的：等到影子树挂载后再绑定查询。 */
export async function findDocxTree(container: HTMLElement): Promise<DocxTree> {
  let root!: ShadowRoot
  await waitFor(() => { root = shadowRootOf(container) })
  return { root, doc: within(root as unknown as HTMLElement) as DocxQueries }
}

/** 已确认挂载后的同步查询绑定。 */
export function docxQueries(container: HTMLElement): DocxQueries {
  return within(shadowRootOf(container) as unknown as HTMLElement) as DocxQueries
}
