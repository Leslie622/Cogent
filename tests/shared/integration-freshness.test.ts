/** 集成新鲜度只看源码；Python 测试生成的字节码不应驱动下一轮无意义重建。 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { newestMtime } from '../integration/_support/global-setup'

it('忽略嵌套 Python 缓存，但新的 Python/TS 源文件仍触发新鲜度变化', () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-freshness-'))
  try {
    const put = (relative: string, seconds: number) => {
      const path = join(root, relative)
      mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'fixture')
      utimesSync(path, seconds, seconds)
    }
    put('skills/scripts/tool.py', 1000)
    put('skills/scripts/__pycache__/tool.cpython.pyc', 5000)
    put('skills/scripts/legacy.pyc', 5000)
    put('skills/.pytest_cache/state', 5000)
    expect(newestMtime(root)).toBe(1000_000)
    put('worker.ts', 2000)
    expect(newestMtime(root)).toBe(2000_000)
    put('skills/scripts/tool.py', 3000)
    expect(newestMtime(root)).toBe(3000_000)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
