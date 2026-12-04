/**
 * MCP 连接瞬间的配置展开与子进程环境隔离（docs/计划/MCP座升级实现.md §4.1.2、
 * docs/计划/插件座实现.md §3.1）。
 *
 * 唯一解析入口 `resolveMcpEntryForRuntime` → { def, secrets }：建连、重连、probe、
 * oauthAuthorized 与 mcp-handlers 的 authDef 全部共用，脱敏值由本次展开直接收集，
 * 禁止事后对 transportFields 重扫 `expandMcpValue`。
 *
 * 按配置来源隔离两套展开语义（结果标记已解析，严禁二次求值）：
 * - cogent-env（用户/项目自有 mcp.json）：沿用 template-vars 单遍 + `${workspaceFolder}` /
 *   `${env:NAME}` 展开，未知占位符报错；替换值与默认值中的 `${...}` 保持字面量。
 * - agent-plugin-1.0 / compat-plugin（原生插件 mcp.json 与三类兼容格式）：**仅**在 args、
 *   env 值与 cwd 中非递归替换包根/数据目录别名（PLUGIN_ROOT / PLUGIN_DATA 及格式别名）；
 *   未知 `${...}` 原样保留为字面量，绝不报错也绝不送入通用环境变量展开；command、url、
 *   headers 绝不展开。跳过通用模板展开 ≠ 跳过环境隔离：stdio 仍经 sanitizeMcpHostEnvironment。
 */
import { isAbsolute, normalize, resolve, sep } from 'node:path'
import type { McpServerDef } from '../../../protocol'
import { isInsideDirectory, type PluginVariableAliases } from '../plugins/manifest'
import type { CogentMcpEntry } from './config'
import { subprocessEnvironment } from '../../../node/subprocess-environment'

export interface McpPluginContext {
  /** realpathSync.native 后的包根 */
  root: string
  /** ~/.cogent/plugins/data/<safePluginId> */
  data: string
  aliases: PluginVariableAliases
  /** 仅 isolation: 'workspace' 时由 Host 注入经核实的工作区根（可用于 cwd 与 ZCODE_PROJECT_DIR 别名） */
  projectDir?: string
  /** 包内声明的原始 server 键（诊断用） */
  serverKey: string
}

export interface McpEnvironmentContext {
  projectDir?: string
  env?: NodeJS.ProcessEnv
  /** 存在即走插件变量展开路径，禁止进入通用环境变量展开 */
  plugin?: McpPluginContext
}

export interface McpResolvedEntry { def: McpServerDef; secrets: string[] }

/** 配置保护与子进程隔离共用：含 AWS access key、Google credentials 与会话 cookie。 */
export const MCP_SENSITIVE_ENV = /(API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIALS?|PRIVATE_KEY|ACCESS_KEY(?:_ID)?|SESSION_COOKIE)$/i
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** 提取最外层 `${...}`；嵌套只算一层（与 template-vars 单遍合同一致） */
const PLACEHOLDER = /\$\{([^${}]+)\}/g

/** 只扫描原始输入，替换值和默认值即使含 ${...} 也保持字面量；collect 收集本次真正替换出的值。 */
export function expandMcpValue(value: string, context: McpEnvironmentContext): string {
  return expandMcpEnvironmentValue(value, context).text
}

