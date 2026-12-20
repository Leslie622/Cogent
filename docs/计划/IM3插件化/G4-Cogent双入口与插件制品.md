# G4 Cogent 双入口与插件制品

[总纲](../IM3插件化接入方案.md) · 开始条件为 [G3](G3-本地侧栏与宿主窗口.md) 已获用户放行 · [制品合同](跨仓接口与制品合同.md#5-交付结构和来源) · [验收](验收与审查手册.md) · 后续 [G5](G5-双仓联调与完整工作区.md)

**交付目标**　Cogent 在没有 IM3 源码的机器上继续独立开发及构建，也能输出可由宿主装载的插件。用 G2 的 SDK 夹具验证适配，拿 G3 的窗口宿主做一次真实装载。此步不切换 IM3 聊天后端，禁止让普通 Cogent 启动依赖 IM3 存在。

## 1. 先拆装配与所有权

1. 沿 [独立版入口](../../../src/electron/main/index.ts#L63) 写出启动、关闭和重建顺序。单实例锁、全局命令行、托盘、应用恢复、硬件加速和 `app.quit()` 留在独立壳。提取可复用装配，输入宿主端口，返回幂等、可等待的清理入口。失败不得把整个 IM3 退出。
2. 目标采用独立入口 `index.ts` 和插件入口 `plugin-entry.ts`，文件具体位置按 [物理架构卫生](../../约定.md#物理架构卫生) 落在相应子域，构建输出名不变。共享业务模块不得在 import 阶段注册 app 监听或启动进程。插件模式由适配模块消费 `ctx`，不执行独立入口。独立版通过本地实现使用同一业务装配，保留现有用户路径与旧迁移逻辑。
3. 明确实例生命周期。单实例内所有视图和受权服务共享一个 [HostManager](../../../src/electron/main/host/manager.ts#L89)。首次打开、服务首次调用、恢复与重试同时到达时只拉起一份 Host。失败显示可理解的原因和重试，旧回包核对 Host 代次。独立客户端同开时各自使用自己的 Host、根和锁。
4. 建立三个就绪信号，分别表示后端已握手、页面绑定完成、界面可交互。检查 [React 入口](../../../src/renderer/src/main.tsx#L32) 和 [启动遮罩](../../../src/renderer/src/components/StartupOverlay.tsx)。隐藏时不等待永远不来的动画帧。正常可见启动保留原有体验，避免一次触发两次挂载。

## 2. 按消费者逐项适配

| 改动域 | 入口 | 必做与负例 |
| --- | --- | --- |
| 页面身份 | [trusted.ts](../../../src/electron/main/ipc/trusted.ts#L16)、[IPC 注册](../../../src/electron/main/ipc/index.ts#L32) | 使用实例注入的真实页面地址、角色与代次。开发页只认本次地址，正式页匹配包内真实文件。IM 页面、嵌套 frame、已导航的原页面及错误角色拒绝调用。所有注册都有对应释放 |
| 事件 | [engine.ts](../../../src/electron/main/ipc/engine.ts#L48)、[HostManager](../../../src/electron/main/host/manager.ts#L116) | 不再依赖枚举原生窗。普通事件发主文档，控制台按既有角色收 inspect，MCP Apps 按实例定向。对外服务与 UI 共享分发器，不能覆盖唯一事件出口。凭据与打印仍走专用通道 |
| 文件与浏览器 | [files.ts](../../../src/electron/main/ipc/files.ts#L13)、[file-views.ts](../../../src/electron/main/ipc/file-views.ts#L26)、[预览](../../../src/electron/main/file-views/preview.ts#L8)、[browser.ts](../../../src/electron/main/ipc/browser/index.ts#L45) | 发送者和租约认实际主文档。移窗不断开文件/网页。重载同 URL 仍撤销旧授权。系统文件框只在动作发生时取当前父窗 |
| 控制台与窗控 | [console.ts](../../../src/electron/main/ipc/console.ts#L35)、[embedded.ts](../../../src/electron/main/ipc/embedded.ts#L31)、[window.ts](../../../src/electron/main/ipc/window.ts#L11)、[通知](../../../src/electron/main/notifications.ts#L95) | 以发送者决定窗口，独立副窗不操作 IM3。通知点击唤起正确视图，宿主切号后旧通知不能重新显示上一账号 |
| MCP 与页面工具 | [mcp.ts](../../../src/electron/main/ipc/mcp.ts#L34)、[mcp-apps.ts](../../../src/electron/main/ipc/mcp-apps.ts#L19)、[沙箱](../../../src/electron/main/sandbox-protocol.ts#L122) | 关联当前文档与实际 View 尺寸，截图和工具响应跨异步重核。隐藏、关闭、重载期间无错误实例复用。远程页没有私有 API |
| 视图外观 | [AppHeader](../../../src/renderer/src/features/shell/AppHeader.tsx#L125)、[App](../../../src/renderer/src/App.tsx)、[通用设置](../../../src/renderer/src/features/settings/GeneralSection.tsx) | 保留聊天标题和工作区标签。宿主控制的设置显示真实状态或隐藏。切换标题栏预留空间、拖拽区域与最大化状态，不重置聊天和工作区 |

### 呈现状态

| 状态 | 显示与动作 | 关闭语义 |
| --- | --- | --- |
| `standalone` | 独立版原有标题栏、窗控、托盘和设置 | 原有询问、最小化或退出 |
| `embedded` | 保留业务标题与标签，去掉三钮、占位、拖拽区和独立壳关窗确认。显示弹出动作 | 隐藏或切回 IM，主进程拒绝操纵 IM 容器 |
| `detached` | 恢复原生窗控、拖拽区及“收回 IM3”动作，无第二个托盘 | 默认收回主窗，主窗无效时隐藏等待重建 |

首帧取得正确状态，避免出现可误点的三钮。移动中由宿主串行切换，完成后推送当前状态，失败推送恢复结果。不同模式不得复用 `trusted.ts` 的角色字段。

## 3. Session、路径与运行时

1. **协议声明和处理分开。** 在 IM3 ready 前合并声明。插件 UI Session 上安装 `cogent-document`、`cogent-sandbox`、`cogent-sound` 及 [应用权限](../../../src/electron/main/app-permissions.ts)。浏览器普通与私密分区只安装各自的 `cogent-preview`。静态打印在隔离 Session 中安装 `cogent-print`，禁 JS、Node、任意外联和业务 preload。每个演示 guest 有独立内存分区，显式指定分区，不能假设嵌套 webview 继承父 Session。
2. **归属先于加载。** [webview-policy.ts](../../../src/electron/main/webview-policy.ts#L25) 仅处理本插件归属的页面，在 `will-attach` 绑定受信参数，`did-attach` 按实际 session、owner、文档代次认领。对照 [浏览器运行时](../../../src/electron/main/browser/runtime.ts#L100) 与 [profile-manager](../../../src/electron/main/browser/profile-manager.ts#L29)。只释放自身安装的权限、协议、网络监听和资源。
3. **显式路径。** 覆盖 [app-paths](../../../src/electron/main/app-paths.ts)、[Node 定位](../../../src/electron/main/host/runtime.ts#L61)、[存储根](../../../src/electron/main/storage-root.ts#L20)、配置、声音、图标、凭据、工具链和 Worker。插件内不得凭 IM3 的 `app.isPackaged`、`process.resourcesPath` 或当前目录猜 Cogent 路径。开发地址同样由实例传入。
4. **独立数据。** 真实路径核对 IM `userData`、插件根、独立版根互不包含。保留 [预览私有目录保护](../../../src/electron/main/file-views/preview-policy.ts#L17)，仅使用有效租约访问受管根。仅给 Host 及其子进程注入专用环境，`COGENT_DESKTOP_USER_DATA` 对应需保护的真实壳目录，不能误设成放行 IM 数据的目录。核对 [凭据旧迁移](../../../src/electron/main/credentials/store.ts#L43) 不触碰 IM 文件。Linux 无安全后端时不得降级明文。
5. **对外 MCP 独立实例。** [写入端](../../../src/electron/main/host/mcp-access.ts#L38)和 [读取端](../../../src/host/mcp-server/config.ts#L28) 均须指向用户所选实例。首次打开、修改设置、重启、退出分别检查，禁止因默认回落连接另一份 Cogent。禁用外部能力时不生成有效入口。

## 4. 构建和自验

- 复用 [electron.vite.config.ts](../../../electron.vite.config.ts#L58) 的共享 chunks、pi 资源定位、CJS preload、页面 CSP、Office/PDF 等产物。独立版用 `out/`，插件发布用 `out-plugin/`。构建顺序不能删除另一目标的产物。按 [目标结构](跨仓接口与制品合同.md#5-交付结构和来源) 保留实际相对位置。
- 新增 `npm run build:plugin -- --target win-x64` 与 Linux 两目标，显式检查平台能力和依赖准备。复用 [依赖收集](../../../packaging/lib/runtime-closure.mjs#L157)，让 [产物审计](../../../packaging/lib/bundle-audit.mjs#L35) 接受插件根。不得依赖上级 `node_modules` 或安装机 PATH。原生模块按 Electron Main、Node Host 的实际加载环境分别验。
- 实测独立版、SDK 模拟宿主和 IM3 装载。先在一台可用目标机跑通主界面、模型配置、会话、流式、预览、权限、控制台与退出。交付插件包摘要、独立版未受影响的证据、各 Session 归属表和未验目标。全平台干净机验证在 G7。
- 失败回退只卸下测试插件来源，独立入口可继续工作。保留两边资料及诊断，不用清库或复制真实凭据复原。**交 G4 待审，停止。**
