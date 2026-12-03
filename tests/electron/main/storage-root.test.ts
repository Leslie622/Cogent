/** 存储根与原子写：根目录 0700、随机临时名、失败清理、显式权限位不被 umask 掩掉（Windows 跳过权限位断言）。 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ensureRoot, storageRoot, writeFileAtomic } from '../../../src/electron/main/storage-root'

const posix = process.platform !== 'win32'
let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cogent-storage-root-')); process.env.COGENT_HOME = join(root, 'home') })
afterEach(() => { delete process.env.COGENT_HOME; rmSync(root, { recursive: true, force: true }) })
const temporaries = (): string[] => readdirSync(storageRoot()).filter(name => name.endsWith('.tmp'))

it('根目录按需创建；POSIX 下新建为 0700，已存在但过宽的目录收敛为 0700', () => {
  ensureRoot()
  expect(statSync(storageRoot()).isDirectory()).toBe(true)
  if (!posix) return
  expect(statSync(storageRoot()).mode & 0o777).toBe(0o700)
  rmSync(storageRoot(), { recursive: true })
  mkdirSync(storageRoot(), { recursive: true })
  chmodSync(storageRoot(), 0o755)
  ensureRoot()
  expect(statSync(storageRoot()).mode & 0o777).toBe(0o700)
})

it('原子写：随机临时名、目标内容完整、失败不留任何 .tmp 残骸', () => {
  ensureRoot()
  const target = join(storageRoot(), 'file.json')
  writeFileAtomic(target, 'first')
  expect(readFileSync(target, 'utf8')).toBe('first')
  expect(temporaries()).toEqual([])
  expect(() => writeFileAtomic(join(storageRoot(), 'missing', 'file.json'), 'x')).toThrow()
  expect(temporaries()).toEqual([])
  writeFileAtomic(target, 'second', { mode: 0o600 })
  expect(readFileSync(target, 'utf8')).toBe('second')
  if (posix) expect(statSync(target).mode & 0o777).toBe(0o600)
})

it('显式权限位不被 umask 掩掉，未指定时沿用 umask 结果', () => {
  ensureRoot()
  const previous = process.umask(0o077)
  try {
    const explicit = join(storageRoot(), 'explicit.json'), plain = join(storageRoot(), 'plain.json')
    writeFileAtomic(explicit, 'x', { mode: 0o644 })
    writeFileAtomic(plain, 'x')
    if (posix) {
      expect(statSync(explicit).mode & 0o777).toBe(0o644)
      expect(statSync(plain).mode & 0o777).toBe(0o600)
    }
    expect(readFileSync(explicit, 'utf8')).toBe('x')
  } finally { process.umask(previous) }
})

it('storageRoot 尊重 COGENT_HOME，空字符串回退到默认目录', () => {
  expect(storageRoot()).toBe(join(root, 'home'))
  process.env.COGENT_HOME = ''
  expect(storageRoot()).not.toBe('')
  writeFileSync(join(root, 'probe'), '')
  expect(statSync(join(root, 'probe')).isFile()).toBe(true)
})
