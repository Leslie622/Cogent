/** 默认 Bash 的实际方言、中文路径与非交互启动钩子隔离；复用真实 pi 工具执行。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { createCogentBashTool, resolveCogentBash } from '../../../src/host/runtime/bash-execution'
import { COGENT_TOOL_NAMES, toolDeclarations, toolMeta } from '../../../src/host/runtime/tool-meta'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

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
