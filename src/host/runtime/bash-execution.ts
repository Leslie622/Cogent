/**
 * 默认 Bash 的宿主装配：优先显式覆盖与随包发行物，未配置运行时的开发环境才探测本机 Bash。
 * 复用 pi 原生执行、截断、超时与杀树；非登录 -c 不加载 profile/rc，并移除非交互启动钩子。
 */
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createBashToolDefinition, createLocalBashOperations, defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'

export function resolveCogentBash(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.COGENT_BASH_PATH
  const runtimeRoot = env.COGENT_TOOLCHAIN_DIR ?? (env.COGENT_RUNTIME_RESOURCES_DIR
    ? join(env.COGENT_RUNTIME_RESOURCES_DIR, 'toolchain', 'win-x64') : undefined)
  const configured = explicit ?? (process.platform === 'win32' ? env.COGENT_BASH ?? (runtimeRoot ? join(runtimeRoot, 'bash', 'usr', 'bin', 'bash.exe') : undefined) : undefined)
  if (configured !== undefined) {
    if (!existsSync(configured) || /[\\/](?:System32|Sysnative)[\\/]bash\.exe$/i.test(configured)) {
      throw new Error(`Bash 不可用：${configured}。请准备随包工具链或设置有效的 COGENT_BASH_PATH；不会切换为其他 Shell。`)
    }
    // Git 的 bin/bash.exe 是会重排 PATH 的包装器；显式覆盖也规范为同发行物的内部入口。
    const internal = join(dirname(configured), '..', 'usr', 'bin', 'bash.exe')
    return process.platform === 'win32' && /[\\/]bin[\\/]bash\.exe$/i.test(configured) && existsSync(internal) ? internal : configured
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const entries = (env[pathKey] ?? '').split(delimiter).filter(Boolean).map(entry => entry.replace(/^"|"$/g, ''))
  const candidates = process.platform === 'win32'
    ? [
        ...(env.ProgramFiles ? [join(env.ProgramFiles, 'Git', 'usr', 'bin', 'bash.exe')] : []),
        ...(env['ProgramFiles(x86)'] ? [join(env['ProgramFiles(x86)'], 'Git', 'usr', 'bin', 'bash.exe')] : []),
        ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'bash.exe')] : []),
        ...entries.flatMap(entry => [join(entry, '..', 'usr', 'bin', 'bash.exe'), join(entry, 'bash.exe')])
      ]
    : ['/bin/bash', '/usr/bin/bash', ...entries.map(entry => join(entry, 'bash'))]
  const found = candidates.find(candidate => !/[\\/](?:System32|Sysnative)[\\/]bash\.exe$/i.test(candidate) && existsSync(candidate))
  if (found === undefined) throw new Error('未找到 Bash。请运行 npm run prepare:toolchain 或设置 COGENT_BASH_PATH。')
  return found
}

export function createCogentBashTool(cwd: string): ToolDefinition {
  return defineTool(createBashToolDefinition(cwd, {
    operations: {
      exec: (command, directory, options) => createLocalBashOperations({ shellPath: resolveCogentBash() }).exec(command, directory, options)
    },
    spawnHook: context => {
      const env: NodeJS.ProcessEnv = { ...context.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
      // 非登录 MSYS Bash 不加载 /etc/profile；安装目录可只读，临时文件统一落到用户可写目录。
      if (process.platform === 'win32') {
        const temp = env.TMPDIR || env.TEMP || env.TMP || tmpdir()
        env.TMPDIR ||= temp
        env.TEMP ||= temp
        env.TMP ||= temp
      }
      for (const key of Object.keys(env)) {
        if (['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'CDPATH', 'GLOBIGNORE'].includes(key.toUpperCase()) || key.toUpperCase().startsWith('BASH_FUNC_')) delete env[key]
      }
      // 未准备随包运行时的开发/集成环境也需配套 Unix 命令；直接启动 usr/bin/bash 不会替我们改 PATH。
      if (process.platform === 'win32' && (env.COGENT_BASH === undefined || env.COGENT_BASH_PATH !== undefined)) {
        const bashDir = dirname(resolveCogentBash(env))
        const gitRoot = resolve(bashDir, '..', '..')
        const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
        const previousRoot = env.COGENT_BASH ? resolve(dirname(env.COGENT_BASH), '..', '..') : undefined
        const previousBins = previousRoot ? ['usr/bin', 'ucrt64/bin', 'mingw64/bin', 'cmd'].map(entry => join(previousRoot, entry).toLowerCase()) : []
        const entries = (env[pathKey] ?? '').split(delimiter).filter(entry => entry && !previousBins.includes(entry.toLowerCase()))
        const native = entries.filter(entry => /[\\/]Windows(?:[\\/]System32)?[\\/]*$/i.test(entry))
        env[pathKey] = [...new Set([...entries.filter(entry => !native.includes(entry)), bashDir, join(gitRoot, 'ucrt64', 'bin'), join(gitRoot, 'mingw64', 'bin'), join(gitRoot, 'cmd'), ...native])].join(delimiter)
      }
      const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
      const entries = (env[pathKey] ?? '').split(delimiter).filter(Boolean)
      const projectBins = [
        ...(existsSync(join(context.cwd, '.venv', 'pyvenv.cfg')) ? [join(context.cwd, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin')] : []),
        join(context.cwd, 'node_modules', '.bin')
      ].filter(existsSync)
      // 专用入口不受项目同名脚本覆盖；裸解释器/项目 CLI 优先使用当前工作目录的环境。
      const dedicatedBin = env.COGENT_PYTHON ? dirname(env.COGENT_PYTHON) : undefined
      env[pathKey] = [...new Set([...(dedicatedBin ? [dedicatedBin] : []), ...projectBins, ...entries])].join(delimiter)
      return { ...context, env }
    }
  }))
}
