/** Python 无头裁剪规则表与独立 RECORD 校验器：路径规则、RECORD 同步重写、悬空/摘要/孤儿/残留拦截与 lockId 敏感性。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
interface PruneRule {
  id: string
  targets: string[]
  purpose: string
  paths: Record<string, string[]>
  pruneDirsNamed?: string[]
  prunePaths?: string[]
  syncRecord?: boolean
}
interface PruneOptions {
  pythonRoot: string
  sitePackages: string
  target: string
  pythonVersion: string
}
interface RecordResult {
  ok: boolean
  packages: number
  entries: number
  unverified: number
  problems: string[]
}
interface PruneModule {
  PYTHON_PRUNE_RULES: PruneRule[]
  applyPythonPruneRules: (args: PruneOptions) => { removedFiles: string[]; removedBytes: number; ruleBreakdown: Array<{ id: string; files: number; bytes: number }> }
  parseRecordCsv: (text: string) => string[][]
  rebuildBundledDistRecords: (sitePackages: string, options: { pythonRoot: string; target: string; only?: string[] }) => Array<{ distInfo: string; entries: number }>
  serializeRecordRows: (rows: string[][]) => string
  sha256RecordHash: (bytes: Buffer) => string
  verifyPythonRecords: (sitePackages: string, options: { pythonRoot?: string; target: string; pythonVersion: string; allowOrphans?: string[] }) => RecordResult
}
const {
  PYTHON_PRUNE_RULES,
  applyPythonPruneRules,
  parseRecordCsv,
  rebuildBundledDistRecords,
  serializeRecordRows,
  sha256RecordHash,
  verifyPythonRecords
} = (await import(pathToFileURL(resolve(import.meta.dirname, '../../scripts/toolchain/prune.mjs')).href)) as PruneModule

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function write(root: string, rel: string, content = 'x') {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

function siteLayout(root: string, target: 'win-x64' | 'linux-x64') {
  const isWin = target === 'win-x64'
  const pythonRoot = join(root, 'python')
  const site = isWin ? join(pythonRoot, 'Lib/site-packages') : join(pythonRoot, 'lib/python3.12/site-packages')
  mkdirSync(site, { recursive: true })
  return { pythonRoot, site, isWin }
}

function recordHash(content: string) {
  return `sha256=${sha256RecordHash(Buffer.from(content))}`
}

function sizeOf(content: string) {
  return String(Buffer.byteLength(content))
}

/** 构造一份带合法 RECORD 的 wheel 安装结果；extraRows 为完整的 CSV 行。 */
function installFakeWheel(site: string, name: string, version: string, files: Record<string, string>, extraRows: string[] = []) {
  const distInfo = `${name}-${version}.dist-info`
  const metadata = `Name: ${name}\n`
  write(site, `${distInfo}/METADATA`, metadata)
  for (const [rel, content] of Object.entries(files)) write(site, rel, content)
  const rows = [
    ...Object.entries(files).map(([rel, content]) => [rel, recordHash(content), sizeOf(content)] as string[]),
    [`${distInfo}/METADATA`, recordHash(metadata), sizeOf(metadata)],
    ...extraRows.map(row => parseRecordCsv(row)[0]),
    [`${distInfo}/RECORD`, '', '']
  ]
  write(site, `${distInfo}/RECORD`, serializeRecordRows(rows))
  return distInfo
}

describe('PYTHON_PRUNE_RULES 规则表', () => {
  it('覆盖三平台且每条规则有 id、targets、purpose 与受控路径模板', () => {
    for (const rule of PYTHON_PRUNE_RULES) {
      expect(rule.id).toMatch(/^[a-z-]+$/)
      expect(rule.targets).toEqual(['win-x64', 'linux-x64', 'linux-arm64'])
      expect(rule.purpose.length).toBeGreaterThan(5)
      const groups = Object.values(rule.paths).flat()
      expect(groups.length).toBeGreaterThan(0)
      for (const template of groups) {
        expect(template).not.toMatch(/\*\*/)
        expect(template.split('/').slice(0, -1).some(part => part.includes('*'))).toBe(false)
      }
    }
  })
})

