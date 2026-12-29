/** 默认 Bash 的实际方言、中文路径与非交互启动钩子隔离；复用真实 pi 工具执行。 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import type { ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createCogentBashTool, resolveCogentBash } from '../../../src/host/runtime/bash-execution'
import { COGENT_TOOL_NAMES, toolDeclarations, toolMeta } from '../../../src/host/runtime/tool-meta'

const roots: string[] = []
const osTemporary = tmpdir()
let suiteTemporary: string | undefined
const padding = '# ' + 'padding '.repeat(1200) + '\n'
const context = undefined as unknown as ExtensionToolContext
const toolText = (result: Awaited<ReturnType<ToolDefinition['execute']>>): string => result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
function workspaceAndTemp(): { cwd: string; temporary: string } {
  suiteTemporary ??= realpathSync.native(mkdtempSync(join(osTemporary, "cogent Bash 长命令 ' ")))
  const root = realpathSync.native(mkdtempSync(join(suiteTemporary, 'workspace-')))
  roots.push(root)
  // MSYS /tmp映射的临时根保持到整套结束；只清理逐项cwd，避免并行启动仍引用刚删的临时根。
  // 临时根保留中文、空格、单引号，仍覆盖长命令传输路径与收尾清理。
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, suiteTemporary)
  return { cwd: root, temporary: suiteTemporary }
}
const transportFiles = (temporary: string): string[] => readdirSync(temporary).filter(name => name.startsWith('cogent-bash-command-'))
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
afterAll(() => { if (suiteTemporary !== undefined) rmSync(suiteTemporary, { recursive: true, force: true }) })

it('只声明 Bash，旧 PowerShell 历史仍按 exec 投影', () => {
  expect(COGENT_TOOL_NAMES).toContain('bash')
  expect(COGENT_TOOL_NAMES).not.toContain('powershell')
  expect(toolDeclarations().filter(tool => ['bash', 'powershell'].includes(tool.name)).map(tool => tool.name)).toEqual(['bash'])
  expect(toolMeta('powershell')?.kind).toBe('exec')
})

it('显式 Bash 缺失时明确失败，不静默回落其他 shell', () => {
  expect(() => resolveCogentBash({ COGENT_BASH_PATH: join(tmpdir(), 'not-existing-cogent-bash') })).toThrow('Bash 不可用')
})

it('真实执行 Bash heredoc、&&、数组与中文空格参数，不执行 BASH_ENV', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent Bash 中文 '))
  roots.push(root)
  const injection = join(root, 'injected.sh')
  writeFileSync(injection, 'echo STARTUP_INJECTED\nexit 99\n')
  vi.stubEnv('BASH_ENV', injection)
  vi.stubEnv('ENV', injection)
  vi.stubEnv('BASH_FUNC_cogent-python%%', '() { printf EXPORTED_FUNCTION_INJECTED; }')
  vi.stubEnv('SHELLOPTS', 'xtrace')
  const tool = createCogentBashTool(root)
  const result = await tool.execute('bash-test', { command: "if declare -F cogent-python; then exit 91; fi; values=('中文 参数' 'ok'); printf '%s\\n' \"${values[0]}\" && cat <<'COGENT'\nheredoc-ok\nCOGENT" },
    new AbortController().signal, undefined, undefined as unknown as ExtensionToolContext)
  const text = result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
  expect(result.isError, text).not.toBe(true)
  expect(text).toContain('中文 参数')
  expect(text).toContain('heredoc-ok')
  expect(text).not.toContain('STARTUP_INJECTED')
  expect(text).not.toContain('+ values=')
})

it.skipIf(process.platform !== 'win32')('显式配置 Git 包装器时仍使用同发行物内部 Bash', () => {
  const actual = resolveCogentBash()
  const wrapper = join(actual, '..', '..', '..', 'bin', 'bash.exe')
  expect(resolveCogentBash({ COGENT_BASH_PATH: wrapper })).toBe(actual)
})

it.each([
  { label: '末尾换行', kib: 60, char: 'x', suffix: '\n', code: 0 },
  { label: '中文及失败状态', kib: 96, char: '界', suffix: '\n', code: 37 },
  { label: '滚动缓冲区只剩末行尾部', kib: 300, char: 'x', suffix: '\n', code: 0 },
  { label: '无末尾换行', kib: 300, char: 'x', suffix: '', code: 0 },
  { label: '超长行后有正常行', kib: 300, char: 'x', suffix: '\nFINAL\n', code: 0 }
])('Bash 截断保留实际末行、字节数与完整日志：$label', async ({ kib, char, suffix, code }) => {
  const { cwd } = workspaceAndTemp()
  const width = Buffer.byteLength(char)
  const line = char.repeat((kib * 1024 - 3) / width) + 'END'
  const original = 'prefix\n' + line + suffix
  writeFileSync(join(cwd, 'output.txt'), original)
  const result = await createCogentBashTool(cwd).execute('long-output',
    { command: 'cat output.txt; exit ' + code }, undefined, undefined, context)
  const text = toolText(result)
  expect(result.isError === true).toBe(code !== 0)
  expect(result).toHaveProperty('structuredContent.exit_code', code)
  if (code) expect(text).toContain('Command exited with code 37')
  const path = text.match(/Full output: ([^\n]+)\]/)?.[1]
  expect(path).toBeDefined()
  expect(readFileSync(path!, 'utf8') === original).toBe(true)
  const [body, note] = text.split('\n\n[Showing ')
  if (suffix.includes('FINAL')) {
    expect(body.trimEnd()).toBe('FINAL')
    expect(note).toContain('lines 3-3 of 3')
  } else {
    const preview = char.repeat(Math.floor((50 * 1024 - 3) / width)) + 'END'
    expect(body === preview).toBe(true)
    expect(note).toContain('last 50.0KB of line 2 (line is ' + kib + '.0KB)')
  }
})

it.each([9_000, 24_000, 70_000])('真实长 heredoc %i 字符完整写入，保留 Unicode/引号且 stdin 为 EOF', async size => {
  const { cwd, temporary } = workspaceAndTemp()
  const payload = '中文 Ω "quoted" \'single\' $HOME `literal` \\\n' + 'A'.repeat(size)
  const command = `read -r value && exit 91; printf STDIN_EOF; cat > '生成 脚本.txt' <<'COGENT_EOF'\n${payload}\nCOGENT_EOF\nprintf COMMAND_TAIL`
  const result = await createCogentBashTool(cwd).execute('long-heredoc', { command }, undefined, undefined, context)
  expect(result.isError, toolText(result)).not.toBe(true)
  expect(toolText(result)).toBe('STDIN_EOFCOMMAND_TAIL')
  expect(readFileSync(join(cwd, '生成 脚本.txt'), 'utf8')).toBe(payload + '\n')
  expect(transportFiles(temporary)).toEqual([])
})

it.each([
  ['末尾反斜杠', 'printf "%s" end\\', 'end\\'],
  ['末尾续行', 'printf "%s" end\\\n\n', 'end'],
  ['换行数据', "cat <<'EOF'\nfirst\n\nEOF\n", 'first\n\n'],
  ['非交互上下文', 'printf "%s|%s|%s" "${0##*/}" "$#" "${BASH_SOURCE[*]}"', 'bash|0|'],
  ['管道和选项', 'set -euo pipefail; values=("中文 参数" ok); printf "%s" "${values[0]}" | cat', '中文 参数']
])('长命令保留 -c 的%s语义', async (_label, body, expected) => {
  const { cwd, temporary } = workspaceAndTemp()
  const result = await createCogentBashTool(cwd).execute('shell-context', { command: padding + body }, undefined, undefined, context)
  expect(result.isError, toolText(result)).not.toBe(true)
  expect(toolText(result)).toBe(expected)
  expect(transportFiles(temporary)).toEqual([])
})

