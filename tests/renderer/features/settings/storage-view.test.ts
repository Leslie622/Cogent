/**
 * storage-view 纯函数单测：钉字节格式化口径（1024 进制、一位小数去尾零）、
 * 顶层条目 → 展示分类的归类表（敏感配置只进「其他」）、图例聚合
 * （0 字节类不进、降序、other 固定置尾、平字节稳定）、明细逐类出数。
 * UI 呈现在 StorageSection，这里只钉数据形状契约。
 */
import { describe, expect, it } from 'vitest'
import {
  buildDetail,
  buildLegend,
  categorizeEntry,
  formatBytes,
  STORAGE_CATEGORIES,
} from '@/features/settings/storage/storage-view'
import type { StorageUsageEntry } from '@/env.d'

const KB = 1024
const MB = 1024 * 1024
const GB = 1024 * 1024 * 1024

const entry = (name: string, bytes: number, dir = true): StorageUsageEntry => ({ name, dir, bytes })

const mixedEntries = (): StorageUsageEntry[] => [
  entry('sessions', 100),
  entry('attachments', 50),
  entry('workspace', 20),
  entry('outputs', 10),
  entry('search', 80),
  entry('usage', 5),
  entry('inspect', 500),
  entry('pi', 200),
  entry('plugins', 30),
  entry('settings.json', 10, false),
  entry('credentials.json', 7, false),
  entry('approvals.json', 3, false),
  entry('projects', 2),
  entry('file-roots', 1),
  entry('tmp', 2),
  entry('unknown-dir', 2),
]

describe('formatBytes', () => {
  it('零与字节档', () => {
    expect(formatBytes(0)).toBe('0 字节')
    expect(formatBytes(512)).toBe('512 B')
  })

  it('一位小数去尾零（参考稿口径：745.4 MB 与 1 GB 并存）', () => {
    expect(formatBytes(KB)).toBe('1 KB')
    expect(formatBytes(1.5 * KB)).toBe('1.5 KB')
    expect(formatBytes(305.2 * MB)).toBe('305.2 MB')
    expect(formatBytes(2 * GB)).toBe('2 GB')
  })

  it('封顶 TB 不越界', () => {
    expect(formatBytes(3 * 1024 ** 4)).toBe('3 TB')
  })
})

describe('categorizeEntry', () => {
  it('用户数据目录整名归类', () => {
    expect(categorizeEntry('sessions')).toBe('sessions')
    expect(categorizeEntry('attachments')).toBe('attachments')
    expect(categorizeEntry('workspace')).toBe('workspace')
    expect(categorizeEntry('drafts')).toBe('workspace')
    expect(categorizeEntry('outputs')).toBe('workspace')
    expect(categorizeEntry('changes')).toBe('workspace')
    expect(categorizeEntry('search')).toBe('search')
    expect(categorizeEntry('usage')).toBe('search')
    expect(categorizeEntry('inspect')).toBe('inspect')
    expect(categorizeEntry('pi')).toBe('engine')
    expect(categorizeEntry('plugins')).toBe('plugins')
  })

  it('敏感配置、项目路径与未识别条目都归 other', () => {
    expect(categorizeEntry('settings.json')).toBe('other')
    expect(categorizeEntry('credentials.json')).toBe('other')
    expect(categorizeEntry('custom-providers.json')).toBe('other')
    expect(categorizeEntry('approvals.json')).toBe('other')
    expect(categorizeEntry('mcp-access.json')).toBe('other')
    expect(categorizeEntry('projects')).toBe('other')
    expect(categorizeEntry('file-roots')).toBe('other')
    expect(categorizeEntry('tmp')).toBe('other')
    expect(categorizeEntry('unknown-dir')).toBe('other')
  })
})

describe('buildLegend', () => {
  it('按分类聚合、降序；0 字节类不进图例；other 固定置尾', () => {
    const legend = buildLegend(mixedEntries())
    expect(legend.map((item) => item.id)).toEqual([
      'inspect',
      'engine',
      'sessions',
      'search',
      'attachments',
      'workspace',
      'plugins',
      'other',
    ])
    expect(legend.map((item) => item.bytes)).toEqual([500, 200, 100, 85, 50, 30, 30, 27])
    expect(legend.every((item) => STORAGE_CATEGORIES[item.id].label === item.label)).toBe(true)
    expect(legend.at(-1)?.id).toBe('other')
  })

  it('other 即使最大也置尾', () => {
    const legend = buildLegend([entry('sessions', 100), entry('settings.json', 900, false)])
    expect(legend.map((item) => item.id)).toEqual(['sessions', 'other'])
  })

  it('空快照（首启 0 字节）出空图例，不画空段', () => {
    expect(buildLegend([])).toEqual([])
  })
})

describe('buildDetail 明细逐类出数', () => {
  it('与图例同分类同顺序，敏感配置只在 other 聚合', () => {
    const rows = buildDetail(mixedEntries())
    expect(rows.map((row) => row.id)).toEqual([
      'inspect',
      'engine',
      'sessions',
      'search',
      'attachments',
      'workspace',
      'plugins',
      'other',
    ])
    expect(rows.at(-1)).toEqual({
      id: 'other',
      label: '其他',
      hint: STORAGE_CATEGORIES.other.hint,
      bytes: 27,
    })
    expect(rows.some((row) => row.label.includes('凭据'))).toBe(false)
  })

  it('0 字节档不进：空快照出空明细，只含 0 字节类时也出空', () => {
    expect(buildDetail([])).toEqual([])
    expect(buildDetail([entry('sessions', 0), entry('inspect', 0)])).toEqual([])
  })
})