describe('applyPythonPruneRules', () => {
  it('Windows：按规则删除 tcl/tk、idlelib/pydoc_data/turtledemo、ensurepip、include/libs 与 _test*.pyd', () => {
    const root = tempRoot('cogent-prune-win-')
    const { pythonRoot, site } = siteLayout(root, 'win-x64')
    const pruned = ['tcl/tcl8.6/init.tcl', 'DLLs/tcl86t.dll', 'DLLs/tk86t.dll', 'DLLs/_tkinter.pyd', 'Lib/tkinter/__init__.py', 'Lib/idlelib/Idle.py', 'Lib/pydoc_data/topics.py', 'Lib/turtledemo/pen.py', 'Lib/ensurepip/__init__.py', 'include/Python.h', 'libs/python312.lib', 'DLLs/_testcapi.pyd', 'DLLs/_ctypes_test.pyd']
    const kept = ['DLLs/_socket.pyd', 'Lib/venv/__init__.py']
    for (const rel of [...pruned, ...kept]) write(pythonRoot, rel)
    write(site, 'README.txt', 'placeholder')
    const result = applyPythonPruneRules({ pythonRoot, sitePackages: site, target: 'win-x64', pythonVersion: '3.12.14' })
    const removed = new Set(result.removedFiles)
    for (const rel of pruned) expect(removed.has(rel), rel).toBe(true)
    for (const rel of kept) expect(removed.has(rel), rel).toBe(false)
    expect(result.removedBytes).toBe(pruned.length)
    expect(result.ruleBreakdown.find(item => item.id === 'python-tcltk')?.files).toBe(5)
    expect(result.ruleBreakdown.find(item => item.id === 'python-c-headers-tests')?.files).toBe(4)
  })

  it('Linux：lib/tcl9*、libtk、_tkinter 与 idle3* 启动器按模板匹配，venv 与 pip3 保留', () => {
    const root = tempRoot('cogent-prune-linux-')
    const { pythonRoot, site } = siteLayout(root, 'linux-x64')
    const pruned = ['lib/tcl9/init.tcl', 'lib/tk9.0/tk.tcl', 'lib/libtcl9.0.so', 'lib/libtcl9tk9.0.so', 'lib/python3.12/tkinter/__init__.py', 'lib/python3.12/lib-dynload/_tkinter.cpython-312-x86_64-linux-gnu.so', 'lib/python3.12/idlelib/Idle.py', 'lib/python3.12/ensurepip/__init__.py', 'bin/idle3', 'bin/idle3.12', 'include/Python.h']
    const kept = ['lib/libpython3.12.so', 'lib/python3.12/lib-dynload/_crypt.cpython-312-x86_64-linux-gnu.so', 'bin/pip3', 'bin/python3', 'lib/python3.12/venv/__init__.py']
    for (const rel of [...pruned, ...kept]) write(pythonRoot, rel)
    const result = applyPythonPruneRules({ pythonRoot, sitePackages: site, target: 'linux-arm64', pythonVersion: '3.12.14' })
    const removed = new Set(result.removedFiles)
    for (const rel of pruned) expect(removed.has(rel), rel).toBe(true)
    for (const rel of kept) expect(removed.has(rel), rel).toBe(false)
  })

  it('wheel tests/sample_data/__pycache__ 删除后同步重写 RECORD，且不触碰其他包的 RECORD', () => {
    const root = tempRoot('cogent-prune-wheel-')
    const { pythonRoot, site } = siteLayout(root, 'win-x64')
    installFakeWheel(site, 'numpy', '2.5.5', { 'numpy/__init__.py': 'np', 'numpy/_core/tests/test_a.py': 'a', 'numpy/_core/tests/test_b.py': 'b', 'numpy/testing/assertions.py': 't' })
    installFakeWheel(site, 'pandas', '3.1.2', { 'pandas/__init__.py': 'pd', 'pandas/tests/api/test_shape.py': 's', 'pandas/__pycache__/frame.cpython-312.pyc': 'pyc' })
    installFakeWheel(site, 'matplotlib', '3.11.2', { 'matplotlib/__init__.py': 'mpl', 'matplotlib/mpl-data/sample_data/logo2.png': 'png', 'matplotlib/mpl-data/fonts/afm.ptf': 'afm' })
    const untouched = installFakeWheel(site, 'pypdf', '7.2.0', { 'pypdf/__init__.py': 'pdf' })
    const untouchedBefore = readFileSync(join(site, untouched, 'RECORD'), 'utf8')
    const result = applyPythonPruneRules({ pythonRoot, sitePackages: site, target: 'win-x64', pythonVersion: '3.12.14' })
    expect(result.removedFiles.filter(rel => rel.includes('/tests/')).length).toBe(3)
    expect(result.removedFiles.some(rel => rel.endsWith('sample_data/logo2.png'))).toBe(true)
    expect(result.removedFiles.some(rel => rel.endsWith('__pycache__/frame.cpython-312.pyc'))).toBe(true)
    const numpyRecord = readFileSync(join(site, 'numpy-2.5.5.dist-info/RECORD'), 'utf8')
    expect(numpyRecord).not.toContain('/tests/')
    expect(numpyRecord).toContain('numpy/testing/assertions.py')
    expect(numpyRecord).toContain('numpy-2.5.5.dist-info/RECORD,,')
    expect(readFileSync(join(site, untouched, 'RECORD'), 'utf8')).toBe(untouchedBefore)
    const verified = verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' })
    expect(verified.problems).toEqual([])
    expect(verified.ok).toBe(true)
  })

  it('sitePackages 必须位于 pythonRoot 内，越界规则路径无论是否存在都直接报错', () => {
    const root = tempRoot('cogent-prune-guard-')
    const { pythonRoot, site } = siteLayout(root, 'win-x64')
    expect(() => applyPythonPruneRules({ pythonRoot, sitePackages: root, target: 'win-x64', pythonVersion: '3.12.14' })).toThrow('sitePackages 必须位于 pythonRoot 内')
    const hostile = PYTHON_PRUNE_RULES.find(rule => rule.id === 'python-ensurepip')!
    const original = hostile.paths['win-x64']
    hostile.paths['win-x64'] = ['../escape']
    try {
      expect(() => applyPythonPruneRules({ pythonRoot, sitePackages: site, target: 'win-x64', pythonVersion: '3.12.14' })).toThrow('越出 pythonRoot')
    } finally {
      hostile.paths['win-x64'] = original
    }
  })
})

