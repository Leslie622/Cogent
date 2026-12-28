/** ComposerLexicalEditor 的键盘输入、候选浮层和引用交互回归。 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  UNDO_COMMAND
} from 'lexical'
import { ComposerLexicalEditor } from '@/features/home/composer/ComposerLexicalEditor'
import { ENTITY_SENTINEL, type ComposerEntity } from '@/lib/composer/types'

const engineRequest = vi.fn<(method: string, params: unknown) => Promise<unknown>>()

const previousCogent = window.cogent
vi.stubGlobal('cogent', {
  ...previousCogent,
  engineRequest: engineRequest.mockImplementation((method) =>
    Promise.resolve(method === 'skills.list' ? { skills: [] } : method === 'mcp.prompts.list' ? { prompts: [] } : method === 'mcp.resources.list' ? { resources: [], resourceTemplates: [] } : [])
  ),
  onEngineEvent: () => () => {}
})

// jsdom 的 Range 没有布局方法，Lexical 提交选区更新时会调用，补零矩形。
const rect = { bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) }
Range.prototype.getBoundingClientRect = () => rect
Range.prototype.getClientRects = () =>
  ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] })

// jsdom 没有 matchMedia / Element.scrollTo；面板键盘导航滚动用到，空转即可
vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }))
Element.prototype.scrollTo = () => {}

interface Props {
  text?: string
  entities?: ComposerEntity[]
  onChange?: (text: string, entities: ComposerEntity[]) => void
  onSend?: () => void
}

const mount = async (props: Props = {}): Promise<HTMLElement> => {
  const { container } = render(
    <ComposerLexicalEditor
      draftId="draft-1"
      text={props.text ?? ''}
      entities={props.entities ?? []}
      disabled={false}
      sendShortcut="enter"
      commandContext={{
        isExistingSession: false,
        hasMessages: false,
        running: false,
        compacting: false,
        truncated: false,
        hasWorkspace: false
      }}
      onChange={props.onChange ?? (() => {})}
      onSend={props.onSend ?? (() => {})}
      onExecuteAction={() => {}}
      onPasteFiles={() => {}}
      onPasteError={() => {}}
    />
  )
  // 冲刷水合提交，避免它与首次输入合并成一次 cogent-hydrate 提交
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container.querySelector('[contenteditable]') as HTMLElement
}

type LexicalEditorish = {
  update: (fn: () => void, opts?: Record<string, unknown>) => void
  dispatchCommand: (command: unknown, payload: unknown) => boolean
}

const editorOf = (el: HTMLElement): LexicalEditorish => {
  const editor = (el as HTMLElement & { __lexicalEditor?: LexicalEditorish }).__lexicalEditor
  if (editor === undefined) throw new Error('lexical editor not attached')
  return editor
}

/** 直接把文本写入编辑器并把光标放到末尾（等价于用户逐字输入后的状态）。 */
const typeInto = (el: HTMLElement, text: string): void => {
  act(() => {
    editorOf(el).update(() => {
      const root = $getRoot()
      root.clear()
      const paragraph = $createParagraphNode()
      paragraph.append($createTextNode(text))
      root.append(paragraph)
      const selection = $getSelection()
      const last = paragraph.getLastChild()
      if ($isRangeSelection(selection) && $isTextNode(last)) {
        const offset = last.getTextContentSize()
        selection.setTextNodeRange(last, offset, last, offset)
      } else {
        paragraph.selectEnd()
      }
    })
  })
}

const panel = (): HTMLElement | null => document.querySelector('[data-composer-suggestion-panel]')
const pressEscape = (el: HTMLElement): void => {
  act(() => { fireEvent.keyDown(el, { key: 'Escape', bubbles: true, cancelable: true }) })
}

it('Enter 在引用按钮上打开预览，在输入框内仍可发送', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  const editor = await mount({ text: ENTITY_SENTINEL, onSend: send, entities: [{
    kind: 'workspace-reference', id: 'contract', reference: {
      refId: 'contract', label: '采购说明', excerpt: '到货后付款', capturedAt: 1,
      source: { kind: 'office', tabId: 'purchase', viewId: 'document', version: 'v1', anchor: 'page:1' }
    }
  }] })
  const reference = screen.getByRole('button', { name: '采购说明 · page:1' })
  act(() => reference.focus())
  await user.keyboard('{Enter}')
  expect(send).not.toHaveBeenCalled()
  expect(reference).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('到货后付款')).toBeVisible()
  await user.keyboard('{Escape}')
  act(() => editor.focus())
  await user.keyboard('{Enter}')
  expect(send).toHaveBeenCalledOnce()
})

it('跨过插入时的空格移动相邻引用，完整保留后者的说明', async () => {
  const entities: ComposerEntity[] = ['先到货', '后验收'].map((label, index) => ({
    kind: 'workspace-reference', id: `ref-${index}`, reference: {
      refId: `ref-${index}`, label, excerpt: label, capturedAt: 1, note: `说明 ${index}`,
      source: { kind: 'office', tabId: 'purchase', viewId: 'document', version: 'v1', anchor: 'page:1' }
    }
  }))
  const onChange = vi.fn<(text: string, entities: ComposerEntity[]) => void>()
  await mount({ text: `${ENTITY_SENTINEL} ${ENTITY_SENTINEL} `, entities, onChange })
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '后验收 · page:1' }))
  await user.click(screen.getByRole('button', { name: '前移' }))
  expect(onChange.mock.lastCall?.[1]).toEqual([entities[1], entities[0]])
  // 节点移动可能关闭浮层，通过同一个引用按钮再次打开。
  const reference = screen.getByRole('button', { name: '后验收 · page:1' })
  if (reference.getAttribute('aria-expanded') !== 'true') await user.click(reference)
  await user.click(screen.getByRole('button', { name: '后移' }))
  expect(onChange.mock.lastCall?.[1]).toEqual(entities)
})

