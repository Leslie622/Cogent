declare module '@mixmark-io/domino' {
  export interface DominoNode {
    readonly nodeType: number
    readonly nodeName: string
    readonly textContent: string | null
    readonly childNodes: ArrayLike<DominoNode>
    readonly parentNode: DominoNode | null
    readonly parentElement: DominoNode | null
    readonly cells?: ArrayLike<DominoNode>
    readonly rows?: ArrayLike<DominoNode>
    readonly style?: { readonly textAlign?: string }
    hasAttribute(name: string): boolean
    getAttribute(name: string): string | null
    removeChild(child: DominoNode): DominoNode
    querySelector(selectors: string): DominoNode | null
    querySelectorAll(selectors: string): ArrayLike<DominoNode>
  }

  export interface DominoDocument {
    readonly title: string
    readonly documentElement: DominoNode | null
    readonly body: DominoNode | null
    querySelector(selectors: string): DominoNode | null
  }

  export function createDocument(html?: string, force?: boolean): DominoDocument
}
