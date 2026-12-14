/** 名称匹配与实际资源表：区分类型、完整文件名优先、长扩展名及主题变体。 */
import { describe, expect, it } from 'vitest'
import { generateManifest } from 'material-icon-theme'
import materialIcons from 'material-icon-theme/dist/material-icons.json'
import { getFileIcon } from '@/lib/file-icons'

describe('Material 文件图标', () => {
  const manifest = generateManifest()

  it('上游预生成清单与默认生成器的全部消费字段等价', () => {
    for (const field of ['file', 'fileNames', 'fileExtensions', 'light', 'iconDefinitions'] as const) {
      expect(materialIcons[field], field).toEqual(manifest[field])
    }
  })

  it.each([
    ['报告 A #%.txt', 'document'],
    ['数据.CSV', 'table'],
    ['说明.md', 'markdown'],
    ['README.md', 'readme'],
    ['package.json', 'nodejs'],
    ['tsconfig.json', 'tsconfig'],
    ['Dockerfile', 'docker'],
    ['C:\\项目\\文件夹\\类型.d.ts', 'typescript-def'],
    ['/work/src/app.tsx', 'react_ts'],
    ['合同.docx', 'word'],
    ['报告.pdf', 'pdf'],
    ['表格.xlsx', 'table'],
    ['演示.pptx', 'powerpoint'],
    ['照片.png', 'image'],
    ['归档.zip', 'zip'],
    ['无扩展名', 'file'],
    ['数据.unknown-extension', 'file']
  ])('%s 匹配 %s', (path, icon) => {
    expect(getFileIcon(path).name).toBe(icon)
  })
  it('浅色专用资源与深色资源分别保留', () => {
    const icon = getFileIcon('配置.toml')
    expect(icon.src).toContain('/toml.svg')
    expect(icon.lightSrc).toContain('/toml_light.svg')
  })
  it('整套关联保留默认生成器的匹配结果及具体深浅资源', () => {
    const expectedNames = new Map(Object.entries(manifest.fileNames!))
    const expectedExtensions = new Map(Object.entries(manifest.fileExtensions!))
    const expectedLightNames = new Map(Object.entries(manifest.light!.fileNames!))
    const expectedLightExtensions = new Map(Object.entries(manifest.light!.fileExtensions!))
    for (const path of [...Object.keys(manifest.fileNames!), ...Object.keys(manifest.fileExtensions!).map((extension) => `文件.${extension}`)]) {
      // 参考原匹配语义：按 basename 小写匹配，完整名称优先，再从最长扩展名逐项寻找。
      const file = path.split('/').at(-1)!.toLowerCase()
      const parts = file.split('.').slice(1)
      const extension = parts.map((_, index) => parts.slice(index).join('.'))
        .find((candidate) => expectedExtensions.has(candidate))
      const exactName = expectedNames.get(file)
      const expectedName = exactName ?? (extension === undefined ? manifest.file! : expectedExtensions.get(extension)!)
      const expectedLight = (exactName === undefined
        ? (extension === undefined ? undefined : expectedLightExtensions.get(extension))
        : expectedLightNames.get(file)) ?? expectedName
      const icon = getFileIcon(path)
      expect(icon.name, path).toBe(expectedName)
      const darkFile = manifest.iconDefinitions![expectedName].iconPath.split('/').at(-1)!
      const lightFile = manifest.iconDefinitions![expectedLight].iconPath.split('/').at(-1)!
      expect(icon.src, path).toContain(`/${darkFile}`)
      expect(icon.lightSrc, path).toContain(`/${lightFile}`)
    }
  })
})
