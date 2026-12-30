/**
 * 默认 Bash 的宿主装配：优先显式覆盖与随包发行物，未配置运行时的开发环境才探测本机 Bash。
 * 复用 pi 原生执行、截断、超时与杀树；Windows 长命令经临时文件完整传输，仍在非登录 -c 上下文执行。
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { Type } from 'typebox'
import { createBashToolDefinition, createLocalBashOperations, defineTool, type BashOperations, type ToolDefinition } from '@earendil-works/pi-coding-agent'

// Windows MSYS/Git Bash 的 -c 参数可能在约 8 KiB 处静默截断；预留编码/引号余量，短命令保持原链路。
export const WINDOWS_INLINE_COMMAND_BYTES = 4 * 1024

export interface PreparedWindowsCommand {
  command: string
  cleanup: () => Promise<void>
}

export interface BackgroundBashPort {
  isAllowed: () => boolean
  start: (input: {
    callId: string
    command: string
    cwd: string
    timeoutSec?: number
    signal?: AbortSignal
  }) => Promise<{ text: string; details: Record<string, unknown>; isError?: boolean }>
}

/**
 * Windows 长命令通过独占临时文件传输，保留 UTF-8、尾部换行、$0 与顶层 return 语义。
 * 后台作业在确认启动终止或退出前不得提前调用 cleanup。
 */
export async function prepareWindowsCommandFile(command: string, signal?: AbortSignal): Promise<PreparedWindowsCommand> {
  if (process.platform !== 'win32' || Buffer.byteLength(command, 'utf8') < WINDOWS_INLINE_COMMAND_BYTES) {
    return { command, cleanup: async () => {} }
  }
  // argv 原本拒绝 NUL；不能让文件传输将它当提前结束，静默执行命令前缀。
  if (command.includes('\0')) throw new Error('Bash 命令不能含 NUL 字符')
  if (signal?.aborted) throw new Error('aborted')
  const temporary = await mkdtemp(join(tmpdir(), 'cogent-bash-command-'))
  const script = join(temporary, 'command.sh')
  const cleanup = async (): Promise<void> => {
    // 只回收本次创建的单个传输文件和空目录，不递归删除命令可能额外写入的用户文件。
    await rm(script, { force: true })
    await rmdir(temporary).catch(() => {})
  }
  try {
    // read -d '' 保留完整 UTF-8 和尾部换行，NUL 仅为传输终止符；子命令仍从原有关闭的 stdin 读取。
    await writeFile(script, command + '\0', { encoding: 'utf8', mode: 0o600 })
    if (signal?.aborted) {
      await cleanup()
      throw new Error('aborted')
    }
    const quoted = "'" + script.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
    // 不 source 文件、不用 bash -s：eval 保留 -c 的 $0、位置参数与顶层 return 行为。
    // eval 的参数先展开，再清掉内部变量；原始命令不会携带在进程 argv 或新的子进程环境中。
    const bootstrap = `IFS= read -r -d '' __COGENT_BASH_COMMAND < ${quoted} && eval -- 'unset __COGENT_BASH_COMMAND;'"$__COGENT_BASH_COMMAND"`
    return { command: bootstrap, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

const execCogentBash: BashOperations['exec'] = async (command, directory, options) => {
  const operations = createLocalBashOperations({ shellPath: resolveCogentBash() })
  const prepared = await prepareWindowsCommandFile(command, options.signal)
  try {
    return await operations.exec(prepared.command, directory, options)
  } finally {
    await prepared.cleanup()
  }
}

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

/** 规范化 Bash 子进程环境：剥离启动钩子、调整 Windows MSYS/项目 PATH、固定 UTF-8 与可写临时目录。 */
export function applyCogentBashEnv(source: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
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
    ...(existsSync(join(cwd, '.venv', 'pyvenv.cfg')) ? [join(cwd, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin')] : []),
    join(cwd, 'node_modules', '.bin')
  ].filter(existsSync)
  // 专用入口不受项目同名脚本覆盖；裸解释器/项目 CLI 优先使用当前工作目录的环境。
  const dedicatedBin = env.COGENT_PYTHON ? dirname(env.COGENT_PYTHON) : undefined
  env[pathKey] = [...new Set([...(dedicatedBin ? [dedicatedBin] : []), ...projectBins, ...entries])].join(delimiter)
  return env
}

const BACKGROUND_BASH_NOTE = '\n\nFor long builds, tests or dev servers, set run_in_background: true and keep the command in the foreground (no &, nohup or daemon flags). Save the jobId. To stop or restart a managed service, use shell_stop with that jobId instead of killing a PID. An explicit timeout terminates the command in either mode.'

const backgroundBashParams = Type.Object({
  command: Type.String({ description: 'Bash command to execute' }),
  timeout: Type.Optional(Type.Number({ description: 'Timeout in seconds (optional; kills the command when reached)' })),
  run_in_background: Type.Optional(Type.Boolean({ description: 'Run as a managed background job that survives turn completion (desktop main sessions only)' }))
})

export function createCogentBashTool(cwd: string, background?: BackgroundBashPort): ToolDefinition {
  const base = createBashToolDefinition(cwd, {
    operations: {
      exec: execCogentBash
    },
    spawnHook: context => ({ ...context, env: applyCogentBashEnv(context.env, context.cwd) })
  })
  if (background === undefined) {
    return defineTool({
      ...base,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        // 即使非桌面/子会话/关闭试用开关时工具声明中无此字段，仍显式拒绝强行传入的后台请求，避免静默降级为前台执行。
        if ((params as { run_in_background?: unknown }).run_in_background === true) {
          throw new Error('后台 Shell 作业仅允许受信桌面主会话发起')
        }
        return base.execute(toolCallId, params, signal, onUpdate, ctx)
      }
    })
  }
  return defineTool({
    ...base,
    description: base.description + BACKGROUND_BASH_NOTE,
    parameters: backgroundBashParams,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const input = params
      if (input.run_in_background === true) {
        if (!background.isAllowed()) {
          throw new Error('后台 Shell 作业仅允许受信桌面主会话发起')
        }
        const timeoutSec = input.timeout
        if (timeoutSec !== undefined && (typeof timeoutSec !== 'number' || !Number.isFinite(timeoutSec) || timeoutSec <= 0)) {
          throw new Error('timeout 必须是大于 0 的秒数')
        }
        const started = await background.start({
          callId: toolCallId,
          command: input.command,
          cwd: ctx.cwd,
          ...(timeoutSec !== undefined && { timeoutSec }),
          ...(signal !== undefined && { signal })
        })
        if (started.isError) {
          throw new Error(started.text)
        }
        return {
          content: [{ type: 'text', text: started.text }],
          details: started.details
        }
      }
      return base.execute(toolCallId, { command: input.command, ...(input.timeout !== undefined && { timeout: input.timeout }) }, signal, onUpdate, ctx)
    }
  })
}
