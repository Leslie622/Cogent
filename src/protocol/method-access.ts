/**
 * RPC 方法访问控制单源表：编译期强制覆盖 ProtocolMethods 的每一个方法。
 *
 * 设计：
 * - httpScope 缺省表示拒绝经 HTTP/WS 访问（仅 stdio/壳内可用），新增本地方法不会意外暴露到网络；
 * - rendererAllowed 表示是否允许主窗口/控制台经 engine:request 通用代理调用（审批/凭据写/provider 同步走专属 IPC）；
 * - http/server.ts 与 electron/main/ipc/engine.ts 均由此表派生，消除多处手抄白名单漂移。
 */
import type { ProtocolMethods } from './registry'
import type { TokenScope } from './auth'

export interface MethodAccessSpec {
  readonly httpScope?: TokenScope
  readonly rendererAllowed: boolean
}

export const METHOD_ACCESS = {
  // ———— 生命周期与握手 ————
  'host.shutdown': { rendererAllowed: false },
  'office.print.result': { rendererAllowed: false },
  'im.session.state': { rendererAllowed: false },
  'im.session.result': { rendererAllowed: false },
  initialize: { httpScope: 'readonly', rendererAllowed: false },
  'capability.issue': { httpScope: 'admin', rendererAllowed: false },
  'capability.revoke': { rendererAllowed: false },

  // ———— 业务配置与凭据 ————
  'session.defaults.get': { httpScope: 'readonly', rendererAllowed: true },
  'session.defaults.set': { httpScope: 'admin', rendererAllowed: true },
  'providers.custom.get': { httpScope: 'readonly', rendererAllowed: false },
  'providers.custom.sync': { rendererAllowed: false },
  'credentials.list': { httpScope: 'readonly', rendererAllowed: true },
  'credentials.set': { rendererAllowed: false },
  'credentials.remove': { rendererAllowed: false },
  'models.list': { httpScope: 'readonly', rendererAllowed: true },
  'models.test': { httpScope: 'write', rendererAllowed: true },
  'models.discover': { rendererAllowed: true },
  // 用量账本：只读票据可读汇总与标题（暴露面与 session.list 同级）；重建仅管理命令。
  'usage.summary': { httpScope: 'readonly', rendererAllowed: true },
  'usage.sessions': { httpScope: 'readonly', rendererAllowed: true },
  'usage.rebuild': { httpScope: 'admin', rendererAllowed: false },

  // ———— 会话与检索 ————
  'session.list': { httpScope: 'readonly', rendererAllowed: true },
  'session.listArchived': { httpScope: 'readonly', rendererAllowed: true },
  // 草稿存在性只供桌面壳侧栏提示；不暴露到 HTTP/WS。
  'session.drafts': { rendererAllowed: true },
  'session.messages': { httpScope: 'readonly', rendererAllowed: true },
  // 上下文明细只含名称与 token；原文/图片按需另取。不放开 HTTP/WS。
  'session.context': { rendererAllowed: true },
  'session.contextItem': { rendererAllowed: true },
  'session.contextText': { rendererAllowed: true },
  'session.contextImage': { rendererAllowed: true },
  'session.contextReply': { rendererAllowed: true },
  'session.search': { httpScope: 'readonly', rendererAllowed: true },
  'session.search.rebuild': { httpScope: 'admin', rendererAllowed: true },
  'session.titleSettings.get': { httpScope: 'readonly', rendererAllowed: true },
  'session.titleSettings.set': { httpScope: 'admin', rendererAllowed: true },
  'session.create': { httpScope: 'write', rendererAllowed: true },
  // 受管草稿目录的准备会落盘（mkdir），与 session.create 同为写档；renderer 不直接调，
  // 打开草稿文件导航时由主进程经 fileViews.openContext 代为准备并取回目录。
  'session.prepareDraft': { httpScope: 'write', rendererAllowed: false },
  'session.delete': { httpScope: 'write', rendererAllowed: true },
  'session.setPinned': { httpScope: 'write', rendererAllowed: true },
  'session.rename': { httpScope: 'write', rendererAllowed: true },
  // 对话回退会重写 pi 转录：只允许主窗口壳内调用，远程/只读票据一律拒绝。
  'session.rewind': { rendererAllowed: true },
  'session.archive': { httpScope: 'write', rendererAllowed: true },
  'session.setPermission': { httpScope: 'write', rendererAllowed: true },
  'session.setSelection': { httpScope: 'write', rendererAllowed: true },
  'session.setPlanMode': { httpScope: 'write', rendererAllowed: true },
  'session.compact': { httpScope: 'write', rendererAllowed: true },
  'session.continue': { httpScope: 'write', rendererAllowed: true },

  // ———— 项目 ————
  'project.list': { httpScope: 'readonly', rendererAllowed: true },
  'project.directoryTarget': { rendererAllowed: false },
  'project.create': { httpScope: 'write', rendererAllowed: true },
  'project.rename': { httpScope: 'write', rendererAllowed: true },
  'project.update': { httpScope: 'write', rendererAllowed: true },
  'project.delete': { httpScope: 'write', rendererAllowed: true },
  'project.setPinned': { httpScope: 'write', rendererAllowed: true },

  // ———— Agent 运行与人机裁决 ————
  'agent.submit': { httpScope: 'write', rendererAllowed: true },
  'agent.submitDesktop': { rendererAllowed: false },
  'agent.desktopSubmission': { rendererAllowed: false },
  'browser.control.result': { rendererAllowed: false },
  'browser.control.interrupt': { rendererAllowed: false },
  'workspace.status.result': { rendererAllowed: false },
  'workspace.status.revoke': { rendererAllowed: false },
  'im3.browser.state': { rendererAllowed: false },
  'internal.endpoints.update': { rendererAllowed: false },
  'agent.abort': { httpScope: 'write', rendererAllowed: true },
  'approval.respond': { httpScope: 'write', rendererAllowed: false },
  'question.respond': { httpScope: 'write', rendererAllowed: false },
  'plan.respond': { httpScope: 'write', rendererAllowed: false },
  // 凭据输入值只走桌面专属通道；HTTP/WS 与 renderer 通用代理均拒绝
  'secret.respond': { rendererAllowed: false },

  // ———— 观测、MCP 与技能 ————
  'inspect.entries': { httpScope: 'readonly', rendererAllowed: true },
  'inspect.entry': { httpScope: 'readonly', rendererAllowed: true },
  'mcp.list': { httpScope: 'readonly', rendererAllowed: true },
  // 管理与探测只由受信壳发起；网络 admin 也不能获得本地进程/密钥配置能力。
  'mcp.sync': { rendererAllowed: true },
  'mcp.override': { rendererAllowed: true },
  'mcp.reconnect': { rendererAllowed: true },
  'mcp.probe': { rendererAllowed: false },
  'mcp.probeConfirmed': { rendererAllowed: false },
  'mcp.trust.decide': { rendererAllowed: true },
  'mcp.oauth.login': { rendererAllowed: true },
  'mcp.oauth.completeManual': { rendererAllowed: true },
  'mcp.oauth.cancel': { rendererAllowed: true },
  'mcp.oauth.logout': { rendererAllowed: true },
  'mcp.resources.list': { httpScope: 'readonly', rendererAllowed: true },
  'mcp.resources.read': { httpScope: 'readonly', rendererAllowed: true },
  'mcp.prompts.list': { httpScope: 'readonly', rendererAllowed: true },
  'mcp.prompts.get': { httpScope: 'readonly', rendererAllowed: true },
  'mcp.elicitation.respond': { rendererAllowed: false },
  'mcp.secrets.sync': { rendererAllowed: false },
  'mcp.oauth.persistResult': { rendererAllowed: false },
  'skills.list': { httpScope: 'readonly', rendererAllowed: true },
  'skills.read': { httpScope: 'readonly', rendererAllowed: true },
  'skills.save': { rendererAllowed: true },
  'skills.delete': { rendererAllowed: true },
  'skills.setEnabled': { rendererAllowed: true },
  'skills.import': { rendererAllowed: false },
  'skills.export': { rendererAllowed: false },
  'skills.revealTarget': { rendererAllowed: false },

  // ———— 子会话座（docs/模块/子会话座.md）：读为网络只读；停止同 agent.abort 的写档；
  // 定义与配置的写只开壳内（同技能座）。子会话的审批仍只走 approval.respond 的主窗专属通道 ————
  'agents.list': { httpScope: 'readonly', rendererAllowed: true },
  'agents.read': { httpScope: 'readonly', rendererAllowed: true },
  'agents.setEnabled': { rendererAllowed: true },
  'agents.setModelOverride': { rendererAllowed: true },
  'agents.save': { rendererAllowed: true },
  'agents.delete': { rendererAllowed: true },
  'agents.revealTarget': { rendererAllowed: false },
  'agents.config.get': { httpScope: 'readonly', rendererAllowed: true },
  'agents.config.set': { rendererAllowed: true },
  'session.subagents': { httpScope: 'readonly', rendererAllowed: true },
  'session.subagentMessages': { httpScope: 'readonly', rendererAllowed: true },
  'session.subagentInterrupt': { httpScope: 'write', rendererAllowed: true },

  // ———— 插件座（docs/计划/插件座实现.md §4.5；机制见 docs/模块/插件座.md）————
  'plugins.list': { httpScope: 'readonly', rendererAllowed: true },
  'plugins.read': { httpScope: 'readonly', rendererAllowed: true },
  'plugins.setEnabled': { rendererAllowed: true },
  'plugins.uninstall': { rendererAllowed: true },
  'plugins.refreshDevDir': { rendererAllowed: true },
  'plugins.trust.decide': { rendererAllowed: true },
  // 原生选择器特权安装与打开目录：仅壳内，renderer 不传任意磁盘路径
  'plugins.install': { rendererAllowed: false },
  'plugins.revealTarget': { rendererAllowed: false },

  // ———— MCP Apps 宿主（docs/模块/MCPApps.md）：全部仅壳内，主窗口经专属 IPC 调度 ————
  'mcpApps.prepare': { rendererAllowed: false },
  'mcpApps.close': { rendererAllowed: false },
  'mcpApps.bindDraft': { rendererAllowed: false },
  'mcpApps.callTool': { rendererAllowed: false },
  'mcpApps.cancel': { rendererAllowed: false },
  'mcpApps.readResource': { rendererAllowed: false },
  'mcpApps.pageTools.sync': { rendererAllowed: false },
  'mcpApps.pageTool.respond': { rendererAllowed: false },

  // ———— 对话内 HTML 可视化（docs/计划/对话内HTML可视化实现.md）：全部仅壳内 ————
  // 展示租约与预览回执只经 Main 的专属 IPC 与私有 stdio；主窗口经 htmlRenders 专属通道申请，不走通用代理
  'htmlRenders.acquire': { rendererAllowed: false },
  'htmlRenders.release': { rendererAllowed: false },
  'htmlRenders.releaseDocument': { rendererAllowed: false },
  'htmlRenders.setTheme': { rendererAllowed: false },
  'html.preview.result': { rendererAllowed: false },
  'html.measure.result': { rendererAllowed: false },

  // ———— 附件（仅壳内） ————
  'attachments.describe': { rendererAllowed: false },
  'attachments.importPath': { rendererAllowed: false },
  'attachments.registerDirectory': { rendererAllowed: false },
  'attachments.directory': { rendererAllowed: true },
  'attachments.directoryTarget': { rendererAllowed: false },
  'attachments.releaseDirectory': { rendererAllowed: true },
  'attachments.begin': { rendererAllowed: true },
  'attachments.chunk': { rendererAllowed: true },
  'attachments.finish': { rendererAllowed: true },
  'attachments.cancel': { rendererAllowed: true },
  'attachments.release': { rendererAllowed: true },
  'attachments.exists': { rendererAllowed: true },
  'attachments.resolve': { rendererAllowed: false },
  'attachments.copyToDraft': { rendererAllowed: true },
  'attachments.draft': { rendererAllowed: true },
  'attachments.saveDraft': { rendererAllowed: true },
  'attachments.media': { rendererAllowed: true },
  'attachments.saveMedia': { rendererAllowed: true },

  // ———— 文件与产物（仅壳内） ————
  'files.resolve': { rendererAllowed: true },
  'files.readText': { rendererAllowed: true },
  'files.readChunk': { rendererAllowed: true },
  'files.parseDocument': { rendererAllowed: true },
  'files.cancel': { rendererAllowed: true },
  'files.actionTarget': { rendererAllowed: false },
  'outputs.get': { rendererAllowed: true },
  'outputs.resolve': { rendererAllowed: true },
  'changes.get': { rendererAllowed: true },
  'changes.diff': { rendererAllowed: true },

  // ———— 文件视图（走 fileViews 专属 IPC，不经通用代理或 HTTP） ————
  'fileViews.closeContext': { rendererAllowed: false },
  'fileViews.acquire': { rendererAllowed: false },
  'fileViews.readText': { rendererAllowed: false },
  'fileViews.readChunk': { rendererAllowed: false },
  'fileViews.parseDocument': { rendererAllowed: false },
  'fileViews.inspectSelection': { rendererAllowed: false },
  'fileViews.renderOfficePdf': { rendererAllowed: false },
  'fileViews.release': { rendererAllowed: false },
  'fileViews.listDirectory': { rendererAllowed: false },
  'fileViews.search': { rendererAllowed: false },
  'fileViews.cancel': { rendererAllowed: false },
  'fileViews.registerContext': { rendererAllowed: false },
  'fileViews.resetWindow': { rendererAllowed: false },
  'fileViews.releaseWindow': { rendererAllowed: false },
  'fileViews.cloneLease': { rendererAllowed: false },
  'fileViews.previewResource': { rendererAllowed: false },
  'fileViews.actionTarget': { rendererAllowed: false },

  // ———— 后台 Shell（仅桌面主窗 stdio，绝不开放 HTTP/WS/Guest） ————
  'shell.list': { rendererAllowed: true },
  'shell.output': { rendererAllowed: true },
  'shell.stop': { rendererAllowed: true }
} as const satisfies Record<keyof ProtocolMethods, MethodAccessSpec>

/** 派生给 HTTP/WS 入口的最低 scope 表；未登记 httpScope 的方法拒绝网络访问。 */
export function httpMethodMinScope(method: string): TokenScope | undefined {
  if (!Object.hasOwn(METHOD_ACCESS, method)) return undefined
  return (METHOD_ACCESS as Partial<Record<string, MethodAccessSpec>>)[method]?.httpScope
}

/** 派生给 Electron main engine:request 的 renderer 白名单集合。 */
export function rendererAllowedMethods(): ReadonlySet<string> {
  return new Set(
    Object.entries(METHOD_ACCESS)
      .filter(([, spec]) => spec.rendererAllowed)
      .map(([method]) => method)
  )
}