function expandMcpEnvironmentValue(value: string, context: McpEnvironmentContext): { text: string; substituted: string[] } {
  const environment = context.env ?? process.env
  const substituted: string[] = []
  let output = ''
  let offset = 0
  while (offset < value.length) {
    const start = value.indexOf('${', offset)
    if (start === -1) return { text: output + value.slice(offset), substituted }
    output += value.slice(offset, start)
    let end = start + 2
    let depth = 1
    for (; end < value.length; end++) {
      if (value[end] === '$' && value[end + 1] === '{') {
        depth++
        end++
      } else if (value[end] === '}' && --depth === 0) {
        break
      }
    }
    if (depth !== 0) throw new Error('MCP_INVALID_TEMPLATE:unterminated placeholder')
    const token = value.slice(start + 2, end)
    if (token === 'workspaceFolder' || token === 'COGENT_PROJECT_DIR') {
      if (context.projectDir === undefined) throw new Error('MCP_MISSING_PROJECT')
      output += context.projectDir
    } else {
      const expression = token.startsWith('env:') ? token.slice(4) : token
      const defaultIndex = expression.indexOf(':-')
      const name = defaultIndex === -1 ? expression : expression.slice(0, defaultIndex)
      if (!ENV_NAME.test(name)) throw new Error('MCP_INVALID_TEMPLATE: 不支持的变量语法，请改用 ${env:ENV_VAR} 并配置对应环境变量')
      const environmentValue = environment[name]
      if (defaultIndex !== -1 && (environmentValue === undefined || environmentValue === '')) {
        output += expression.slice(defaultIndex + 2)
      } else {
        if (environmentValue === undefined) throw new Error(`MCP_MISSING_ENV:${name}`)
        output += environmentValue
        substituted.push(environmentValue)
      }
    }
    offset = end + 1
  }
  return { text: output, substituted }
}

/**
 * 插件变量单遍展开：只认 aliases 中列出的名字；未知 `${...}` 原样保留为字面量（不报错、不二次求值）。
 * `String.replace` 对全局正则在原串上推进且替换值不再参与匹配，替换值中的 `${...}` 天然保持字面量。
 */
export function expandPluginValue(value: string, plugin: McpPluginContext): string {
  return value.replace(PLACEHOLDER, (whole, token: string) => {
    if (plugin.aliases.root.includes(token)) return plugin.root
    if (plugin.aliases.data.includes(token)) return plugin.data
    if (plugin.projectDir !== undefined && plugin.aliases.project.includes(token)) return plugin.projectDir
    return whole
  })
}

