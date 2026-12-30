/** 评测环境允许列表隔离器：从空对象构造子进程环境，绝不展开 process.env。 */
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WINDOWS_SYSTEM_ALLOWLIST = [
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'PATH',
  'Path',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
] as const

const POSIX_SYSTEM_ALLOWLIST = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TERM',
  'SHELL',
] as const

export interface IsolatedPaths {
  rootDir: string
  homeDir: string
  cogentHomeDir: string
  piAgentDir: string
  tempDir: string
  workspaceDir: string
  evidenceDir: string
}

export function createIsolatedPaths(prefix = 'cogent-eval-', workspaceOverride?: string, artifactDir?: string): IsolatedPaths {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  const homeDir = join(rootDir, 'home')
  const cogentHomeDir = join(rootDir, 'cogent-home')
  const piAgentDir = join(cogentHomeDir, 'pi')
  const tempDir = join(rootDir, 'tmp')
  const workspaceDir = workspaceOverride ?? join(rootDir, 'workspace')
  const evidenceDir = artifactDir ?? join(rootDir, 'evidence')

  for (const dir of [homeDir, cogentHomeDir, piAgentDir, tempDir, workspaceDir, evidenceDir]) {
    mkdirSync(dir, { recursive: true })
  }
  return { rootDir, homeDir, cogentHomeDir, piAgentDir, tempDir, workspaceDir, evidenceDir }
}

export interface AllowlistEnvOptions {
  paths: IsolatedPaths
  hostEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  offline?: boolean
  backgroundShell?: boolean
  bundledResources?: {
    skillsDir?: string
    pluginsDir?: string
    htmlRenderDir?: string
    runtimeResourcesDir?: string
  }
}

/**
 * 从空环境构造 Host 子进程环境：
 * - 严禁展开 process.env；
 * - 严禁透传长期密钥或伪设 COGENT_DESKTOP_USER_DATA；
 * - HOME / USERPROFILE / COGENT_HOME / PI_CODING_AGENT_DIR 全部指向本次试验独享目录。
 */
export function buildAllowlistEnv(options: AllowlistEnvOptions): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const source = options.hostEnv ?? process.env
  const env: NodeJS.ProcessEnv = {}

  const keys = platform === 'win32' ? WINDOWS_SYSTEM_ALLOWLIST : POSIX_SYSTEM_ALLOWLIST
  for (const key of keys) {
    const val = source[key]
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val
    }
  }

  env.HOME = options.paths.homeDir
  env.USERPROFILE = options.paths.homeDir
  env.COGENT_HOME = options.paths.cogentHomeDir
  env.PI_CODING_AGENT_DIR = options.paths.piAgentDir
  env.TMP = options.paths.tempDir
  env.TEMP = options.paths.tempDir
  env.TMPDIR = options.paths.tempDir
  env.COGENT_HTTP_RPC = '0'
  env.COGENT_HTTP_HOST = '127.0.0.1'
  env.COGENT_HTTP_PORT = '0'
  env.LANG = env.LANG ?? 'en_US.UTF-8'
  env.NODE_ENV = 'production'

  if (options.offline === true) {
    env.PI_OFFLINE = '1'
  }
  if (options.backgroundShell === true) {
    env.COGENT_BACKGROUND_SHELL = '1'
  }

  const res = options.bundledResources
  if (res?.skillsDir) env.COGENT_BUNDLED_SKILLS_DIR = res.skillsDir
  if (res?.pluginsDir) env.COGENT_BUNDLED_PLUGINS_DIR = res.pluginsDir
  if (res?.htmlRenderDir) env.COGENT_HTML_RENDER_DIR = res.htmlRenderDir
  if (res?.runtimeResourcesDir) env.COGENT_RUNTIME_RESOURCES_DIR = res.runtimeResourcesDir

  return env
}

/** 检测给定文本或环境快照是否泄露任何合成标记，绝不把完整环境写入报告。 */
export function findLeakedMarkers(haystacks: readonly string[], markers: readonly string[]): string[] {
  if (markers.length === 0) return []
  const leaked = new Set<string>()
  for (const marker of markers) {
    if (!marker) continue
    for (const text of haystacks) {
      if (text.includes(marker)) {
        leaked.add(marker)
        break
      }
    }
  }
  return [...leaked]
}
