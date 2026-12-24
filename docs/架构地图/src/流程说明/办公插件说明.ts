/** 插件、MCP Apps 与办公进程的实际边界；平台发行验收仍在计划中保留。 */
import { BlocksIcon, CpuIcon, DatabaseIcon, ShieldCheckIcon } from '../components/图标'
import type { EdgeDetail, ModuleDetail } from '../说明类型'

export const officeModules: Record<string, ModuleDetail> = {
  'desktop.main.sandbox': {
    name: 'MCP Apps 沙箱', kind: '双 iframe · CSP · 专属协议', icon: ShieldCheckIcon, status: 'implemented',
    summary: 'Main 登记随机实例资源；内层仅运行脚本，通过官方 AppBridge 与宿主通信。',
    responsibilities: ['顶层重载、失联和关闭时撤销资源。', '缺省阻止网络，资源显式声明的 HTTPS origin 才放行。'],
    boundary: '沙箱没有 Node/preload；mcpApps 专属渠道不向 HTTP/WS 开放。',
    sources: [{ path: 'src/electron/main/sandbox-protocol.ts', symbol: 'McpAppsSandbox' }, { path: 'src/renderer/src/features/workspace/McpAppTab.tsx', symbol: 'AppBridge' }],
  },
  'desktop.main.toolchains': {
    name: '托管工具链', kind: '固定哈希 · 随包只读 · 身份校验', icon: BlocksIcon, status: 'implemented',
    summary: '定位安装包内按锁表交付的 Node/Python 工具链，向 Host 提供固定入口。',
    responsibilities: ['读取 runtime.json 确认平台与 lockId，启动前定位资源。', '仅身份已知时回收旧附加区；未知身份保留，单项失败不阻断启动。'],
    boundary: '只设置 cogent-node/cogent-python 子进程解析，不劫持系统解释器和项目依赖。',
    sources: [{ path: 'src/node/runtime-toolchain.ts', symbol: 'RuntimeToolchainManager' }, { path: 'docs/模块/办公运行时.md', symbol: '工具链发布与生效' }],
  },
  'host.services.plugins': {
    name: '插件分发', kind: '标准包 · 技能/MCP 投影', icon: BlocksIcon, status: 'implemented',
    summary: '安装、启停与开发目录发现只产出组件投影，installed.json 是安装唯一提交点。',
    responsibilities: ['技能根接入第 2 级发现，限定引用保留稳定身份。', '插件 MCP 让位用户配置；开发来源按摘要审阅。', 'ZIP 交共享归档 Worker 有界读写 staging，全部实际展开校验后才提交索引。'],
    boundary: '不执行通用私有代码插件；取消/失败先等归档线程停止再清临时目录。reference 只读且不进入分发依赖。',
    sources: [{ path: 'src/host/runtime/plugins/store.ts', symbol: 'PluginStore' }, { path: 'src/host/runtime/archive/client.ts', symbol: 'ArchiveExtractor' }, { path: 'src/host/runtime/archive/worker.ts', symbol: 'visitZip' }],
  },
  'host.services.mcpApps': {
    name: '协同面板实例', kind: '会话归属 · 页面工具 · 取消', icon: ShieldCheckIcon, status: 'implemented',
    summary: '不依赖私有 manifest 的标准 MCP Apps owner，按窗口、会话、实例和代次路由。',
    responsibilities: ['页面与服务双向工具沿正常审批链执行，结果元信息只留 UI。', '关闭、换代和取消结束挂起调用并撤销页面工具及文件 grant。'],
    boundary: '只读注解才归 read，其余归 exec；计划模式与模型图片模态仍生效。',
    sources: [{ path: 'src/host/runtime/mcp/apps-owner.ts', symbol: 'McpAppsOwner' }, { path: 'docs/模块/MCPApps.md', symbol: '边界' }],
  },
  'host.services.office': {
    name: '办公作业进程', kind: '原生引擎 · 有界队列 · 只读输入', icon: CpuIcon, status: 'implemented',
    summary: '生产工具与协同渲染共用 OfficeRuntimeOwner，独立 worker 加载无头 LibreOffice/PyUNO 与文档后端。',
    responsibilities: ['默认静态注册 7 个办公生产工具，执行须已实读生产技能守卫（支持环境变量回退懒注册）。', '并发 2、排队 8，取消后等进程树退出再释放槽位。'],
    boundary: '输入固化私有快照；工作区外文件只经 lease；写目标副本须审批。跨平台发行门禁尚未全过。',
    sources: [{ path: 'src/host/runtime/office/runtime-owner.ts', symbol: 'OfficeRuntimeOwner' }, { path: 'src/host/runtime/file-views/lease-bridge.ts', symbol: 'FileLeaseBridge' }],
  },
  'storageRoot.plugins': {
    name: '插件索引与缓存', kind: 'plugins/ · 单提交点', icon: DatabaseIcon, status: 'implemented',
    summary: 'Host 单写 installed/state、事务日志、不可变版本缓存与插件数据。',
    responsibilities: ['启动按索引对账孤儿；索引损坏不误删缓存。'], boundary: '升级排空旧 MCP 后才回收版本；data 卸载默认保留。',
    sources: [{ path: 'src/host/runtime/plugins/store.ts', symbol: 'PluginStore' }],
  },
  'storageRoot.toolchains': {
    name: 'Python 用户附加区', kind: 'runtime-overlay/<lockId>/', icon: DatabaseIcon, status: 'implemented',
    summary: '核心工具链随包只读；专用 Python 仅在需要扩展时初始化用户 venv。',
    responsibilities: ['同 lockId 换安装路径保留扩展包并重定位。', 'Main 启动时按已确认身份清理旧区。'], boundary: '不同 lockId 的依赖不自动迁移；无运行时或坏清单时不删除附加区。',
    sources: [{ path: 'src/node/runtime-toolchain.ts', symbol: 'pruneInactive' }],
  },
}

