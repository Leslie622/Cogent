/**
 * IM3 页面缩略图预览墙回归：
 * - StrictMode 双跑进入打开态不卡死首次拉取；
 * - 面板在 list() 在途期间收起后，迟到回包被代数守卫丢弃，绝不泄漏 Blob ObjectURL；
 * - 正常展示并在卸载时回收全部 ObjectURL。
 */
import { StrictMode } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Im3PagesPopover } from '@/features/home/Im3PagesPopover'
import { resetIm3PreviewSyncForTest, useIm3PreviewStore } from '@/stores/im3-preview'
import type { BrowserSettingsSnapshot, Im3PagesListResult } from '@shared/ipc'

const ENABLED_SETTINGS: BrowserSettingsSnapshot = {
  aiControlEnabled: true,
  im3BrowserEnabled: true,
  im3PreviewButtonEnabled: true,
  defaultOpenBrowser: 'builtin' as const,
  isIm3Plugin: true
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('Im3PagesPopover 生命周期与 ObjectURL 回收', () => {
  const createdUrls: string[] = []
  const revokedUrls: string[] = []

  beforeEach(() => {
    createdUrls.length = 0
    revokedUrls.length = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:im3-test-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revokedUrls.push(url)
    })
    resetIm3PreviewSyncForTest()
  })

  afterEach(() => {
    resetIm3PreviewSyncForTest()
    vi.restoreAllMocks()
  })

  it('StrictMode 打开即拉取并在卸载时全部回收 ObjectURL', async () => {
    const list = vi.fn<() => Promise<Im3PagesListResult>>(() => Promise.resolve({
      allowed: true,
      items: [{
        page: 'page:aaaaaaaaaaaa',
        title: 'index.html',
        url: 'file:///D:/im3/app/main/index.html',
        container: 'main',
        state: 'visible',
        busy: false,
        capturedAt: Date.now(),
        jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
      }]
    }))
    vi.stubGlobal('cogent', {
      browserSettings: {
        get: vi.fn(() => Promise.resolve(ENABLED_SETTINGS)),
        set: vi.fn(() => Promise.resolve(ENABLED_SETTINGS)),
        onChanged: vi.fn(() => () => {})
      },
      im3Pages: {
        list,
        present: vi.fn(() => Promise.resolve({ displayed: true }))
      }
    })
    useIm3PreviewStore.setState({ settings: ENABLED_SETTINGS, open: true })

    const { unmount } = render(
      <StrictMode>
        <Im3PagesPopover />
      </StrictMode>
    )

    await waitFor(() => {
      expect(screen.getByText('IM3 主窗口')).toBeTruthy()
    })
    expect(createdUrls.length).toBeGreaterThan(0)
    unmount()
    expect(revokedUrls).toEqual(createdUrls)
  })

  it('面板在 list() 在途期间关闭后，迟到回包被丢弃且零 ObjectURL 泄漏', async () => {
    const inflight = deferred<Im3PagesListResult>()
    vi.stubGlobal('cogent', {
      browserSettings: {
        get: vi.fn(() => Promise.resolve(ENABLED_SETTINGS)),
        set: vi.fn(() => Promise.resolve(ENABLED_SETTINGS)),
        onChanged: vi.fn(() => () => {})
      },
      im3Pages: {
        list: vi.fn(() => inflight.promise),
        present: vi.fn(() => Promise.resolve({ displayed: true }))
      }
    })
    useIm3PreviewStore.setState({ settings: ENABLED_SETTINGS, open: true })

    render(<Im3PagesPopover />)
    act(() => {
      useIm3PreviewStore.getState().setOpen(false)
    })

    await act(async () => {
      inflight.resolve({
        allowed: true,
        items: [{
          page: 'page:bbbbbbbbbbbb',
          title: '报销单',
          url: 'http://127.0.0.1:9081/reimburse?id=BX-102',
          container: 'main',
          state: 'visible',
          busy: false,
          capturedAt: Date.now(),
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
        }]
      })
      await Promise.resolve()
    })

    expect(createdUrls).toEqual([])
    expect(screen.queryByText('报销单')).toBeNull()
  })
})
