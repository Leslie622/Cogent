/** 发行物源码闭包按实际组件验收，缺包与伪造的“完整”声明不能放行；归档落盘由 source-manifest 测试另行覆盖。 */
import { describe, expect, it } from 'vitest'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

interface SourceModule {
  packageVersions(text: string): Array<{ name: string; version: string }>
  sourceClosureProblems(manifestPackages: unknown, packages: Array<{ name: string; version: string }>): string[]
}
const source = await import(pathToFileURL(resolve('scripts/toolchain/source-manifest.mjs')).href) as SourceModule

describe('Shell corresponding sources', () => {
  it('不能靠仅有 URL 或空 sources 的登记冒充源码归档齐备', () => {
    const packages = [{ name: 'bash', version: '5.3-1' }, { name: 'sed', version: '4.10-1' }]
    const manifest = [{ name: 'bash', version: '5.3-1', url: 'https://example.org/source', sources: [] }]
    expect(source.sourceClosureProblems(manifest, packages)).toEqual(['缺少锁定对应源码：bash 5.3-1', '未登记源码来源：sed 4.10-1'])
  })

  it('只接受当前组件版本、带合法摘要的 upstream/recipe/patch 全部登记', () => {
    const packages = [{ name: 'bash', version: '5.3-1' }]
    const item = { ...packages[0], sources: [{ role: 'upstream', archive: 'bash.src.tar.gz', sha256: 'a'.repeat(64) }] }
    expect(source.sourceClosureProblems([item], packages)).toEqual([])
    expect(source.sourceClosureProblems([{ ...item, sources: [{ role: 'upstream', archive: 'bash.src.tar.gz', sha256: 'short' }] }], packages))
      .toEqual(['缺少对应构建脚本或补丁：bash 5.3-1/bash.src.tar.gz'])
    expect(source.sourceClosureProblems([{ ...item, version: '5.2-1' }], packages)).toEqual(['未登记源码来源：bash 5.3-1', '源码索引包含非当前组件：bash 5.2-1'])
  })

  it('存在上游源码仍须带齐当前发行版的额外构建配方和补丁', () => {
    const packages = [{ name: 'xpdf-tools', version: '4.06-1' }]
    const item = {
      ...packages[0],
      sources: [
        { role: 'upstream', archive: 'xpdf.src.tar.zst', sha256: 'a'.repeat(64) },
        { role: 'recipe', archive: 'PKGBUILD', sha256: 'b'.repeat(64) },
        { role: 'patch', archive: 'only-tools.patch', sha256: '' }
      ]
    }
    expect(source.sourceClosureProblems([item], packages)).toEqual(['缺少对应构建脚本或补丁：xpdf-tools 4.06-1/only-tools.patch'])
  })
})