describe('verifyPythonRecords', () => {
  function fixture(target: 'win-x64' | 'linux-x64' = 'win-x64') {
    const root = tempRoot('cogent-record-')
    const { pythonRoot, site } = siteLayout(root, target)
    const distInfo = installFakeWheel(site, 'pypdf', '7.2.0', { 'pypdf/__init__.py': 'init', 'pypdf/_reader.py': 'reader' })
    return { root, pythonRoot, site, distInfo }
  }

  it('省略 pythonRoot 时仍校验站点内 RECORD，篡改会返回诊断', () => {
    const { site } = fixture()
    const options = { target: 'win-x64', pythonVersion: '3.12.14' }
    expect(verifyPythonRecords(site, options).ok).toBe(true)
    write(site, 'pypdf/_reader.py', 'tampered')
    expect(verifyPythonRecords(site, options).problems.join()).toContain('RECORD 摘要不符')
  })

  it('一致站点目录通过；../ 条目按 PEP 427 映射到 data/scripts 安装位置', () => {
    const { pythonRoot, site } = fixture()
    write(pythonRoot, 'share/man/man1/ttx.1', 'man')
    write(pythonRoot, 'Scripts/dumppdf.py', 'print(1)')
    installFakeWheel(site, 'fonttools', '4.69.1', { 'fontTools/__init__.py': 'ft' }, [`../../share/man/man1/ttx.1,${recordHash('man')},3`])
    installFakeWheel(site, 'pdfminer', '20260107', { 'pdfminer/__init__.py': 'pm' }, [`../../Scripts/dumppdf.py,${recordHash('print(1)')},8`])
    const result = verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' })
    expect(result.problems).toEqual([])
    expect(result.packages).toBe(3)
    expect(result.entries).toBe(4 + 4 + 4)
  })

  it('未改写的 .data/{data,scripts} 内部路径同样映射到安装位置', () => {
    const { pythonRoot, site } = fixture()
    write(pythonRoot, 'Scripts/dumppdf.py', 'print(1)')
    installFakeWheel(site, 'pdfminer', '20260107', { 'pdfminer/__init__.py': 'pm' }, [`pdfminer_six-20260107.data/scripts/dumppdf.py,${recordHash('print(1)')},8`])
    expect(verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' }).problems).toEqual([])
  })

  it('Linux 的 scripts 条目映射到 bin/，占位 README 允许为孤儿，其余孤儿文件被拒绝', () => {
    const { pythonRoot, site } = fixture('linux-x64')
    write(pythonRoot, 'bin/dumppdf.py', 'print(1)')
    installFakeWheel(site, 'pdfminer', '20260107', { 'pdfminer/__init__.py': 'pm' }, [`../../../bin/dumppdf.py,${recordHash('print(1)')},8`])
    write(site, 'README.txt', 'placeholder')
    expect(verifyPythonRecords(site, { pythonRoot, target: 'linux-x64', pythonVersion: '3.12.14' }).problems).toEqual([])
    write(site, 'stray.py', 'orphan')
    expect(verifyPythonRecords(site, { pythonRoot, target: 'linux-x64', pythonVersion: '3.12.14' }).problems).toEqual(['site-packages 存在未被任何 RECORD 登记的孤儿文件：stray.py'])
  })

  it('拦截悬空记录、摘要不符、字节数不符、重复记录与 headers 条目', () => {
    const { pythonRoot, site, distInfo } = fixture()
    const recordFile = join(site, distInfo, 'RECORD')
    write(site, 'pypdf/_writer.py', 'writer')
    writeFileSync(recordFile, serializeRecordRows([
      ['pypdf/__init__.py', recordHash('init'), '4'],
      ['pypdf/_reader.py', recordHash('reader'), '6'],
      ['pypdf/missing.py', recordHash('nothing'), '7'],
      ['pypdf/_writer.py', recordHash('tampered'), '6'],
      ['pypdf/__init__.py', recordHash('init'), '4'],
      ['pkg-1.0.data/headers/pkg.h', recordHash('h'), '1'],
      ['pypdf/../escape.py', recordHash('e'), '1'],
      [`${distInfo}/METADATA`, '', ''],
      [`${distInfo}/RECORD`, 'x', '']
    ]))
    const result = verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' })
    expect(result.ok).toBe(false)
    expect(result.problems).toEqual([
      `${distInfo} RECORD 悬空记录（文件不存在）：pypdf/missing.py`,
      `${distInfo} RECORD 摘要不符：pypdf/_writer.py`,
      `${distInfo} RECORD 重复记录：pypdf/__init__.py`,
      `${distInfo} RECORD 含未安装的 headers 条目：pkg-1.0.data/headers/pkg.h`,
      `${distInfo} RECORD 悬空记录（文件不存在）：pypdf/../escape.py`,
      `${distInfo} RECORD 自身条目不应带摘要或字节数`
    ])
    expect(result.unverified).toBe(1)
    writeFileSync(recordFile, serializeRecordRows([['pypdf/__init__.py', recordHash('init'), '5'], [`${distInfo}/RECORD`, '', '']]))
    expect(verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' }).problems).toEqual([
      `${distInfo} RECORD 字节数不符（记录 5，实际 4）：pypdf/__init__.py`,
      'site-packages 存在未被任何 RECORD 登记的孤儿文件：pypdf-7.2.0.dist-info/METADATA',
      'site-packages 存在未被任何 RECORD 登记的孤儿文件：pypdf/_reader.py',
      'site-packages 存在未被任何 RECORD 登记的孤儿文件：pypdf/_writer.py'
    ])
  })

  it('被裁剪的 tests/ 与 sample_data 目录残留时拒绝', () => {
    const { pythonRoot, site } = fixture()
    installFakeWheel(site, 'matplotlib', '3.11.2', { 'matplotlib/__init__.py': 'm', 'matplotlib/mpl-data/sample_data/logo2.png': 'png', 'matplotlib/tests/test_x.py': 'x' })
    const result = verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' })
    expect(result.problems.filter(problem => problem.startsWith('已裁剪目录残留'))).toEqual([
      '已裁剪目录残留：Lib/site-packages/matplotlib/mpl-data/sample_data',
      '已裁剪目录残留：Lib/site-packages/matplotlib/tests'
    ])
  })

  it('没有 RECORD 的 dist-info 与没有任何 dist-info 的站点目录均报错', () => {
    const { pythonRoot, site } = fixture()
    rmSync(join(site, 'pypdf-7.2.0.dist-info'), { recursive: true, force: true })
    expect(verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' }).problems).toEqual([
      'site-packages 中没有任何 .dist-info/RECORD',
      'site-packages 存在未被任何 RECORD 登记的孤儿文件：pypdf/__init__.py',
      'site-packages 存在未被任何 RECORD 登记的孤儿文件：pypdf/_reader.py'
    ])
    mkdirSync(join(site, 'orphan-1.0.dist-info'))
    expect(verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' }).problems).toContain('orphan-1.0.dist-info 缺少 RECORD')
  })

  it('parseRecordCsv 还原带引号的逗号与双引号字段，serializeRecordRows 仅在必要时加引号', () => {
    const rows = parseRecordCsv('a,b,c\r\n"d,e","f""g",\nplain,,\n')
    expect(rows).toEqual([['a', 'b', 'c'], ['d,e', 'f"g', ''], ['plain', '', '']])
    expect(serializeRecordRows([['d,e', 'f"g', '1'], ['plain', '', '']])).toBe('"d,e","f""g",1\nplain,,\n')
  })
})

