/** 可复用文件类型图形表：扩展名优先、mime 兜底；OFD 用自绘同族字形。
 *  附件卡、附件预览工具行等紧凑面共用本件，不再各自维护一张表。 */
import { describe, expect, it } from 'vitest'
import { IconFile } from '@tabler/icons-react'
import { FileTypeOfdIcon, fileTypeLabel, fileTypeVisual } from '@/components/FileTypeVisual'

describe('文件类型图形表', () => {
  it('扩展名优先，mime 兜底，未知回退通用文件', () => {
    expect(fileTypeVisual('报告.pdf').tone).toBe('text-red-500')
    expect(fileTypeVisual('无扩展名', 'video/mp4').tone).toBe('text-pink-500')
    expect(fileTypeVisual('数据.unknown-extension')).toEqual({ Icon: IconFile, tone: 'text-muted-foreground' })
    expect(fileTypeVisual('无扩展名').tone).toBe('text-muted-foreground')
  })

  it('OFD 映射到自绘字形（Tabler 无此字形）', () => {
    expect(fileTypeVisual('发票.ofd', 'application/octet-stream')).toEqual({ Icon: FileTypeOfdIcon, tone: 'text-rose-500' })
  })

  it('认不出类型时给扩展名文字兜底，已知类型与无扩展名不给', () => {
    expect(fileTypeLabel('扫描件.EPUB')).toBe('EPUB')
    expect(fileTypeLabel('发票.ofd')).toBeUndefined()
    expect(fileTypeLabel('说明.txt')).toBeUndefined()
    expect(fileTypeLabel('无扩展名')).toBeUndefined()
    expect(fileTypeLabel('文件.weird', 'application/pdf')).toBeUndefined()
  })
})
