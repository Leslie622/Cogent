/** 钉路径平台、百分号单次解码和单文件工具边界，避免 URL 清洗后猜路径。 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { parseFileTarget } from '../../../../src/shared/file-target'
import {
  resolveExistingToolFileEntry,
  resolveFileTarget,
  resolveToolFilePath,
  resolveToolFilePathForOperation,
  toolFileReferences
} from '../../../../src/host/runtime/files/paths'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { FileContext } from '../../../../src/shared/files'
const windows: FileContext = { version: 1, userEntryId: 'entry', turnId: 'turn', cwd: 'C:\\project\\src', roots: ['C:\\project'], platform: 'win32' }
const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function makeTempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-paths-')))
  tempDirs.push(dir)
  return dir
}
describe('文件路径来源', () => {
  it('工具路径识别小写 file URI，保留单次解码', () => {
    const path = resolve('space % folder', '测试.txt')
    const url = pathToFileURL(path).href
    expect(resolveToolFilePath(url, { cwd: process.cwd(), platform: process.platform })).toBe(path)
  })
  it.each(['FILE', 'FiLe'])('拒绝 pi 不支持的 %s URI，避免审批与执行解析不同目标', scheme => {
    const url = pathToFileURL(resolve('test.txt')).href.replace(/^file/, scheme)
    expect(() => resolveToolFilePath(url, { cwd: process.cwd(), platform: process.platform })).toThrow('小写 file://')
  })
  it('前导 @ 视为字面相对路径（pi 1.12.0 不剥除 @）', () => {
    expect(resolveToolFilePath('@FILE:///test.txt', { cwd: '/work', platform: 'linux' })).toBe('/work/@FILE:/test.txt')
    expect(resolveToolFilePath('@types/global.d.ts', { cwd: '/work', platform: 'linux' })).toBe('/work/@types/global.d.ts')
    expect(resolveToolFilePath('@types/global.d.ts', windows)).toBe('C:\\project\\src\\@types\\global.d.ts')
  })
  it.each(['./测试.txt#L2C3', './测试.txt#L2:C3', './测试.txt#L2:3', './测试.txt:2:3'])('行列写法 %s 指向同一位置', (target) => {
    expect(parseFileTarget(target)).toEqual({ path: './测试.txt', location: { line: 2, column: 3 } })
  })
  it('保留父级、Home、空格中文和字面百分号', () => {
    expect(resolveFileTarget('../报告%2520.md:12:3', windows, 'C:\\Users\\u')).toMatchObject({ path: 'C:\\project\\报告%20.md', location: { line: 12, column: 3 } })
    expect(resolveFileTarget('~/报告%20一.md#L2-L5', windows, 'C:\\Users\\u')).toMatchObject({ path: 'C:\\Users\\u\\报告 一.md', location: { line: 2, endLine: 5 } })
    expect(() => resolveFileTarget('file://server/share/a%23b.txt', windows, 'C:\\Users\\u')).toThrow('不是有效')
    expect(() => resolveFileTarget('\\\\server\\share\\a.txt', windows, '')).toThrow('不是有效')
  })
  it('网页、未完成标记和脚本不能混入本地目标', () => {
    for (const value of ['https://example.com/a', '//example.com/a', '#part', 'streamdown:incomplete-link', 'javascript:alert(1)', 'javascript:12', '%6aavascript%3Aalert(1)', 'a%00.txt', 'a%zz']) expect(parseFileTarget(value)).toBeUndefined()
    expect(parseFileTarget('a%23b%3F.txt')).toMatchObject({ path: 'a#b?.txt' })
    expect(parseFileTarget('./a.txt%3A12')).toEqual({ path: './a.txt:12' })
    expect(parseFileTarget('a.txt:0')?.path).toBe('a.txt')
    expect(parseFileTarget('a.txt:0')?.locationWarning).toBeTypeOf('string')
  })
  it.each([' ftp%3A12', ' ftp:12', 'ftp%3A12', 'custom+link%3A12', '%20file:///C:/a', '%2f%2fserver/share', '%5c%5cserver%5cshare', 'file:////server/share', 'file://server/share', 'a.txt%3A12'])('拒绝编码/前导空格的scheme与网络根：%s', value => {
    expect(parseFileTarget(value)).toBeUndefined()
  })
  it('异平台路径明确失败，POSIX 路径按原 cwd 解析', () => {
    expect(() => resolveFileTarget('/etc/hosts', windows, '')).toThrow('另一种操作系统')
    expect(() => resolveFileTarget('C:/a', { cwd: '/work', platform: 'linux' }, '/home/u')).toThrow('另一种操作系统')
    expect(resolveFileTarget('../a', { cwd: '/work/src', platform: 'linux' }, '/home/u').path).toBe('/work/a')
  })
  it('只认结构化 read/write/edit，不把 shell 或 MCP 参数当文件', () => {
    expect(toolFileReferences('read', { path: 'a#b%20.ts' }, windows)).toEqual([{ path: 'C:\\project\\src\\a#b%20.ts', turnId: 'turn' }])
    expect(toolFileReferences('read', { path: '@C:/my\u00a0files/app.ts' }, windows)[0].path).toBe('C:\\project\\src\\@C:\\my\u00a0files\\app.ts')
    expect(toolFileReferences('read', { path: '/mnt/d/code/app.ts' }, windows)[0].path).toBe('D:\\code\\app.ts')
    expect(toolFileReferences('powershell', { command: 'cat a.ts' }, windows)).toEqual([])
    expect(toolFileReferences('mcp__read', { path: 'a.ts' }, windows)).toEqual([])
  })
  it('Unicode 空格文件名：原拼写优先；缺失时 read/edit 回退普通空格，write 不回退', () => {
    const dir = makeTempDir()
    const ctx: FileContext = { version: 1, userEntryId: 'e', turnId: 't', cwd: dir, roots: [dir], platform: process.platform }
    const fullwidth = join(dir, '会議\u3000メモ.md')
    const ascii = join(dir, '会議 メモ.md')
    writeFileSync(ascii, 'ascii')
    expect(resolveExistingToolFileEntry('会議\u3000メモ.md', ctx)).toEqual({ path: ascii, status: 'present', fallback: true })
    expect(resolveToolFilePathForOperation('read', '会議\u3000メモ.md', ctx)).toBe(ascii)
    expect(resolveToolFilePathForOperation('edit', '会議\u3000メモ.md', ctx)).toBe(ascii)
    expect(resolveToolFilePathForOperation('write', '会議\u3000メモ.md', ctx)).toBe(fullwidth)
    expect(toolFileReferences('read', { path: '会議\u3000メモ.md' }, ctx)).toEqual([{ path: ascii, turnId: 't' }])
    expect(toolFileReferences('edit', { path: '会議\u3000メモ.md' }, ctx)).toEqual([{ path: ascii, turnId: 't' }])
    expect(toolFileReferences('write', { path: '会議\u3000メモ.md' }, ctx)).toEqual([{ path: fullwidth, turnId: 't' }])

    // file:// 编码全角空格同样参与候选回退（write 仍只认原拼写）
    const fullwidthUrl = pathToFileURL(fullwidth).href
    expect(resolveToolFilePathForOperation('edit', fullwidthUrl, ctx)).toBe(ascii)
    expect(resolveToolFilePathForOperation('read', fullwidthUrl, ctx)).toBe(ascii)
    expect(resolveToolFilePathForOperation('write', fullwidthUrl, ctx)).toBe(fullwidth)
    expect(toolFileReferences('edit', { path: fullwidthUrl }, ctx)).toEqual([{ path: ascii, turnId: 't' }])

    // 原拼写存在时永远优先，不回退普通空格变体
    writeFileSync(fullwidth, 'fullwidth')
    expect(resolveExistingToolFileEntry('会議\u3000メモ.md', ctx)).toEqual({ path: fullwidth, status: 'present', fallback: false })
    expect(resolveToolFilePathForOperation('edit', '会議\u3000メモ.md', ctx)).toBe(fullwidth)
    expect(resolveToolFilePathForOperation('edit', fullwidthUrl, ctx)).toBe(fullwidth)
    expect(toolFileReferences('read', { path: '会議\u3000メモ.md' }, ctx)).toEqual([{ path: fullwidth, turnId: 't' }])
  })
  it('悬空链接与非 ENOENT 错误在原拼写处停止，不回退到普通空格变体', () => {
    const dir = makeTempDir()
    const ctx: FileContext = { version: 1, userEntryId: 'e', turnId: 't', cwd: dir, roots: [dir], platform: process.platform }
    const fullwidth = join(dir, '会議\u3000メモ.md')
    const ascii = join(dir, '会議 メモ.md')
    writeFileSync(ascii, 'ascii')
    // Windows 非特权环境不支持文件 symlink，用悬空 junction（POSIX 用悬空目录链接）验证 lstat 停在原拼写。
    symlinkSync(join(dir, 'missing-target'), fullwidth, process.platform === 'win32' ? 'junction' : 'dir')
    expect(resolveExistingToolFileEntry('会議\u3000メモ.md', ctx)).toEqual({ path: fullwidth, status: 'present', fallback: false })

    // Windows libuv 将文件充当父目录时的 ERROR_PATH_NOT_FOUND 映射为 ENOENT（与 pi 自身 lstatSync 行为一致）；
    // 非 ENOENT（ENOTDIR）停在原拼写并标记 error 的分支在 POSIX 上实测。
    if (process.platform !== 'win32') {
      const blocker = join(dir, 'dir\u3000name')
      const realDir = join(dir, 'dir name')
      writeFileSync(blocker, 'not-a-dir')
      mkdirSync(realDir)
      writeFileSync(join(realDir, 'doc.md'), 'inside')
      const blocked = resolveExistingToolFileEntry('dir\u3000name/doc.md', ctx)
      expect(blocked.path).toBe(join(blocker, 'doc.md'))
      expect(blocked.status).toBe('error')
      expect(blocked.fallback).toBe(false)
    }
  })
})