export const officeEdges: Record<string, EdgeDetail> = {
  'desktop.main.ipc>desktop.main.sandbox': {
    title: '注册资源与撤销实例', kind: '专属 IPC', contract: 'Main 校验当前文档与实例归属后登记/撤销随机协议资源。',
    rules: ['重载和 Host 失联清理资源。'], sources: [{ path: 'src/electron/main/ipc/mcp-apps.ts', symbol: 'registerMcpAppsIpc' }],
  },
  'desktop.main.toolchains>desktop.main.hostManager': {
    title: '固定随包入口', kind: '启动配置', contract: 'Host 启动环境取得随包 activeRoot、办公 worker 与字体位置。',
    rules: ['不改写运行中的 Host 解释器路径。'], sources: [{ path: 'src/electron/main/application/runtime.ts', symbol: 'resolveHostToolchainEnv' }],
  },
  'host.services.plugins>host.services.configuration': {
    title: '技能根与 MCP 定义', kind: '组件投影', contract: '按用户/项目启用和来源信任提供技能根与 MCP 定义，不回写用户 MCP。',
    rules: ['用户定义覆盖插件定义。'], sources: [{ path: 'src/host/host-main.ts', symbol: 'setPluginProvider' }],
  },
  'host.services.sessions>host.services.mcpApps': {
    title: '登记页面工具与审批', kind: '会话能力', contract: 'Host 活实例目录动态注册 app__ 工具；审批后发给匹配页面并等待同代响应。',
    rules: ['失效工具拒绝执行，不回退只读。'], sources: [{ path: 'src/host/runtime/session/manager.ts', symbol: 'syncPageTools' }],
  },
  'host.services.mcpApps>host.services.office': {
    title: '受控文件渲染', kind: 'lease 读取桥', contract: '面板克隆文件 lease，只经随机 grant 调单一办公 Owner。',
    rules: ['原件与交付快照只读。'], sources: [{ path: 'src/host/runtime/file-views/lease-bridge.ts', symbol: 'FileLeaseBridge' }],
  },
  'desktop.main>storageRoot.toolchains': {
    title: '旧附加区回收', kind: '启动清理', contract: 'Main 仅在取得有效 activeLockId 后尝试回收旧 overlay 与旧版 toolchains 缓存。',
    rules: ['未知身份保留全部用户区，删除失败留诊断并继续。'], sources: [{ path: 'src/node/runtime-toolchain.ts', symbol: 'pruneInactive' }],
  },
  'host.services>storageRoot.plugins': {
    title: '索引与版本缓存写', kind: 'Host 单写', contract: 'installed.json 是提交点，事务日志清理失败不回滚已提交版本。',
    rules: ['索引损坏时保留目录等待诊断。'], sources: [{ path: 'src/host/runtime/plugins/store.ts', symbol: 'PluginStore' }],
  },
}
