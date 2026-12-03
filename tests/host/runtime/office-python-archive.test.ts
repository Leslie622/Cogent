/** 真实随包Python执行安全归档夹具；只用小预算，不制造大文件或依赖系统zip/unzip。 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const runtime = resolve('resources/runtime/toolchain', process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`)
const python = join(runtime, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')

describe.skipIf(!existsSync(python))('办公Python安全ZIP（需prepare:toolchain）', () => {
  it.each(['paths', 'metadata', 'headers', 'limits', 'actual', 'atomic', 'scripts', 'exported'])('%s', (name) => {
    const result = spawnSync(python, [resolve('tests/fixtures/office-archive-regressions.py'), name], {
      windowsHide: true, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }
    })
    expect(result.error, `${result.stdout}\n${result.stderr}`).toBeUndefined()
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)).toEqual({ case: name, ok: true })
  }, 60_000)
})
