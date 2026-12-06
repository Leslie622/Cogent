/**
 * 插件座契约（docs/模块/插件座.md & docs/计划/插件座实现.md §4）：开放插件分发层的
 * 类型、方法与事件；不依赖协议 SDK 或 Electron。
 *
 * 身份分离（§4.2）：展示用 rawName/rawVersion 绝不拼磁盘路径；安装身份 pluginId
 * 按来源分域（bundled:<name> | local:<name> | dev:<rootHash8>:<name>）；不可变缓存键
 * storageKey = v-<slug>-<sha12>；MCP 注册名 plugin__<sanitizedName>_<idHash6>__<server>。
 */
import type { McpServerDef } from './mcp'

export type PluginSourceKind = 'bundled' | 'local' | 'dev'
export type PluginManifestFormat = 'agent-plugins-1.0' | 'claude-compat' | 'codex-compat' | 'zcode-compat'
export type PluginDiagnosticLevel = 'error' | 'warn'

/** 组件级诊断：error = 该组件被隔离跳过（包仍可用）；warn = 仍可用但有规范提示 */
export interface PluginDiagnostic {
  level: PluginDiagnosticLevel
  /** 缺省 = 包级诊断（manifest 本身） */
  component?: 'manifest' | 'skills' | 'agents' | 'mcp' | 'surface' | 'storage'
  code: string
  message: string
}

export interface PluginSkillComponent {
  /** 原始短名（≤ 64，不改写 SKILL.md 的 name） */
  name: string
  /** 限定引用 `<pluginId>:<name>`（≤ 200），供 skill 工具 / agent.submit.skills 精确寻址 */
  qualifiedRef: string
  /** 技能目录绝对路径 */
  dir: string
}

/** 插件携带的子智能体定义（`agents/*.md`；Cogent 自有扩展，Agent Plugins 1.0.0 没有此组件） */
export interface PluginAgentComponent {
  /** 原始短名（frontmatter.name，缺省取文件名） */
  name: string
  /** 限定名 `<pluginId>:<name>`：`subagent_type` 与 `/agent:` 点名用它，裸名在全部插件里唯一时可省略插件前缀 */
  qualifiedRef: string
  description?: string
  /** 定义文件绝对路径 */
  path: string
}

export interface PluginMcpComponent {
  /** 包内声明的原始 server 键 */
  serverKey: string
  /** 合并进 McpConfigStore 的注册名：plugin__<sanitizedName>_<idHash6>__<server> */
  registeredName: string
  /** global = 所有项目共享一条连接；workspace = 按 (pluginId, server, workspaceKey) 归池 */
  isolation: 'global' | 'workspace'
  /** 仅命令/URL 一行摘要供列表展示；完整定义经 plugins.read */
  detail: string
}

export interface PluginSurface {
  id: string
  title: string
  serverName: string
  resourceUri: string
  extensions?: string[]
}

/** 插件合并视图行（bundled + 已装 + 项目 dirs） */
export interface PluginDescriptor {
  pluginId: string
  sourceKind: PluginSourceKind
  manifestFormat: PluginManifestFormat
  name: string
  version?: string
  description?: string
  author?: string
  license?: string
  /** local 的不可变版本目录键；bundled/dev 缺省 */
  storageKey?: string
  /** realpathSync.native 后的包根 */
  root: string
  /** 持久数据目录 ${PLUGIN_DATA}（升级保留、卸载默认保留） */
  dataDir: string
  skills: PluginSkillComponent[]
  /** 插件 `agents/` 目录下的子智能体定义；没有时为空数组（旧 Host 不带此字段） */
  agents?: PluginAgentComponent[]
  mcpServers: PluginMcpComponent[]
  surfaces: PluginSurface[]
  diagnostics: PluginDiagnostic[]
  /** 两级启停求值后的生效值（技能/MCP/面板仅在下一回合边界热生效） */
  enabled: boolean
  userDisabled: boolean
  /** 项目级 enabledById 显式覆盖 */
  override?: boolean
  /**
   * 当前项目尚未受信的插件 MCP（dev 来源需要项目显式审阅）：缺省 = 无待审或已受信。
   * snapshotSha256 供 plugins.trust.decide 原样回传。
   */
  pendingTrust?: { snapshotSha256: string; servers: Array<{ name: string; type: 'stdio' | 'http' | 'sse'; detail: string; envKeys: string[]; headerKeys: string[] }> }
  /** bundled 随签名应用分发视为内置可信 */
  builtin: boolean
  /** bundled 只支持禁用；local/dev 可卸载 */
  uninstallable: boolean
}

export interface PluginListResult {
  plugins: PluginDescriptor[]
  /** 索引 / 状态文件 / 开发目录的读取诊断（不炸列表逐条带回） */
  errors: string[]
}

/** plugins.read：完整 MCP 定义回填（含 env/headers 键名，值仍来自原包） */
export interface PluginDetail extends PluginDescriptor {
  mcpDefs: Array<{ serverKey: string; registeredName: string; def: McpServerDef }>
}

export interface PluginSetEnabledParams {
  pluginId: string
  scope: 'user' | 'project'
  /** scope=project 时必填 */
  cwd?: string
  value: 'enabled' | 'disabled' | 'inherit'
}

export interface PluginUninstallParams {
  pluginId: string
  /** 显式勾选才清理 data/<safePluginId>/ */
  deleteData?: boolean
}

/** 仅壳内：主进程原生选择器选目录 / ZIP 后直调 Host，renderer 不传任意磁盘路径 */
export interface PluginInstallParams {
  sourcePath: string
}

export interface PluginInstallResult {
  pluginId: string
  storageKey: string
  version?: string
  skills: string[]
  /** 插件携带的子智能体限定名；旧 Host 不带此字段 */
  agents?: string[]
  mcpServers: string[]
  diagnostics: PluginDiagnostic[]
}

export interface PluginRevealResult {
  dir: string
}

export interface PluginTrustDecideParams {
  projectId: string
  cwd: string
  pluginId: string
  snapshotSha256: string
  decision: 'trust' | 'reject'
}

export interface PluginMethods {
  /** 合并视图：缺省 = bundled + 已装；带 cwd = 叠加项目 dirs 与项目启停 */
  'plugins.list': { params: { cwd?: string; projectId?: string }; result: PluginListResult }
  'plugins.read': { params: { pluginId: string; cwd?: string; projectId?: string }; result: PluginDetail }
  'plugins.setEnabled': { params: PluginSetEnabledParams; result: { ok: true } }
  'plugins.uninstall': { params: PluginUninstallParams; result: { ok: true } }
  /** 重扫项目开发目录（dirs 内容变更后手动刷新） */
  'plugins.refreshDevDir': { params: { cwd?: string }; result: { ok: true } }
  /** 针对项目已登记 plugin-source 的 MCP 信任裁决 */
  'plugins.trust.decide': { params: PluginTrustDecideParams; result: { ok: true } }
  /** 仅壳内（main/ipc/plugins.ts handleTrusted） */
  'plugins.install': { params: PluginInstallParams; result: PluginInstallResult }
  /** 仅壳内：核验并返回插件根真实路径供 shell.openPath（dev 来源需带 cwd） */
  'plugins.revealTarget': { params: { pluginId: string; cwd?: string }; result: PluginRevealResult }
}

export interface PluginEvents {
  'plugins.changed': { reason: 'install' | 'uninstall' | 'enabled' | 'disabled' | 'refresh' | 'trust'; pluginId?: string }
}