/** 传输层必须使用本函数给出的完整 env，不能在其后重新叠加 process.env。 */
export function sanitizeMcpHostEnvironment(environment: NodeJS.ProcessEnv, sanitize = true): Record<string, string> {
  if (sanitize) return subprocessEnvironment(environment)
  return Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

function applyEnvAndSanitize(definition: Extract<McpServerDef, { type: 'stdio' }>, context: McpEnvironmentContext, expand: (value: string) => string): Record<string, string> {
  const environment = sanitizeMcpHostEnvironment(context.env ?? process.env, definition.sanitizeHostEnv !== false)
  for (const [name, value] of Object.entries(definition.env ?? {})) {
    // Windows 的环境键不区分大小写，先清掉继承的不同拼写，避免 Node 只选中旧键。
    if (process.platform === 'win32') {
      for (const inherited of Object.keys(environment)) {
        if (inherited.toLowerCase() === name.toLowerCase()) delete environment[inherited]
      }
    }
    environment[name] = expand(value)
  }
  return environment
}

function httpDefinition<T extends Extract<McpServerDef, { type: 'http' | 'sse' }>>(definition: T, expand: (value: string) => string): T {
  const url = expand(definition.url)
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new Error('MCP_INVALID_URL')
  return {
    ...definition,
    url,
    ...(definition.headers !== undefined && { headers: Object.fromEntries(Object.entries(definition.headers).map(([name, value]) => [name, expand(value)])) }),
    ...(definition.oauth !== undefined && {
      oauth: {
        ...definition.oauth,
        ...(definition.oauth.clientSecret !== undefined && { clientSecret: expand(definition.oauth.clientSecret) })
      }
    })
  }
}

/**
 * cogent-env 路径：只展开连接参数，原定义及其 source/摘要不受影响，返回值不得用于 UI 或日志。
 * 保留给测试与旧调用方；建连链路统一走 resolveMcpEntryForRuntime。
 */
export function resolveMcpEnvironment(definition: McpServerDef, context: McpEnvironmentContext): McpServerDef {
  return resolveMcpEntryForRuntime(definition, context).def
}

/**
 * 插件 stdio 的 command / cwd 路径规则（Agent Plugins 1.0.0 §7.2 / §9.2）：
 * - command 以 ./ 开头 → 相对包根，必须落在包根内；裸命令名按系统/受管 PATH 解析；其余拒绝；
 * - cwd 合法形式 ./… | ${PLUGIN_ROOT}[/…] | ${PLUGIN_DATA}[/…]（及格式别名）；缺省包根；
 *   展开后必须严格落在包根或数据目录内（拒绝 .. 与符号链接逃逸）。
 */
function resolvePluginPaths(definition: Extract<McpServerDef, { type: 'stdio' }>, plugin: McpPluginContext): { command: string; cwd: string } {
  const command = definition.command.trim()
  if (command.startsWith('./') || command.startsWith('.\\')) {
    const resolved = resolve(plugin.root, command)
    if (!isInsideDirectory(plugin.root, resolved)) throw new Error(`MCP_PLUGIN_COMMAND_ESCAPE: ${plugin.serverKey} command 逃逸包根`)
    return { command: resolved, cwd: resolvePluginCwd(definition.cwd, plugin) }
  }
  if (command.length === 0 || isAbsolute(command) || /[\\/]/.test(command)) {
    throw new Error(`MCP_INVALID_COMMAND: ${plugin.serverKey} command 须为包内 ./ 相对路径或裸命令名`)
  }
  return { command, cwd: resolvePluginCwd(definition.cwd, plugin) }
}

function resolvePluginCwd(cwd: string | undefined, plugin: McpPluginContext): string {
  if (cwd === undefined || cwd.trim().length === 0) return plugin.root
  const expanded = expandPluginValue(cwd.trim(), plugin)
  // 别名不可用（如全局共享服务写 ${ZCODE_PROJECT_DIR}）时占位符原样保留：路径字段不允许悬空占位符
  if (/\$\{[^}]*\}/.test(expanded)) throw new Error(`MCP_PLUGIN_CWD_UNRESOLVED: ${plugin.serverKey} cwd 含未解析的占位符（${cwd.trim()}）`)
  const within = [plugin.root, plugin.data, ...(plugin.projectDir !== undefined ? [plugin.projectDir] : [])]
  const candidate = isAbsolute(expanded) ? normalize(expanded) : resolve(plugin.root, expanded)
  // 词法 .. 段一律拒绝（即便归一后仍在根内），避免以可变链接绕过 realpath 校验
  if (expanded.split(/[\\/]/).includes('..')) throw new Error(`MCP_PLUGIN_CWD_ESCAPE: ${plugin.serverKey} cwd 含 ..`)
  if (!within.some((dir) => isInsideDirectory(dir, candidate) || sameDirectory(dir, candidate))) {
    throw new Error(`MCP_PLUGIN_CWD_ESCAPE: ${plugin.serverKey} cwd 须位于包根或插件数据目录内`)
  }
  return candidate
}