describe('composer 触发浮层 ESC 后再唤起', () => {
  it('ESC 关闭后清空输入重新输入 / 能再次唤出浮层', async () => {
    const el = await mount()
    el.focus()
    typeInto(el, '/')
    // 初始唤出
    await act(async () => { await Promise.resolve() })
    expect(panel()).not.toBeNull()

    pressEscape(el)
    await act(async () => { await Promise.resolve() })
    expect(panel()).toBeNull()

    // 模拟用户全选删除后重新输入（选中范围删除走 selection 非折叠分支）
    typeInto(el, '')
    typeInto(el, '/')
    await act(async () => { await Promise.resolve() })
    expect(panel()).not.toBeNull()
  })

  it('ESC 关闭后失焦再聚焦，重新输入 / 能再次唤出浮层', async () => {
    const el = await mount()
    el.focus()
    typeInto(el, '/')
    await act(async () => { await Promise.resolve() })
    expect(panel()).not.toBeNull()

    pressEscape(el)
    await act(async () => { await Promise.resolve() })
    expect(panel()).toBeNull()

    // 点击别处（失焦收起）再点回来，重新输入 /
    act(() => { fireEvent.blur(el) })
    el.focus()
    typeInto(el, '/')
    await act(async () => { await Promise.resolve() })
    expect(panel()).not.toBeNull()
  })

  it('ESC 关闭后继续输入查询词能再次唤出浮层', async () => {
    const el = await mount()
    el.focus()
    typeInto(el, '/')
    await act(async () => { await Promise.resolve() })
    expect(panel()).not.toBeNull()

    pressEscape(el)
    await act(async () => { await Promise.resolve() })
    expect(panel()).toBeNull()

    typeInto(el, '/se')
    await act(async () => { await Promise.resolve() })
    expect(panel()).not.toBeNull()
  })
})

describe('composer 的 /agent: 点名（子会话座）', () => {
  it('输入 / 列出已启用的子智能体类型；选中后插入 /agent:<名> 纯文本并收起浮层', async () => {
    // 回归：候选面板的分组表曾缺「子智能体」，真实清单一到就按组归并崩溃；此前用例都把清单桩成空
    const previous = engineRequest.getMockImplementation()
    engineRequest.mockImplementation((method) => Promise.resolve(
      method === 'agents.list'
        ? { agents: [
            { name: 'reviewer', description: '审查改动', source: 'builtin', enabled: true },
            { name: 'off', description: '已禁用的类型', source: 'user', enabled: false }
          ], errors: [] }
        : method === 'skills.list' ? { skills: [] }
          : method === 'mcp.prompts.list' ? { prompts: [] }
            : method === 'mcp.resources.list' ? { resources: [], resourceTemplates: [] } : []))
    try {
      const changes: string[] = []
      const el = await mount({ onChange: (text) => { changes.push(text) } })
      el.focus()
      typeInto(el, '/')
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
      const headers = Array.from(document.querySelectorAll('[data-composer-group-header]')).map((node) => node.textContent)
      expect(headers).toContain('子智能体')
      expect(document.querySelector('[data-suggestion-item="agent:reviewer"]')).not.toBeNull()
      expect(document.querySelector('[data-suggestion-item="agent:off"]')).toBeNull()

      fireEvent.mouseDown(document.querySelector('[data-suggestion-item="agent:reviewer"]')!)
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
      // 纯文本前缀（Host 受理时展开成回合指令），不是实体；尾随空格让浮层不再被同一处触发
      expect(el.textContent).toBe('/agent:reviewer ')
      expect(panel()).toBeNull()
      expect(changes.at(-1)).toBe('/agent:reviewer ')
    } finally {
      engineRequest.mockImplementation(previous!)
    }
  })
})

it('切换 draftId 时清空 Lexical 撤销栈，Ctrl+Z 不会把会话 A 的草稿带入会话 B', async () => {
  const sharedProps = {
    disabled: false,
    sendShortcut: 'enter' as const,
    commandContext: {
      isExistingSession: false,
      hasMessages: false,
      running: false,
      compacting: false,
      truncated: false,
      hasWorkspace: false
    },
    onChange: () => {},
    onSend: () => {},
    onExecuteAction: () => {},
    onPasteFiles: () => {},
    onPasteError: () => {}
  }
  const view = render(<ComposerLexicalEditor {...sharedProps} draftId="draft-a" text="" entities={[]} />)
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const el = view.container.querySelector('[contenteditable]') as HTMLElement
  typeInto(el, '会话A秘密草稿')
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(el.textContent).toBe('会话A秘密草稿')

  view.rerender(<ComposerLexicalEditor {...sharedProps} draftId="draft-b" text="会话B草稿" entities={[]} />)
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(el.textContent).toBe('会话B草稿')

  act(() => { editorOf(el).dispatchCommand(UNDO_COMMAND, undefined) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(el.textContent).toBe('会话B草稿')
})
