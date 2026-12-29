/** 地图视图注册表。源码图和办公产物专项从对应主图打开，不重复占用左栏。 */
export const architectureViewIds = ['overview', 'desktopShell', 'services', 'capabilities', 'storage'] as const
export const flowViewIds = [
  'flowAuth',
  'flowApproval',
  'flowMcp',
  'flowSkills',
  'flowHooks',
  'flowCompaction',
  'flowOutputs',
  'flowModels',
  'flowPrompts',
  'flowSubagents',
  'flowWorkspace',
  'pluginSeat',
] as const
/** 专题流程对应的源码级详细视图（不重复列入左侧栏，通过顶部「逻辑版 / 源码版」切换）。 */
export const flowCodeViewIds = [
  'flowAuthCode',
  'flowApprovalCode',
  'flowMcpCode',
  'flowSkillsCode',
  'flowHooksCode',
  'flowCompactionCode',
  'flowOutputsCode',
  'flowModelsCode',
  'flowPromptsCode',
  'flowSubagentsCode',
  'flowWorkspaceCode',
  'pluginSeatCode',
] as const
export const pluginViewIds = ['pluginPlatform', 'pluginIm3Bridge', 'pluginIm3Interaction'] as const
/** IM3 插件系统对应的源码级详细视图（通过顶部「逻辑版 / 源码版」切换）。 */
export const pluginCodeViewIds = ['pluginPlatformCode', 'pluginIm3BridgeCode', 'pluginIm3InteractionCode'] as const
export const evalViewIds = ['harnessBenchmark'] as const
export const viewIds = [
  ...architectureViewIds,
  ...flowViewIds,
  ...flowCodeViewIds,
  ...pluginViewIds,
  ...pluginCodeViewIds,
  ...evalViewIds,
  'officeBenchmark',
] as const

export type ViewId = typeof viewIds[number]

export const viewNames: Record<ViewId, string> = {
  overview: '架构总览',
  desktopShell: '桌面壳内部',
  services: 'Host 服务层',
  capabilities: '执行能力',
  storage: '数据与存储',
  flowAuth: '身份验证与权限',
  flowAuthCode: '身份验证与权限（源码调用图）',
  flowApproval: '消息与审批闭环',
  flowApprovalCode: '消息与审批闭环（源码调用图）',
  flowMcp: 'MCP 双轨机制',
  flowMcpCode: 'MCP 双轨机制（源码调用图）',
  flowSkills: '技能加载机制',
  flowSkillsCode: '技能加载机制（源码调用图）',
  flowHooks: '钩子与扩展机制',
  flowHooksCode: '钩子与扩展机制（源码调用图）',
  flowCompaction: '上下文工程与压缩转录',
  flowCompactionCode: '上下文工程（源码调用图）',
  flowOutputs: '文件边界与产物交付',
  flowOutputsCode: '文件边界与产物交付（源码调用图）',
  flowModels: '凭据与模型出站',
  flowModelsCode: '凭据与模型出站（源码调用图）',
  flowPrompts: '提示词工程与装配',
  flowPromptsCode: '提示词工程（源码调用图）',
  flowSubagents: '子会话座',
  flowSubagentsCode: '子会话座（源码调用图）',
  flowWorkspace: '工作区协同与浏览器操作',
  flowWorkspaceCode: '工作区协同与浏览器操作（源码调用图）',
  pluginSeat: '插件座与扩展分发',
  pluginSeatCode: '插件座与扩展分发（源码调用图）',
  pluginPlatform: 'IM3 宿主插件平台',
  pluginPlatformCode: 'IM3 宿主插件平台（源码调用图）',
  pluginIm3Bridge: 'Cogent 接入 IM3 架构',
  pluginIm3BridgeCode: 'Cogent 接入 IM3（源码调用图）',
  pluginIm3Interaction: 'IM3 ⇄ Cogent 交互闭环',
  pluginIm3InteractionCode: 'IM3 ⇄ Cogent 交互闭环（源码调用图）',
  harnessBenchmark: 'Cogent 评测蓝图',
  officeBenchmark: '办公产物评测',
}

export const flowCodeViewMap: Partial<Record<ViewId, ViewId>> = {
  flowAuth: 'flowAuthCode',
  flowApproval: 'flowApprovalCode',
  flowMcp: 'flowMcpCode',
  flowSkills: 'flowSkillsCode',
  flowHooks: 'flowHooksCode',
  flowCompaction: 'flowCompactionCode',
  flowOutputs: 'flowOutputsCode',
  flowModels: 'flowModelsCode',
  flowPrompts: 'flowPromptsCode',
  flowSubagents: 'flowSubagentsCode',
  flowWorkspace: 'flowWorkspaceCode',
  pluginSeat: 'pluginSeatCode',
  pluginPlatform: 'pluginPlatformCode',
  pluginIm3Bridge: 'pluginIm3BridgeCode',
  pluginIm3Interaction: 'pluginIm3InteractionCode',
}

export const viewGroups: readonly { title: string; ids: readonly ViewId[] }[] = [
  { title: '架构地图', ids: architectureViewIds },
  { title: '专题流程', ids: flowViewIds },
  { title: 'IM3 插件系统', ids: pluginViewIds },
  { title: '评测蓝图', ids: evalViewIds },
]

export const drilldownViewIds = new Set<ViewId>(['desktopShell', 'services', 'capabilities', 'officeBenchmark'])
export const isFlowView = (id: ViewId): boolean => (flowViewIds as readonly string[]).includes(id)