function sameDirectory(left: string, right: string): boolean {
  const a = left.endsWith(sep) ? left : `${left}${sep}`
  const b = right.endsWith(sep) ? right : `${right}${sep}`
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** 统一解析入口：按来源分流展开，同时产出脱敏值（只列真正展开/声明的敏感值）。 */
export function resolveMcpEntryForRuntime(definition: McpServerDef, context: McpEnvironmentContext): McpResolvedEntry {
  const plugin = context.plugin
  if (definition.type === 'stdio') {
    if (plugin !== undefined) {
      const environment = applyEnvAndSanitize(definition, context, (value) => expandPluginValue(value, plugin))
      const { command, cwd } = resolvePluginPaths(definition, plugin)
      // Host 权威注入路径变量（不可被包内 env 覆写；只有 workspace 隔离服务才拿到 COGENT_WORKSPACE_ROOT）
      environment.COGENT_PLUGIN_ROOT = plugin.root
      environment.COGENT_PLUGIN_DATA = plugin.data
      if (plugin.projectDir !== undefined) environment.COGENT_WORKSPACE_ROOT = plugin.projectDir
      else delete environment.COGENT_WORKSPACE_ROOT
      const secrets: string[] = []
      for (const [name, value] of Object.entries(environment)) if (MCP_SENSITIVE_ENV.test(name)) secrets.push(value)
      const def: McpServerDef = {
        ...definition,
        command,
        ...(definition.args !== undefined && { args: definition.args.map((arg) => expandPluginValue(arg, plugin)) }),
        cwd,
        env: environment
      }
      return { def, secrets }
    }
    const substituted: string[] = []
    const expand = (value: string): string => {
      const result = expandMcpEnvironmentValue(value, context)
      substituted.push(...result.substituted)
      return result.text
    }
    const environment = applyEnvAndSanitize(definition, context, expand)
    const command = expand(definition.command)
    if (command.trim() === '') throw new Error('MCP_INVALID_COMMAND')
    const cwd = definition.cwd === undefined ? undefined : expand(definition.cwd)
    return {
      def: {
        ...definition,
        command,
        ...(definition.args !== undefined && { args: definition.args.map(expand) }),
        ...(cwd !== undefined && { cwd: isAbsolute(cwd) ? cwd : resolve(context.projectDir ?? process.cwd(), cwd) }),
        env: environment
      },
      // 环境占位符不一定使用 *_TOKEN 名；诊断脱敏必须覆盖所有展开值 + 命中敏感名的 env 值。
      secrets: [...substituted, ...Object.entries(environment).filter(([name]) => MCP_SENSITIVE_ENV.test(name)).map(([, value]) => value)]
    }
  }
  if (plugin !== undefined) {
    // 插件 http：url / headers / clientSecret 一律字面量，只校验 URL 形状
    const secrets: string[] = [...Object.values(definition.headers ?? {})]
    if (definition.oauth?.clientSecret !== undefined) secrets.push(definition.oauth.clientSecret)
    return { def: httpDefinition(definition, (value) => value), secrets }
  }
  const substituted: string[] = []
  const expand = (value: string): string => {
    const result = expandMcpEnvironmentValue(value, context)
    substituted.push(...result.substituted)
    return result.text
  }
  const def = httpDefinition(definition, expand)
  return {
    def,
    secrets: [...substituted, ...Object.values(def.headers ?? {}), ...(def.oauth?.clientSecret === undefined ? [] : [def.oauth.clientSecret])]
  }
}

/** 任意连接字段依赖项目占位符或相对 cwd，便不得全局复用。 */
export function dependsOnProject(definition: McpServerDef): boolean {
  if (definition.type === 'stdio' && definition.cwd !== undefined && !isAbsolute(definition.cwd)) return true
  return /\$\{(?:workspaceFolder|COGENT_PROJECT_DIR)\}/.test(JSON.stringify(definition))
}

/**
 * 条目 → 解析上下文（建连、重连、probe、oauthAuthorized、authDef 共用）：插件来源只有声明
 * workspace 隔离的服务才拿到工作区根；全局共享服务绝不借首个会话的 cwd。
 */
export function contextForEntry(entry: Pick<CogentMcpEntry, 'plugin'>, projectDir: string | undefined): McpEnvironmentContext {
  const context: McpEnvironmentContext = { projectDir }
  const source = entry.plugin
  if (source !== undefined) {
    context.plugin = {
      root: source.root, data: source.dataDir, aliases: source.aliases, serverKey: source.serverKey,
      ...(source.isolation === 'workspace' && projectDir !== undefined && { projectDir })
    }
  }
  return context
}