it.each([['显式退出', 'printf before; exit 23', 23], ['顶层 return', 'return 9', 2], ['errexit', 'set -e; false; printf UNREACHABLE', 1]])('长命令的%s保留非零退出码并清理', async (_label, body, code) => {
  const { cwd, temporary } = workspaceAndTemp()
  const result = await createCogentBashTool(cwd).execute('nonzero', { command: padding + body }, undefined, undefined, context)
  expect(result.isError).toBe(true)
  expect(result).toHaveProperty('structuredContent.exit_code', code)
  expect(toolText(result)).not.toContain('UNREACHABLE')
  if (body.startsWith('return')) expect(toolText(result)).toContain('can only')
  expect(transportFiles(temporary)).toEqual([])
})

it('长命令并行执行不串内容、不留下传输文件', async () => {
  const { cwd, temporary } = workspaceAndTemp()
  const results = await Promise.all(Array.from({ length: 4 }, (_, index) => createCogentBashTool(cwd)
    .execute(`parallel-${index}`, { command: padding + `printf marker-${index}` }, undefined, undefined, context)))
  expect(results.map(toolText)).toEqual(['marker-0', 'marker-1', 'marker-2', 'marker-3'])
  expect(transportFiles(temporary)).toEqual([])
})

it('长命令遇到 cwd 缺失、NUL 或预先取消时不执行前缀且不遗留临时文件', async () => {
  const { cwd, temporary } = workspaceAndTemp()
  await expect(createCogentBashTool(join(cwd, 'missing')).execute('missing-cwd', { command: padding + 'printf unreachable' }, undefined, undefined, context)).rejects.toThrow('Working directory does not exist')
  await expect(createCogentBashTool(cwd).execute('nul', { command: "printf dangerous > 'should-not-exist';\0" + padding }, undefined, undefined, context)).rejects.toThrow(/NUL|null bytes/)
  const controller = new AbortController(); controller.abort()
  await expect(createCogentBashTool(cwd).execute('pre-abort', { command: padding + 'printf unreachable' }, controller.signal, undefined, context)).rejects.toThrow('aborted')
  expect(existsSync(join(cwd, 'should-not-exist'))).toBe(false)
  expect(transportFiles(temporary)).toEqual([])
})

it.each(['abort', 'timeout'] as const)('长命令 %s 沿 pi 杀树并回收传输文件', async mode => {
  const { cwd, temporary } = workspaceAndTemp()
  const controller = new AbortController()
  const command = padding + "(sleep 1; printf stray > 'late.txt') & printf READY; wait"
  const pending = createCogentBashTool(cwd).execute(mode, { command, ...(mode === 'timeout' && { timeout: 0.3 }) }, controller.signal,
    update => { if (mode === 'abort' && toolText(update).includes('READY')) controller.abort() }, context)
  await expect(pending).rejects.toThrow(mode === 'abort' ? 'Command aborted' : 'Command timed out')
  expect(transportFiles(temporary)).toEqual([])
  await new Promise(resolve => setTimeout(resolve, 1200))
  expect(existsSync(join(cwd, 'late.txt'))).toBe(false)
})