describe('rebuildBundledDistRecords', () => {
  it('按落盘重建上游不一致的 pip RECORD：剔除不存在的 Scripts 启动器与已剥离的 pyc，保留外部脚本与 dist-info 自身文件', () => {
    const root = tempRoot('cogent-rebuild-')
    const { pythonRoot, site } = siteLayout(root, 'win-x64')
    const distInfo = 'pip-26.2.1.dist-info'
    write(site, `${distInfo}/METADATA`, 'Name: pip')
    write(site, 'pip/__init__.py', 'pip')
    write(site, 'pip/_internal/main.py', 'main')
    write(pythonRoot, 'Scripts/pip.exe', 'launcher')
    write(site, `${distInfo}/RECORD`, serializeRecordRows([
      ['pip/__init__.py', recordHash('stale'), '3'],
      ['../../Scripts/pip.exe', recordHash('launcher'), '8'],
      ['../../Scripts/pip3.exe', recordHash('missing'), '8'],
      ['pip/__pycache__/__init__.cpython-312.pyc', '', ''],
      [`${distInfo}/RECORD`, '', '']
    ]))
    const rebuilt = rebuildBundledDistRecords(site, { pythonRoot, target: 'win-x64', only: [distInfo] })
    expect(rebuilt).toEqual([{ distInfo, entries: 5 }])
    expect(readFileSync(join(site, distInfo, 'RECORD'), 'utf8')).toBe([
      `../../Scripts/pip.exe,${recordHash('launcher')},8`,
      `pip-26.2.1.dist-info/METADATA,${recordHash('Name: pip')},9`,
      `pip/__init__.py,${recordHash('pip')},3`,
      `pip/_internal/main.py,${recordHash('main')},4`,
      `pip-26.2.1.dist-info/RECORD,,`
    ].join('\n') + '\n')
    expect(verifyPythonRecords(site, { pythonRoot, target: 'win-x64', pythonVersion: '3.12.14' }).problems).toEqual([])
  })
})

