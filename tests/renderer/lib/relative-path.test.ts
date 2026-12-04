/** 复制相对路径的词法计算：只按根裁剪，不做文件系统访问。 */
import { describe, expect, it } from 'vitest'
import { relativePathWithin } from '@/lib/files/relative-path'

describe('相对路径计算', () => {
  it('Windows 盘符忽略大小写并接受两种分隔符', () => {
    expect(relativePathWithin('C:\\项目\\demo', 'c:/项目/demo/src/a.ts')).toBe('src/a.ts')
    expect(relativePathWithin('C:\\项目\\demo\\', 'C:\\项目\\demo\\a b.md')).toBe('a b.md')
    expect(relativePathWithin('C:\\项目\\demo', 'C:\\项目\\demo2\\a.ts')).toBeNull()
  })

  it('UNC 与 POSIX 路径逐段比较', () => {
    expect(relativePathWithin('\\\\server\\share\\root', '\\\\server\\share\\root\\a\\b.txt')).toBe('a/b.txt')
    expect(relativePathWithin('/home/me/project', '/home/me/project/docs/a.md')).toBe('docs/a.md')
    expect(relativePathWithin('/home/me/Project', '/home/me/project/docs/a.md')).toBeNull()
    expect(relativePathWithin('/home/me/project', '/home/me/project')).toBeNull()
    expect(relativePathWithin('', '/home/me/a')).toBeNull()
  })
})
