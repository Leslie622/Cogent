/** 仅承载单个文件查看器的阅读视图状态；无工作区/IPC 依赖，供主窗与 opaque Office 沙箱共用。 */
import { create } from 'zustand'
import { indexed } from '@shared/indexed'

export interface FileViewState {
  searchQuery?: { search: string; caseSensitive: boolean; regexp: boolean; wholeWord: boolean }
  scrollTop?: number; scrollLeft?: number; selection?: { anchor: number; head: number }
  renderScrollTop?: number; renderScrollLeft?: number
  markdownMode?: string; docxMode?: 'pdf' | 'web'; zoom?: number | null; page?: number
  sheet?: string; range?: string; cursors?: number[]; mediaTime?: number
}

interface FileViewStore {
  views: Record<string, FileViewState>
  generations: Record<string, number>
  setView: (tabId: string, patch: FileViewState, expectedGeneration?: number) => void
}

export const useFileViewStateStore = create<FileViewStore>((set, get) => ({
  views: {},
  generations: {},
  setView: (id, patch, expectedGeneration) => {
    if (expectedGeneration !== undefined && indexed(get().generations, id) !== expectedGeneration) return
    set(s => {
      const previous = indexed(s.views, id) ?? {}
      if (Object.entries(patch).every(([key, value]) => JSON.stringify(indexed(previous, key as keyof FileViewState)) === JSON.stringify(value))) return s
      return { views: { ...s.views, [id]: { ...previous, ...patch } } }
    })
  }
}))