describe('lockId 敏感性', () => {
  it('prune.mjs 内容变化必然改变 toolchainIdentity', async () => {
    const repo = resolve(import.meta.dirname, '../..')
    const tmpRepo = tempRoot('cogent-id-prune-')
    const identity = await import(pathToFileURL(join(repo, 'scripts/toolchain/identity.mjs')).href) as { toolchainIdentity(repo: string): Promise<string>, IDENTITY_SOURCE_FILES: string[] }
    expect(identity.IDENTITY_SOURCE_FILES).toContain('scripts/toolchain/prune.mjs')
    expect(identity.IDENTITY_SOURCE_FILES).toContain('scripts/toolchain/source-manifest.mjs')
    for (const rel of [...identity.IDENTITY_SOURCE_FILES, 'package-lock.json']) {
      mkdirSync(dirname(join(tmpRepo, rel)), { recursive: true })
      cpSync(join(repo, rel), join(tmpRepo, rel))
    }
    cpSync(join(repo, 'licenses/msys2'), join(tmpRepo, 'licenses/msys2'), { recursive: true })
    cpSync(join(repo, 'licenses/office-engines'), join(tmpRepo, 'licenses/office-engines'), { recursive: true })
    const before = await identity.toolchainIdentity(tmpRepo)
    const pruneFile = join(tmpRepo, 'scripts/toolchain/prune.mjs')
    writeFileSync(pruneFile, readFileSync(pruneFile, 'utf8').replace("purpose: '无头 Agent 禁用 Tk GUI", 'purpose: changed'))
    const after = await identity.toolchainIdentity(tmpRepo)
    expect(after).not.toBe(before)
    expect(createHash('sha256').update(after).digest('hex')).toHaveLength(64)
  })
})
