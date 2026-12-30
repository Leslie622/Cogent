/**
 * 后台 Shell 专用环境构建（docs/计划/后台Shell作业方案.md §3 准入与环境）。
 * 先用 subprocessEnvironment 过滤宿主凭据，再共用前台的 Bash 规范化逻辑；
 * 不注入宿主整表，也不暴露 PI_* 会话元数据。前台 Bash 本期不收紧。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { subprocessEnvironment } from '../../../node/subprocess-environment'
import { applyCogentBashEnv, resolveCogentBash } from '../bash-execution'

export function resolveWindowsJobPython(hostEnv: NodeJS.ProcessEnv = process.env): string {
  const explicit = hostEnv.COGENT_SHELL_PYTHON
  const toolchainRoot = hostEnv.COGENT_TOOLCHAIN_DIR ?? (hostEnv.COGENT_RUNTIME_RESOURCES_DIR
    ? join(hostEnv.COGENT_RUNTIME_RESOURCES_DIR, 'toolchain', 'win-x64') : undefined)
  const candidates = [
    ...(explicit !== undefined ? [explicit] : []),
    ...(toolchainRoot !== undefined ? [join(toolchainRoot, 'python', 'python.exe')] : []),
    ...(hostEnv.COGENT_PYTHON !== undefined ? [hostEnv.COGENT_PYTHON] : [])
  ]
  const found = candidates.find((candidate) =>
    candidate.length > 0 && !/[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(candidate) && existsSync(candidate)
  )
  if (found === undefined) {
    throw new Error('未找到随包 Python，无法建立 Windows Job Object 托管；后台 Shell 已拒绝启动（前台 Bash 仍可用）')
  }
  return found
}

export function buildBackgroundShellEnv(cwd: string, hostEnv: NodeJS.ProcessEnv = process.env): {
  shellPath: string
  env: Record<string, string>
} {
  const shellPath = resolveCogentBash(hostEnv)
  const filtered = subprocessEnvironment(hostEnv)
  // applyCogentBashEnv 内部会按 COGENT_BASH / COGENT_BASH_PATH 解析 Git 目录；
  // 若宿主只设了 COGENT_BASH_PATH（未在白名单），临时携带供解析后再剥离非白名单键。
  const input: NodeJS.ProcessEnv = hostEnv.COGENT_BASH_PATH !== undefined
    ? { ...filtered, COGENT_BASH_PATH: hostEnv.COGENT_BASH_PATH }
    : filtered
  const normalized = applyCogentBashEnv(input, cwd)
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(normalized)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (upper.startsWith('PI_') || upper === 'COGENT_BASH_PATH' || upper === 'COGENT_SHELL_PYTHON') continue
    result[key] = value
  }
  return { shellPath, env: result }
}
