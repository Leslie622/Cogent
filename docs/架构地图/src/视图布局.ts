/** 声明式列/泳道拓扑：增删节点只影响所在列或泳道，其余模块坐标保持稳定。 */
import type { ViewId } from './视图'

export interface GridSlot {
  col: number
  lane: number
}

export interface StageSpec {
  label: string
  nodes: readonly string[]
}

export interface ViewLayoutSpec {
  /** 叶子节点与紧凑行容器的逻辑 (列, 泳道) 槽位。 */
  slots: Record<string, GridSlot>
  /** 将指定容器的子节点单排横向紧凑排列，以容器整体参与外层网格。 */
  rowContainers?: Record<string, readonly string[]>
  /** 容器顶部阶段范围标题。 */
  stages?: Record<string, readonly StageSpec[]>
  /** 容器底部边界说明。 */
  notes?: Record<string, string>
  /** 泳道左侧或顶部标签（仅用于无跨行容器的平行泳道图）。 */
  laneLabels?: Record<number, string>
  /** 左侧多路汇入的目标，标签沿来源列对齐，转弯留在目标列前。 */
  mergeTargets?: readonly string[]
}

export const viewLayouts: Record<ViewId, ViewLayoutSpec> = {
  overview: {
    slots: {
      desktop: { col: 0, lane: 0 },
      nativeClients: { col: 0, lane: 1 },
      customClients: { col: 0, lane: 2 },
      externalAgent: { col: 0, lane: 3 },

      'access.stdio': { col: 1, lane: 0 },
      'access.network': { col: 1, lane: 2 },
      mcp: { col: 1, lane: 3 },

      'host.native': { col: 2, lane: 0 },
      'host.authentication': { col: 2, lane: 2 },
      'host.adapter': { col: 3, lane: 2 },

      'host.policy': { col: 4, lane: 0 },
      'host.api': { col: 5, lane: 0 },
      'host.services': { col: 6, lane: 0 },
      'host.runtime': { col: 7, lane: 0 },
      'host.provider': { col: 8, lane: 0 },
      models: { col: 9, lane: 0 },
    },
    rowContainers: {
      'host.runtime': ['host.runtime.capabilities', 'host.runtime.kernel', 'host.runtime.alternative'],
    },
    stages: {
      host: [
        { label: '接入与协议', nodes: ['host.authentication', 'host.native', 'host.adapter'] },
        { label: '业务分发', nodes: ['host.policy', 'host.api', 'host.services'] },
        { label: '内核执行', nodes: ['host.runtime'] },
        { label: '模型出口', nodes: ['host.provider'] },
      ],
    },
    notes: {
      'host.runtime': '安全边界：权限模式 · 计划 · 审批；OS 沙箱预留',
    },
  },

  desktopShell: {
    slots: {
      'desktop.renderer.ui': { col: 0, lane: 0 },
      'desktop.renderer.workspace': { col: 0, lane: 2 },
      'desktop.preload.main': { col: 1, lane: 0 },
      'desktop.preload.guest': { col: 1, lane: 2 },
      'desktop.main.ipc': { col: 2, lane: 0 },
      'desktop.main.credentials': { col: 2, lane: 1 },
      'desktop.main.browser': { col: 2, lane: 2 },
      'desktop.main.hostManager': { col: 3, lane: 0 },
      'desktop.main.toolchains': { col: 3, lane: 1 },
      'desktop.main.sandbox': { col: 3, lane: 2 },
      'desktop.main.htmlRender': { col: 3, lane: 3 },
      'access.stdio': { col: 4, lane: 0 },
      'access.network': { col: 4, lane: 3 },
    },
    notes: {
      'desktop.renderer': '无 Node 权限；仅消费 window.cogent 白名单',
      'desktop.main': '所有外部输入在 IPC 与 webview 边界强制收窄',
    },
  },

  services: {
    slots: {
      'host.api': { col: 0, lane: 1 },
      'host.services.projects': { col: 1, lane: 0 },
      'host.services.credentials': { col: 1, lane: 1 },
      'host.services.observability': { col: 1, lane: 2 },
      'host.services.sessions': { col: 2, lane: 0 },
      'host.services.configuration': { col: 2, lane: 2 },
      'host.services.plugins': { col: 1, lane: 3 },
      'host.services.mcpApps': { col: 2, lane: 3 },
      'host.services.office': { col: 3, lane: 3 },
      'host.services.htmlRenders': { col: 3, lane: 0 },
      'host.runtime.capabilities': { col: 3, lane: 2 },
    },
  },

  capabilities: {
    slots: {
      'host.services.configuration': { col: 0, lane: 1 },
      'host.runtime.capabilities.tools': { col: 1, lane: 0 },
      'host.runtime.capabilities.mcp': { col: 1, lane: 1 },
      'host.runtime.capabilities.skills': { col: 1, lane: 2 },
      'host.runtime.capabilities.hooks': { col: 2, lane: 0 },
      'host.runtime.capabilities.interaction': { col: 2, lane: 1 },
      'host.runtime.capabilities.subagents': { col: 2, lane: 2 },
      'host.runtime.kernel': { col: 3, lane: 1 },
    },
  },

  storage: {
    slots: {
      'desktop.main': { col: 0, lane: 1 },
      'host.services': { col: 0, lane: 7 },
      'host.runtime.kernel': { col: 0, lane: 12 },

      'storageRoot.shellPrefs': { col: 2, lane: 0 },
      'storageRoot.credentials': { col: 2, lane: 1 },
      'storageRoot.toolchains': { col: 2, lane: 2 },
      'storageRoot.business': { col: 2, lane: 3 },
      'storageRoot.sessions': { col: 2, lane: 4 },
      'storageRoot.plugins': { col: 2, lane: 5 },
      'storageRoot.outputs': { col: 2, lane: 6 },
      'storageRoot.inspect': { col: 2, lane: 7 },
      'storageRoot.attachments': { col: 2, lane: 8 },
      'storageRoot.searchIndex': { col: 2, lane: 9 },
      'storageRoot.usageIndex': { col: 2, lane: 10 },
      'storageRoot.subagents': { col: 2, lane: 11 },
      'storageRoot.transcript': { col: 2, lane: 12 },
      'storageRoot.htmlRenders': { col: 2, lane: 13 },
    },
    notes: {
      storageRoot: '单写者纪律：同文件禁止跨进程双写；原子写入先写 .tmp 再 rename 替换',
    },
  },

  // 1a. 身份验证与权限（逻辑版）
  flowAuth: {
    slots: {
      'flow.auth.entries.stdio': { col: 0, lane: 0 },
      'flow.auth.entries.http': { col: 0, lane: 1 },
      'flow.auth.entries.ws': { col: 0, lane: 2 },
      'flow.auth.entries.userSys': { col: 0, lane: 3 },
      'flow.auth.ticket': { col: 1, lane: 1 },
      'flow.auth.verify': { col: 2, lane: 2 },
      'flow.auth.native': { col: 3, lane: 0 },
      'flow.auth.adapter': { col: 3, lane: 2 },
      'flow.auth.scope': { col: 4, lane: 1 },
      'flow.auth.resource': { col: 5, lane: 1 },
      'flow.auth.dispatch': { col: 6, lane: 1 },
    },
    notes: {
      'flow.auth.entries': '三路实装入口共用唯一业务表，网络入口内置 1MB 帧限与并发背压护栏',
    },
  },

  // 1b. 身份验证与权限（源码调用图）
  flowAuthCode: {
    slots: {
      'flow.authCode.ipc': { col: 0, lane: 0 },
      'flow.authCode.manager': { col: 1, lane: 0 },
      'flow.authCode.httpServer': { col: 0, lane: 1 },
      'flow.authCode.capStore': { col: 1, lane: 1 },
      'flow.authCode.wsServer': { col: 0, lane: 2 },
      'flow.authCode.verifyToken': { col: 2, lane: 2 },
      'flow.authCode.parseFrame': { col: 3, lane: 1 },
      'flow.authCode.scopeGate': { col: 4, lane: 1 },
      'flow.authCode.handlers': { col: 5, lane: 1 },
    },
    laneLabels: {
      0: '桌面壳可信 IPC → Host stdio 本机管道',
      1: 'HTTP 入口 · 短票兑换 · 协议解析 · METHOD_ACCESS 门禁与分发',
      2: 'WebSocket 握手与统一恒时验签',
    },
  },

  // 2a. 消息与审批闭环（逻辑版）
  flowApproval: {
    slots: {
      'flow.approval.submit.ui': { col: 0, lane: 1 },
      'flow.approval.submit.gate': { col: 1, lane: 1 },
      'flow.approval.loop': { col: 2, lane: 1 },
      'flow.approval.matrix': { col: 3, lane: 1 },
      'flow.approval.allowFast': { col: 4, lane: 0 },
      'flow.approval.blockPlan': { col: 4, lane: 1 },
      'flow.approval.pending': { col: 4, lane: 2 },
      'flow.approval.panel': { col: 5, lane: 2 },
      'flow.approval.settle': { col: 6, lane: 1 },
      'flow.approval.stream': { col: 6, lane: 0 },
    },
    notes: {
      'flow.approval.submit': '白名单代理隔离高敏通道，Host 同步占位后立即回传运行号',
    },
  },

  // 2b. 消息与审批闭环（源码调用图）
  flowApprovalCode: {
    slots: {
      'flow.approvalCode.chat': { col: 0, lane: 0 },
      'flow.approvalCode.engineIpc': { col: 1, lane: 0 },
      'flow.approvalCode.sessionSubmit': { col: 2, lane: 0 },
      'flow.approvalCode.hookBridge': { col: 3, lane: 0 },
      'flow.approvalCode.decide': { col: 4, lane: 0 },
      'flow.approvalCode.finish': { col: 6, lane: 0 },

      'flow.approvalCode.pendingMap': { col: 4, lane: 1 },
      'flow.approvalCode.panelUi': { col: 5, lane: 1 },
      'flow.approvalCode.approvalIpc': { col: 6, lane: 1 },

      'flow.approvalCode.events': { col: 7, lane: 1 },
    },
    laneLabels: {
      0: '消息提交、双路工具拦截、五级矩阵判定与权威终态',
      1: '无超时挂起表、面板裁决、专属 approval:respond 与流式广播',
    },
  },

  // 3a. MCP 双轨机制（逻辑版）
  flowMcp: {
    slots: {
      'flow.mcpFlow.client.config': { col: 0, lane: 0 },
      'flow.mcpFlow.client.trust': { col: 1, lane: 0 },
      'flow.mcpFlow.client.connect': { col: 2, lane: 0 },
      'flow.mcpFlow.client.guard': { col: 3, lane: 0 },

      'flow.mcpFlow.server.access': { col: 0, lane: 1 },
      'flow.mcpFlow.server.entry': { col: 1, lane: 1 },
      'flow.mcpFlow.server.reread': { col: 2, lane: 1 },
      'flow.mcpFlow.server.fast': { col: 3, lane: 1 },
      'flow.mcpFlow.server.wait': { col: 3, lane: 2 },
      'flow.mcpFlow.server.host': { col: 4, lane: 1 },
    },
    notes: {
      'flow.mcpFlow.client': '项目新增先审阅，连接独立于会话；凭据加密托管，工具与交互按作用域同步',
      'flow.mcpFlow.server': '独立翻译进程不启第二引擎，直连运行中同一 Host，桌面与外部共享状态',
    },
  },

  // 3b. MCP 双轨机制（源码调用图）
  flowMcpCode: {
    slots: {
      'flow.mcpCode.mcpStore': { col: 0, lane: 0 },
      'flow.mcpCode.mcpExt': { col: 1, lane: 0 },
      'flow.mcpCode.mcpAllow': { col: 2, lane: 0 },
      'flow.mcpCode.mcpGuard': { col: 3, lane: 0 },

      'flow.mcpCode.accessFile': { col: 0, lane: 1 },
      'flow.mcpCode.mcpServer': { col: 1, lane: 1 },
      'flow.mcpCode.readAcc': { col: 2, lane: 1 },
      'flow.mcpCode.subRun': { col: 3, lane: 2 },
      'flow.mcpCode.hostEntry': { col: 4, lane: 1 },
    },
    laneLabels: {
      0: 'MCP 座（消费外部）：配置与信任 → Host连接池与凭据桥 → pi工具搜索 → 审批与交互',
      1: '对外 MCP（暴露服务）：凭据文件 → 独立入口 → 重读直发与唯一 Host',
      2: '等待终态两段式订阅（先 WS ready 再 HTTP /rpc）',
    },
  },

  // 4a. 技能加载机制（逻辑版）
  flowSkills: {
    slots: {
      'flow.skills.writePath.ui': { col: 0, lane: 0 },
      'flow.skills.writePath.store': { col: 1, lane: 0 },
      'flow.skills.discover': { col: 2, lane: 1 },
      'flow.skills.budget': { col: 3, lane: 1 },
      'flow.skills.refresh': { col: 4, lane: 1 },
      'flow.skills.consume.auto': { col: 5, lane: 0 },
      'flow.skills.consume.manual': { col: 5, lane: 2 },
    },
    notes: {
      'flow.skills.writePath': '生态与内置目录只读，自有目录无损原子写盘，支持目录/ZIP 导入导出',
      'flow.skills.consume': '专用 skill 工具与显式展开统一走 loadForExecution，正文不缓存并完成变量替换',
    },
  },

  // 4b. 技能加载机制（源码调用图）
  flowSkillsCode: {
    slots: {
      'flow.skillsCode.ui': { col: 0, lane: 0 },
      'flow.skillsCode.save': { col: 1, lane: 0 },
      'flow.skillsCode.scan': { col: 2, lane: 0 },

      'flow.skillsCode.hook': { col: 1, lane: 1 },
      'flow.skillsCode.format': { col: 3, lane: 1 },
      'flow.skillsCode.diff': { col: 4, lane: 1 },
      'flow.skillsCode.consume': { col: 5, lane: 1 },
    },
    laneLabels: {
      0: '无损写盘、导入导出与七级多源活扫（SkillStore）',
      1: '回合前拉取、20K 纯名降级、sections diff 与专用 skill 工具加载',
    },
  },

  // 5a. 钩子与扩展机制（逻辑版）
  flowHooks: {
    slots: {
      'flow.hooks.assembly': { col: 0, lane: 1 },
      'flow.hooks.extHooks.turn': { col: 1, lane: 0 },
      'flow.hooks.extHooks.compact': { col: 2, lane: 0 },
      'flow.hooks.extHooks.nested': { col: 3, lane: 0 },
      'flow.hooks.wrappers.approval': { col: 1, lane: 1 },
      'flow.hooks.wrappers.cancel': { col: 2, lane: 1 },
      'flow.hooks.wrappers.observe': { col: 3, lane: 1 },
      'flow.hooks.extensions.native': { col: 1, lane: 2 },
      'flow.hooks.extensions.plugins': { col: 1, lane: 3 },
    },
    notes: {
      'flow.hooks.extHooks': '沿内核官方事件形状接入，不魔改上游源码',
      'flow.hooks.wrappers': '保留并委托内核原链，绝不覆盖破坏',
      'flow.hooks.extensions': '坚持不自研插件运行时，插件仅作静态打包分发',
    },
  },

  // 5b. 钩子与扩展机制（源码调用图）
  flowHooksCode: {
    slots: {
      'flow.hooksCode.factory': { col: 0, lane: 1 },
      'flow.hooksCode.turnHook': { col: 1, lane: 0 },
      'flow.hooksCode.ctxHook': { col: 2, lane: 0 },
      'flow.hooksCode.fileRef': { col: 3, lane: 0 },

      'flow.hooksCode.beforeTool': { col: 2, lane: 1 },
      'flow.hooksCode.afterTool': { col: 3, lane: 1 },
      'flow.hooksCode.cancelWrap': { col: 4, lane: 1 },
      'flow.hooksCode.inspector': { col: 5, lane: 1 },

      'flow.hooksCode.mcpExt': { col: 1, lane: 2 },
      'flow.hooksCode.nativeExt': { col: 2, lane: 2 },
      'flow.hooksCode.plugins': { col: 1, lane: 3 },
    },
    laneLabels: {
      0: '内联扩展事件总线（cogent-hooks + cogent-file-references）',
      1: '公开 Agent 链式包裹（审批 / 后置结算 / 取消 / 流量观测）',
      2: 'MCP 扩展与原生 .pi/extensions',
      3: 'Host 插件组件提供者（技能与 MCP 投影）',
    },
  },

  // 6a. 上下文工程与压缩转录（逻辑版：范本）
  flowCompaction: {
    slots: {
      'flow.compaction.entering.userInput': { col: 0, lane: 0 },
      'flow.compaction.entering.sysRules': { col: 0, lane: 1 },
      'flow.compaction.entering.toolOut': { col: 0, lane: 2 },
      'flow.compaction.check': { col: 1, lane: 1 },
      'flow.compaction.pass': { col: 3, lane: 0 },
      'flow.compaction.prune': { col: 2, lane: 1 },
      'flow.compaction.compacting.cut': { col: 3, lane: 2 },
      'flow.compaction.compacting.summarize': { col: 4, lane: 2 },
      'flow.compaction.compacting.recover': { col: 5, lane: 2 },
      'flow.compaction.store': { col: 6, lane: 1 },
      'flow.compaction.outputs.toModel': { col: 7, lane: 0 },
      'flow.compaction.outputs.toUser': { col: 7, lane: 2 },
    },
    notes: {
      'flow.compaction.entering': '三路来源进入前先控体积，挡住单次大输出',
      'flow.compaction.compacting': '压缩循环与切点由 pi 内核托管，Host 注入中文黑盒约束并恢复附件索引',
      'flow.compaction.outputs': '同一份会话文件，模型与用户各看各的',
    },
  },

  // 6b. 上下文工程与压缩转录（源码调用图：范本）
  flowCompactionCode: {
    slots: {
      'flow.compactionCode.rules': { col: 0, lane: 0 },
      'flow.compactionCode.spill': { col: 0, lane: 1 },
      'flow.compactionCode.meter': { col: 1, lane: 0 },
      'flow.compactionCode.adapt': { col: 2, lane: 0 },
      'flow.compactionCode.l1': { col: 2, lane: 1 },
      'flow.compactionCode.beforeCompact': { col: 3, lane: 0 },
      'flow.compactionCode.assets': { col: 4, lane: 0 },
      'flow.compactionCode.jsonl': { col: 3, lane: 1 },
      'flow.compactionCode.proj': { col: 4, lane: 1 },
      'flow.compactionCode.search': { col: 3, lane: 2 },
      'flow.compactionCode.read': { col: 4, lane: 2 },
    },
    laneLabels: {
      0: '系统规则、水位计量与深度摘要委托链',
      1: '超限落盘、轻度裁剪与模型出站投影',
      2: '完整历史回查与异步全文索引',
    },
  },

  // 7a. 文件边界与产物交付（逻辑版）
  flowOutputs: {
    slots: {
      'flow.outputs.intake.dir': { col: 0, lane: 0 },
      'flow.outputs.intake.file': { col: 0, lane: 2 },
      'flow.outputs.guard': { col: 1, lane: 1 },
      'flow.outputs.deliver.declare': { col: 2, lane: 1 },
      'flow.outputs.deliver.stage': { col: 3, lane: 1 },
      'flow.outputs.deliver.finalize': { col: 4, lane: 1 },
      'flow.outputs.viewer.lease': { col: 5, lane: 0 },
      'flow.outputs.viewer.preview': { col: 5, lane: 2 },
    },
    notes: {
      'flow.outputs.intake': '目录实时引用不复制，文件与图片内容寻址去重并严控配额',
      'flow.outputs.deliver': '两段确认 + 终态复核，源件被删改也不破坏已确认交付副本',
      'flow.outputs.viewer': '仅主窗口顶层可访问，网络与嵌入页整域拒绝',
    },
  },

  // 7b. 文件边界与产物交付（源码调用图）
  flowOutputsCode: {
    slots: {
      'flow.outputsCode.attach': { col: 0, lane: 0 },
      'flow.outputsCode.parse': { col: 1, lane: 0 },
      'flow.outputsCode.boundary': { col: 2, lane: 0 },
      'flow.outputsCode.stage': { col: 3, lane: 0 },
      'flow.outputsCode.commit': { col: 4, lane: 0 },

      'flow.outputsCode.ipc': { col: 4, lane: 1 },
      'flow.outputsCode.lease': { col: 5, lane: 1 },
      'flow.outputsCode.reader': { col: 6, lane: 1 },
      'flow.outputsCode.preview': { col: 7, lane: 1 },
    },
    laneLabels: {
      0: '附件去重解析、写界提醒、显式申报暂存与终态原子提交',
      1: '主窗口租约、SHA-256 核验、有界读取与安全预览导出',
    },
  },

  // 8a. 凭据与模型出站（逻辑版）
  flowModels: {
    slots: {
      'flow.models.creds.store': { col: 0, lane: 0 },
      'flow.models.creds.handshake': { col: 1, lane: 0 },
      'flow.models.creds.memory': { col: 2, lane: 0 },
      'flow.models.catalog': { col: 2, lane: 2 },
      'flow.models.probe': { col: 3, lane: 2 },
      'flow.models.outbound.custom': { col: 4, lane: 0 },
      'flow.models.outbound.dialects': { col: 4, lane: 1 },
      'flow.models.remote': { col: 5, lane: 1 },
      'flow.models.usage': { col: 6, lane: 1 },
    },
    notes: {
      'flow.models.creds': '明文密钥永不落 Host 磁盘，系统加密不可用时绝不降级明文',
      'flow.models.outbound': '主对话、探测、标题与摘要共用同一模型运行时路由',
    },
  },

  // 8b. 凭据与模型出站（源码调用图）
  flowModelsCode: {
    slots: {
      'flow.modelsCode.store': { col: 0, lane: 0 },
      'flow.modelsCode.handshake': { col: 1, lane: 0 },
      'flow.modelsCode.registry': { col: 2, lane: 0 },

      'flow.modelsCode.catalog': { col: 2, lane: 1 },
      'flow.modelsCode.modelSummary': { col: 3, lane: 1 },
      'flow.modelsCode.aux': { col: 4, lane: 2 },
      'flow.modelsCode.dialect': { col: 5, lane: 1 },
      'flow.modelsCode.remote': { col: 6, lane: 1 },
      'flow.modelsCode.usage': { col: 7, lane: 1 },
    },
    laneLabels: {
      0: 'Electron safeStorage 密钥存储、握手队列交接与内存覆盖表',
      1: '自定义目录、模型摘要投影、三方言出站与用量归账',
      2: '连通性探测与自动标题独立辅助调用',
    },
  },

  // 9a. 提示词工程与装配（逻辑版）
  flowPrompts: {
    slots: {
      'flow.prompts.systemLayer.core': { col: 0, lane: 0 },
      'flow.prompts.systemLayer.workspace': { col: 1, lane: 0 },
      'flow.prompts.systemLayer.dynSections': { col: 2, lane: 0 },
      'flow.prompts.toolLayer.defs': { col: 0, lane: 1 },
      'flow.prompts.toolLayer.receipts': { col: 1, lane: 1 },
      'flow.prompts.msgLayer.remind': { col: 0, lane: 2 },
      'flow.prompts.msgLayer.autoCont': { col: 1, lane: 2 },
      'flow.prompts.inspect': { col: 3, lane: 0 },
      'flow.prompts.project': { col: 3, lane: 1 },
      'flow.prompts.auxiliary': { col: 3, lane: 2 },
    },
    notes: {
      'flow.prompts.systemLayer': '静态前缀置顶、动态段由稳到变排布，最大化前缀缓存命中',
      'flow.prompts.toolLayer': '内置工具保持上游只读，宿主 12 工具 (+ 办公 7) 文案集中收口',
      'flow.prompts.msgLayer': '所有运行态提醒统一封装并转义闭合标签，防误当用户话术',
    },
  },

  // 9b. 提示词工程与装配（源码调用图）
  flowPromptsCode: {
    slots: {
      'flow.promptsCode.core': { col: 0, lane: 0 },
      'flow.promptsCode.sections': { col: 1, lane: 0 },
      'flow.promptsCode.diff': { col: 2, lane: 0 },
      'flow.promptsCode.inspect': { col: 3, lane: 0 },

      'flow.promptsCode.tools': { col: 0, lane: 1 },
      'flow.promptsCode.receipts': { col: 1, lane: 1 },
      'flow.promptsCode.project': { col: 2, lane: 1 },
      'flow.promptsCode.outbound': { col: 3, lane: 1 },

      'flow.promptsCode.reminders': { col: 0, lane: 2 },
      'flow.promptsCode.injections': { col: 1, lane: 2 },
      'flow.promptsCode.auxiliary': { col: 2, lane: 2 },
    },
    laneLabels: {
      0: '系统提示词：静态核心 → 9 段动态活算 → sections diff 与完整观测',
      1: '工具提示词：声明收敛、去内部化回执、协议折叠与出站',
      2: '消息流提醒源与独立辅助调用（PROMPT_INVENTORY）',
    },
  },

  // 10a. 子会话座（逻辑版）
  flowSubagents: {
    slots: {
      'flow.subagents.dispatch.defs': { col: 0, lane: 0 },
      'flow.subagents.dispatch.trigger': { col: 0, lane: 1 },
      'flow.subagents.admit': { col: 1, lane: 1 },
      'flow.subagents.child.bubble': { col: 2, lane: 0 },
      'flow.subagents.child.run': { col: 2, lane: 1 },
      'flow.subagents.child.live': { col: 2, lane: 2 },
      'flow.subagents.settle.foreground': { col: 3, lane: 0 },
      'flow.subagents.settle.background': { col: 3, lane: 1 },
      'flow.subagents.settle.recovery': { col: 3, lane: 2 },
      'flow.subagents.store': { col: 4, lane: 1 },
    },
    notes: {
      'flow.subagents.dispatch': '每父回合快照定型；插件 agents 进第 2 级限定名与唯一别名',
      'flow.subagents.child': '独立会话共享工作区；权限只收紧，审批提问恒上浮父面板',
      'flow.subagents.settle': '父忙合流、父闲单起合成回合；用量单列统计不并入父上下文',
    },
  },

  // 10b. 子会话座（源码调用图）
  flowSubagentsCode: {
    slots: {
      'flow.subagentsCode.defs': { col: 0, lane: 0 },
      'flow.subagentsCode.rpc': { col: 1, lane: 0 },
      'flow.subagentsCode.ui': { col: 2, lane: 0 },

      'flow.subagentsCode.tools': { col: 0, lane: 1 },
      'flow.subagentsCode.service': { col: 1, lane: 1 },
      'flow.subagentsCode.bridge': { col: 2, lane: 1 },
      'flow.subagentsCode.broker': { col: 3, lane: 1 },

      'flow.subagentsCode.settlement': { col: 3, lane: 2 },
      'flow.subagentsCode.deliver': { col: 4, lane: 2 },
      'flow.subagentsCode.persist': { col: 4, lane: 1 },
    },
    laneLabels: {
      0: '四源定义、模型覆盖、agents.* RPC 与浮窗/只读过程页呈现',
      1: '委派工具/技能分支、SubagentService 准入策略、同进程子会话装配与父面板交互',
      2: '结算队列、合成回合交付（合流 steer / 单列用量）与每根目录持久化',
    },
  },

  // 11a. 工作区协同与浏览器操作（逻辑版）
  flowWorkspace: {
    slots: {
      'flow.workspace.sources.status': { col: 0, lane: 0 },
      'flow.workspace.sources.files': { col: 0, lane: 1 },
      'flow.workspace.sources.web': { col: 0, lane: 2 },
      'flow.workspace.intake': { col: 1, lane: 1 },
      'flow.workspace.consume.reveal': { col: 2, lane: 0 },
      'flow.workspace.consume.project': { col: 2, lane: 1 },
      'flow.workspace.toolPrepare': { col: 3, lane: 1 },
      'flow.workspace.approve': { col: 4, lane: 1 },
      'flow.workspace.targets.builtin': { col: 5, lane: 0 },
      'flow.workspace.targets.im3': { col: 5, lane: 1 },
      'flow.workspace.targets.external': { col: 5, lane: 2 },
      'flow.workspace.verify': { col: 6, lane: 1 },
    },
    notes: {
      'flow.workspace.sources': '三条独立轨道：P1 摘要查询直进模型上下文；P2/P3 经引用受理；P4–P6 经工具准备与审批',
      'flow.workspace.consume': '历史卡片只读当时材料；本轮上下文仅带 P1 摘要/查询与 P2/P3 脱敏投影',
      'flow.workspace.targets': 'P4/P5/P6.1/P6.2 均已实现（待验项单列）；P6.3 不做，客户端已拆除 ActionLedger',
    },
  },

  // 11b. 工作区协同与浏览器操作（源码调用图）
  flowWorkspaceCode: {
    slots: {
      'flow.workspaceCode.proto': { col: 0, lane: 0 },
      'flow.workspaceCode.pickers': { col: 1, lane: 0 },
      'flow.workspaceCode.composer': { col: 2, lane: 0 },
      'flow.workspaceCode.revealUi': { col: 3, lane: 0 },
      'flow.workspaceCode.controlUi': { col: 4, lane: 0 },

      'flow.workspaceCode.refMain': { col: 1, lane: 1 },
      'flow.workspaceCode.ctxIpc': { col: 2, lane: 1 },
      'flow.workspaceCode.shells': { col: 3, lane: 1 },
      'flow.workspaceCode.coreEngine': { col: 4, lane: 1 },
      'flow.workspaceCode.extPeer': { col: 5, lane: 1 },

      'flow.workspaceCode.statusHost': { col: 1, lane: 2 },
      'flow.workspaceCode.encodingHost': { col: 2, lane: 3 },
      'flow.workspaceCode.runHost': { col: 3, lane: 2 },
    },
    laneLabels: {
      0: '协议与渲染层：多源采集 · 引用插入 · 历史回看与控制条（无透明遮罩）',
      1: 'Electron 主进程：引用裁图 · 分域 IPC · 三来源薄壳 · 终态 A 共享内核',
      2: 'Host 与外部：状态查询 · 脱敏编码 · 工具与凭据二次准备 · 扩展桥 / 直连 CDP / IM3 旁路',
    },
  },

  // 10a. IM3 宿主插件平台（逻辑版）
  pluginPlatform: {
    slots: {
      'plugin.platform.entries.standard': { col: 0, lane: 0 },
      'plugin.platform.entries.native': { col: 0, lane: 1 },
      'plugin.platform.entries.retired': { col: 0, lane: 2 },
      'plugin.platform.gate': { col: 1, lane: 1 },
      'plugin.platform.ui.menu': { col: 2, lane: 0 },
      'plugin.platform.ui.workspaceView': { col: 2, lane: 1 },
      'plugin.platform.ui.overlay': { col: 2, lane: 2 },
      'plugin.platform.runtime.account': { col: 3, lane: 0 },
      'plugin.platform.runtime.caps': { col: 3, lane: 1 },
      'plugin.platform.runtime.shutdown': { col: 3, lane: 2 },
    },
    notes: {
      'plugin.platform.entries': '三类入口分流；旧对话绝不激活工作区',
      'plugin.platform.ui': '菜单视图解耦；同窗浮层不遮底层绘制',
      'plugin.platform.runtime': '账号分域隔离；逆序排空再交还写锁',
    },
  },

  // 10b. IM3 宿主插件平台（源码调用图）
  pluginPlatformCode: {
    slots: {
      'plugin.platCode.schemes': { col: 0, lane: 0 },
      'plugin.platCode.discover': { col: 1, lane: 0 },
      'plugin.platCode.verify': { col: 2, lane: 0 },
      'plugin.platCode.runtime': { col: 3, lane: 0 },
      'plugin.platCode.overlay': { col: 4, lane: 0 },

      'plugin.platCode.platform': { col: 0, lane: 1 },
      'plugin.platCode.sidebar': { col: 1, lane: 1 },
      'plugin.platCode.viewMgr': { col: 3, lane: 1 },
      'plugin.platCode.caps': { col: 4, lane: 1 },

      'plugin.platCode.retired': { col: 0, lane: 2 },
      'plugin.platCode.sidecar': { col: 2, lane: 2 },
      'plugin.platCode.shutdown': { col: 4, lane: 2 },
    },
    laneLabels: {
      0: 'ready 前协议注册 → SDK 清单发现 → 摘要核验 → 本地授权 → 同窗共享浮层',
      1: '账号发布 → 侧栏菜单目录 → View 无损迁移 → 宿主能力分发',
      2: '旧入口本地退役拦截 · sidecar 服务进程 · 统一逆序排空退出',
    },
  },

  // 11a. Cogent 接入 IM3 架构（逻辑版）
  pluginIm3Bridge: {
    slots: {
      'plugin.im3.entries.standalone': { col: 0, lane: 0 },
      'plugin.im3.entries.core': { col: 0, lane: 1 },
      'plugin.im3.entries.plugin': { col: 0, lane: 2 },
      'plugin.im3.isolation': { col: 1, lane: 1 },
      'plugin.im3.uiBridge.ipc': { col: 2, lane: 0 },
      'plugin.im3.uiBridge.bridge': { col: 2, lane: 1 },
      'plugin.im3.engine': { col: 2, lane: 2 },
      'plugin.im3.delivery.dev': { col: 3, lane: 0 },
      'plugin.im3.delivery.sdk': { col: 3, lane: 1 },
      'plugin.im3.delivery.release': { col: 3, lane: 2 },
    },
    notes: {
      'plugin.im3.entries': '共用装配核心，绝不启第二个托盘与退出',
      'plugin.im3.uiBridge': '按文档代次绑定；绝不注入 IM 全量桥',
      'plugin.im3.delivery': '同版契约锁定；热更与正式出包严格分流',
    },
  },

  // 11b. Cogent 接入 IM3 架构（源码调用图）
  pluginIm3BridgeCode: {
    slots: {
      'plugin.im3Code.entry': { col: 0, lane: 0 },
      'plugin.im3Code.context': { col: 1, lane: 0 },
      'plugin.im3Code.runtime': { col: 2, lane: 0 },
      'plugin.im3Code.host': { col: 3, lane: 0 },

      'plugin.im3Code.trusted': { col: 2, lane: 1 },
      'plugin.im3Code.bridge': { col: 3, lane: 1 },

      'plugin.im3Code.sdk': { col: 0, lane: 2 },
      'plugin.im3Code.dev': { col: 1, lane: 2 },
      'plugin.im3Code.build': { col: 2, lane: 2 },
      'plugin.im3Code.verify': { col: 3, lane: 2 },
    },
    laneLabels: {
      0: '双入口 → AsyncLocalStorage 实例与写锁 → createApplicationRuntime → 自带 Node Host',
      1: 'webContents.ipc 页面身份代次门禁 ⇄ window.cogent.host 宿主桥',
      2: '@im3/plugin-sdk 归档 → dev:plugin 预热 → build:plugin 索引 → 宿主离线事务安装',
    },
  },

  // 12a. Cogent 插件座（扩展分发）（逻辑版）
  pluginSeat: {
    slots: {
      'plugin.seat.discover.sources': { col: 0, lane: 0 },
      'plugin.seat.discover.manifest': { col: 0, lane: 1 },
      'plugin.seat.tx': { col: 1, lane: 1 },
      'plugin.seat.project.skills': { col: 2, lane: 0 },
      'plugin.seat.project.subagents': { col: 2, lane: 1 },
      'plugin.seat.project.mcp': { col: 2, lane: 2 },
      'plugin.seat.project.surfaces': { col: 2, lane: 3 },
      'plugin.seat.exec.sandbox': { col: 3, lane: 2 },
      'plugin.seat.exec.office': { col: 3, lane: 3 },
    },
    notes: {
      'plugin.seat.discover': '三源分域；四格式不降级、坏组件隔离',
      'plugin.seat.project': '不自研代码运行时，只产出四路静态投影',
      'plugin.seat.exec': '沙箱默认断网；办公仅收只读文件租约',
    },
  },

  // 12b. Cogent 插件座（扩展分发）（源码调用图）
  pluginSeatCode: {
    slots: {
      'plugin.seatCode.ipc': { col: 0, lane: 0 },
      'plugin.seatCode.archive': { col: 1, lane: 0 },
      'plugin.seatCode.store': { col: 2, lane: 0 },
      'plugin.seatCode.skills': { col: 3, lane: 0 },

      'plugin.seatCode.manifest': { col: 0, lane: 1 },
      'plugin.seatCode.mcp': { col: 2, lane: 1 },
      'plugin.seatCode.subagents': { col: 3, lane: 1 },

      'plugin.seatCode.appsOwner': { col: 2, lane: 2 },
      'plugin.seatCode.sandbox': { col: 3, lane: 2 },
      'plugin.seatCode.office': { col: 4, lane: 2 },
    },
    laneLabels: {
      0: '特权安装入口 → 归档线程有界解压 → PluginStore 单提交点 → 技能第 2 级投影',
      1: '四格式适配 · MCP 合并与开发摘要信任 · 子智能体定义注入',
      2: 'McpAppsOwner 协同实例 → 双 iframe 沙箱 → OfficeRuntimeOwner 与托管工具链',
    },
  },

  // 13a. IM3 ⇄ Cogent 交互闭环（逻辑版）
  pluginIm3Interaction: {
    slots: {
      'plugin.interact.boot.click': { col: 0, lane: 0 },
      'plugin.interact.boot.activate': { col: 0, lane: 1 },
      'plugin.interact.window.move': { col: 1, lane: 0 },
      'plugin.interact.window.overlay': { col: 1, lane: 1 },
      'plugin.interact.caps.request': { col: 2, lane: 0 },
      'plugin.interact.caps.exec': { col: 2, lane: 1 },
      'plugin.interact.drain.freeze': { col: 3, lane: 0 },
      'plugin.interact.drain.release': { col: 3, lane: 1 },
    },
    notes: {
      'plugin.interact.boot': '登录后 Host 常驻，打开时挂载工作区',
      'plugin.interact.window': '同文档换容器不断流；浮层不遮底层绘制',
      'plugin.interact.caps': '按页代次核权；选人走专用窗回包防串台',
      'plugin.interact.drain': '先冻结再停引擎与文档，最后交还写锁',
    },
  },

  // 13b. IM3 ⇄ Cogent 交互闭环（源码调用图）
  pluginIm3InteractionCode: {
    slots: {
      'plugin.interactCode.imBoot': { col: 0, lane: 0 },
      'plugin.interactCode.imView': { col: 1, lane: 0 },
      'plugin.interactCode.imCaps': { col: 2, lane: 0 },
      'plugin.interactCode.imDrain': { col: 3, lane: 0 },

      'plugin.interactCode.cgBoot': { col: 0, lane: 1 },
      'plugin.interactCode.cgBridge': { col: 1, lane: 1 },
      'plugin.interactCode.cgIpc': { col: 2, lane: 1 },
      'plugin.interactCode.cgDispose': { col: 3, lane: 1 },
    },
    laneLabels: {
      0: 'IM3 宿主侧（im3-plugin）',
      1: 'Cogent 插件侧（src/electron）',
    },
  },

  harnessBenchmark: {
    mergeTargets: ['ev.analysis.evidence'],
    slots: {
      'ev.scenario.tools': { col: 0, lane: 0 },
      'ev.scenario.context': { col: 0, lane: 1 },
      'ev.scenario.office': { col: 0, lane: 2 },
      'ev.scenario.terminal': { col: 0, lane: 3 },
      'ev.scenario.web': { col: 0, lane: 4 },
      'ev.check.tools': { col: 1, lane: 0 },
      'ev.check.context': { col: 1, lane: 1 },
      'ev.check.office': { col: 1, lane: 2 },
      'ev.check.terminal': { col: 1, lane: 3 },
      'ev.check.web': { col: 1, lane: 4 },
      'ev.analysis.clients': { col: 2, lane: 0 },
      'ev.analysis.evidence': { col: 2, lane: 1 },
      'ev.analysis.cause': { col: 2, lane: 2 },
      'ev.analysis.change': { col: 2, lane: 3 },
      'ev.analysis.regression': { col: 2, lane: 4 },
      'ev.outcome.missing': { col: 3, lane: 0 },
      'ev.outcome.regrade': { col: 3, lane: 1 },
      'ev.outcome.stop': { col: 3, lane: 2 },
      'ev.outcome.revert': { col: 3, lane: 3 },
      'ev.outcome.keep': { col: 3, lane: 4 },
    },
    stages: {
      'ev.scenario': [{
        label: 'Cogent · pi · DeepSeek Harness · ZCode',
        nodes: ['ev.scenario.tools', 'ev.scenario.context', 'ev.scenario.office', 'ev.scenario.terminal', 'ev.scenario.web'],
      }],
    },
    notes: {
      'ev.scenario': '按问题选择场景，保留原生工具',
      'ev.check': '可核验的结果与主观偏好分别记录',
      'ev.analysis': '先核验分项结果与轨迹，再归因',
      'ev.outcome': '保留原始证据及各次复评结果',
    },
  },
  officeBenchmark: {
    mergeTargets: ['artifact.result.combine'],
    slots: {
      'artifact.file.docx': { col: 0, lane: 0 },
      'artifact.file.pdf': { col: 0, lane: 1 },
      'artifact.file.pptx': { col: 0, lane: 2 },
      'artifact.file.xlsx': { col: 0, lane: 3 },
      'artifact.score.docx': { col: 1, lane: 0 },
      'artifact.score.pdf': { col: 1, lane: 1 },
      'artifact.score.pptx': { col: 1, lane: 2 },
      'artifact.score.xlsx': { col: 1, lane: 3 },
      'artifact.result.review': { col: 2, lane: 0 },
      'artifact.result.combine': { col: 2, lane: 1 },
      'artifact.result.costs': { col: 2, lane: 2 },
      'artifact.result.evidence': { col: 2, lane: 3 },
    },
    notes: {
      'artifact.file': '文件缺交或不可用，按题目规则记分',
      'artifact.score': '分别保留客观错误和评阅意见',
      'artifact.result': '核验通过后回到总图定位差异与用户损失',
    },
  },
}
