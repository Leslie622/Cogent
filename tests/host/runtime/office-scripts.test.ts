/** 随包 Python 的真实办公脚本回归；无运行时时明确跳过，不依赖模型与网络。 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
const runtime = resolve('resources/runtime/toolchain', target)
const python = join(runtime, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')

describe.skipIf(!existsSync(python))('办公技能 Python 行为（需 prepare:toolchain）', () => {
  it.each([
    ['forms', '中文外观嵌入字体，字段继承与表单控件真实渲染'],
    ['metadata', '品牌信息更新保留 Subject、书签、附件和页面模式'],
    ['row_heights', '公式源码不撑高行高，缓存结果与普通换行参与计算'],
    ['toc', '目录保留动态页码域且不伪造页码，重复运行保留书签'],
    ['toc_pdf', '实际 PDF 导航目标定位标题，逻辑页标签与歧义失败'],
    ['page_map', 'PDF 页面地图：目录页、页脚印页码、标题落页与 --entries 输出']
  ])('%s：%s', (name) => {
    const result = spawnSync(python, [resolve('tests/fixtures/office-script-regressions.py'), name], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 45_000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', COGENT_OFFICE_FONTS_DIR: join(runtime, 'fonts') }
    })
    expect(result.error, `${result.stdout}\n${result.stderr}`).toBeUndefined()
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)).toEqual({ case: name, ok: true })
  }, 60_000)
})
