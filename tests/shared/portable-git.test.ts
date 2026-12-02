/** 发行物源码闭包按实际组件验收，缺包与伪造的“完整”声明不能放行。 */
import { describe, expect, it } from 'vitest'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

interface SourceModule {
  packageVersions(text: string): Array<{ name: string; version: string }>
  sourceClosureProblems(index: unknown, packages: Array<{ name: string; version: string }>, exists: (name: string) => boolean): string[]
}
const source = await import(pathToFileURL(resolve('scripts/toolchain/portable-git.mjs')).href) as SourceModule

describe('PortableGit corresponding sources', () => {
  it('组件重复版本去重，版本冲突拒绝', () => {
    expect(source.packageVersions('bash 5.3-1\nsed 4.10-1\nbash 5.3-1\n')).toEqual([{ name: 'bash', version: '5.3-1' }, { name: 'sed', version: '4.10-1' }])
    expect(() => source.packageVersions('bash 5.3-1\nbash 5.2-1')).toThrow('冲突')
  })

  it('不能靠 complete=true 或源码链接冒充源码归档齐备', () => {
    const packages = [{ name: 'bash', version: '5.3-1' }, { name: 'sed', version: '4.10-1' }]
    const index = { complete: true, packages: [{ name: 'bash', version: '5.3-1', url: 'https://example.org/source' }] }
    expect(source.sourceClosureProblems(index, packages, () => true)).toEqual(['缺少锁定对应源码：bash 5.3-1', '未登记源码来源：sed 4.10-1'])
  })

  it('只接受当前组件版本、合法锁定摘要以及实际存在的归档', () => {
    const packages = [{ name: 'bash', version: '5.3-1' }]
    const item = { ...packages[0], archive: 'bash.src.tar.gz', sha256: 'a'.repeat(64) }
    expect(source.sourceClosureProblems({ packages: [item] }, packages, () => true)).toEqual([])
    expect(source.sourceClosureProblems({ packages: [item] }, packages, () => false)).toContain('缺少锁定对应源码：bash 5.3-1')
    expect(source.sourceClosureProblems({ packages: [{ ...item, version: '5.2-1' }] }, packages, () => true)).toEqual(['未登记源码来源：bash 5.3-1', '源码索引包含非当前组件：bash 5.2-1'])
  })

  it('存在上游源码仍须带齐当前发行版的额外构建配方和补丁', () => {
    const packages = [{ name: 'xpdf-tools', version: '4.06-1' }]
    const item = { ...packages[0], archive: 'xpdf.src.tar.zst', sha256: 'a'.repeat(64), extraSources: [{ archive: 'only-tools.patch', sha256: 'b'.repeat(64) }] }
    expect(source.sourceClosureProblems({ packages: [item] }, packages, name => name === item.archive)).toEqual(['缺少对应构建脚本或补丁：xpdf-tools 4.06-1/only-tools.patch'])
  })
})
