/** 真构建产物：生产压缩必须保留第三方内嵌许可，独立许可文件不能替代这些声明。 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const assets = join('out', 'renderer', 'assets')
function script(prefix: string): string {
  const file = readdirSync(assets).find(name => name.startsWith(prefix) && name.endsWith('.js'))
  if (file === undefined) throw new Error(`缺少生产 renderer 入口：${prefix}`)
  return readFileSync(join(assets, file), 'utf8')
}

it('主入口、React共享模块与Office入口保留原有legal注释', () => {
  // 检查实际输出中的注释边界，运行时代码里的同名字符串不能代替版权声明。
  const comments = (source: string): string => [...source.matchAll(/\/\*[\s\S]*?\*\//g)].map(match => match[0]).join('\n')
  expect(comments(script('index-'))).toContain('@license lucide-react')
  const react = comments(script('globals-'))
  expect(react).toContain('@license React')
  expect(react).toContain('Copyright (c) Meta Platforms, Inc. and affiliates.')
  const office = comments(script('office-preview-'))
  expect(office).toContain('JSZip v')
  expect(office).toContain('Dual licenced under the MIT license or GPLv3')
  expect(office).toContain('docx-preview <https://github.com/VolodymyrBaydalka/docxjs>')
  expect(office).toContain('Released under Apache License 2.0')
})

it('内联的上游静态图标清单与SVG携带完整MIT许可正文', () => {
  const license = readFileSync(join('out', 'renderer', 'licenses', 'material-icon-theme', 'LICENSE'), 'utf8')
  expect(license.replaceAll('\r\n', '\n'))
    .toBe(readFileSync(join('node_modules', 'material-icon-theme', 'LICENSE'), 'utf8').replaceAll('\r\n', '\n'))
})
