# IM3 插件接入

本页记录 Cogent 作为 IM3 应用插件的当前接线。实施顺序与放行条件见
[实施总纲](../计划/IM3插件化接入方案.md)、[验收与审查手册](../计划/IM3插件化/验收与审查手册.md)；
选择依据见[技术笔记](../技术笔记/IM3插件接入.md)。这里的 IM3 应用插件与 Cogent 自身的[插件座](插件座.md)分别管理。

## 入口与进程归属

- 独立桌面入口仍为 `src/electron/main/index.ts`；IM3 入口为 `src/electron/main/plugin/plugin-entry.ts`。
  两者共用 `application/runtime.ts` 的业务装配，插件入口不执行独立版的托盘、单实例或全局退出逻辑。
- IM3 原生插件模块运行在 IM3 Electron Main，Cogent 没有第二个 Electron Main。
  Cogent Host 使用插件自带 Node 独立运行，MCP、执行工具和办公 worker 延续 Cogent 的子进程边界。
- `application/context.ts` 用 `AsyncLocalStorage<DesktopInstance>` 传递当前实例路径、session、窗口端口与释放器。
  它是同进程业务隔离，原生插件崩溃仍可能影响 IM3；不能等同进程级故障隔离。
- `ipc/trusted.ts` 将插件 IPC 注册到所属 `webContents.ipc`。身份绑定实例、角色、真实文档、顶层 frame 与导航代次，
  跨异步操作再次核对；实例释放时移除注册，宿主全局 `ipcMain` 不承担插件业务路由。

## 页面、窗口与宿主能力

IM3 用自己的页面容器管理 Cogent 主页面，Cogent renderer 继续消费 `window.cogent`，不取得 IM3 的 `window.native`。
主页面内嵌与独立呈现沿同一页面身份迁移，`shared/presentation.ts` 和 `preload/host-bridge.ts` 提供状态、订阅与 attach/detach。
renderer 根据状态显示标题栏及关闭行为；Main 同时拒绝内嵌主页面对 IM3 宿主窗的关闭、最小化和最大化操作。

当前消费 `@im3/plugin-sdk@1.2.0` / Host API `1.2.0`，主适配使用 SDK 的 `NativeWorkspaceContext`，
不再在 Cogent 复制公共 Main 端口类型。宿主给私有 preload 传入通用的
`--im3-plugin-presentation=embedded|detached`；参数不包含插件业务名。
迁移开始发布 `migrating=true`，成功、失败恢复以及主窗暂缺的收尾均先清标志，再发布最终事件与返回值。
React 菜单在迁移中禁用，完成后可再次操作；最大化与还原由当前容器事件同步现有窗控渠道。
弹出后宿主恢复 IM 内容与原业务导航，不把已搬走的 View 继续当作右侧选中内容；收回再恢复插件选中。

控制台、内嵌 demo 经插件的声明窗口入口创建；各自绑定角色与 Cogent preload。
文件选择等 Electron 原生对话框直接使用当前容器为 parent，不因 parent 是 IM3 主窗而注入 IM3 preload。
业务子窗须由实例追踪，模态操作经宿主端口协调；不能按任意 `BrowserWindow` 认领主页面。

`cogent.host.has/invoke` 沿受信 Cogent IPC → 插件 `ctx.imHost` → IM3 能力服务调用。
清单、宿主支持、用户授权和当前生命周期决定能否使用；不提供任意 native 方法名转发。
纯网页插件、独立服务插件与受信原生应用的通用合同由 IM3 工程维护；旧 Agent 入口不再选择或激活提供者。

## 存储、运行时与生命周期

语义 owner 是 Cogent 业务实例；IM3 注入安装根、账号作用域业务根、桌面 userData、专属 session 和 partition 前缀。
`app-paths.ts`、`storage-root.ts`、browser profile、凭据、协议和预览按实例取路径，
插件不改 IM3 的 `app.setPath`、环境变量或默认 session。独立版现有资料不被自动迁入插件业务根。

Cogent 资料由原存储实现单写，壳和 Host 的存储租约防重复占用；配置持久化与就绪语义仍由各业务 owner 负责。
宿主负责安装、启停及账号生命周期；插件负责停止服务、释放页面 IPC/协议/worker、排空 Host，再释放业务根租约。
退出任一资源失败需保留诊断；没有完成资源排空时不能提前把写锁交给下一实例。

插件候选包自带 Node、工具链、资源、运行依赖与许可，不借 IM3 或系统 PATH 取得运行时。
`npm run build:plugin` 生成版本化候选目录、摘要索引和 ZIP；`plugin:verify` 要求外部提供的索引 SHA256。
哈希索引用于完整性检查，发行可信来源和客户签收另按 G7 验收，不能把本机生成摘要当成发行签名。

浏览器退出只重试失败的连接、权限处理器、协议或授权释放步骤。已撤销的预览 URL 不再有效，
即使清理失败也不能借用该 URL 重新读取。副窗及通知正常关闭时即时解除实例登记。
工作区切号验收须同时检查当前主窗、可见 View、实际输入和新账号资料，详见[第二轮复验](../计划/IM3插件化/实施记录/S1-S9-修订与整包验收.md)。

## 旧 Agent 退役

当前替代范围是使用 Cogent 完整工作区，旧 Agent 引擎、菜单与其专属业务载荷退役。
本轮误加的 `plugin/assistant-service.ts`、Host `runtime/im-assistant/`、`protocol/im-assistant.ts` 及
`im.assistant.*` / `imAssistant.*` 注册已移除，不再维持纯文本协议或新旧后端选择。
未改动的远程 static 可能探测原入口，因此 IM3 本地保留最小停用响应；`native.chat` 与 `native.call('chat')`
不会启动 Cogent、调用模型或创建旧业务请求。`native.call` 其他非 Agent 分支、automation、DreamBot 与共享平台保留。
旧用户资料不删除、不自动迁移；未来业务按实际需要增加。历史失败证据见
[G6 兼容接管记录](../计划/IM3插件化/实施记录/G6-兼容接管记录.md)，现行目标见
[G6 退役执行单](../计划/IM3插件化/G6-旧Agent替代与退役.md)。

## 联调与验收

`npm run dev:plugin` 只构建插件并启动专属 renderer 服务，生成带 nonce/代次的开发链接，不启动第二个 Electron。
用户启动命令、开发授权、调试、A/C/D 对照和候选资料隔离见
[R1–R7 用户真机测试手册](../计划/IM3插件化/实施记录/R1-R7-用户真机测试手册.md)。
IM3 使用显式 `--plugin-dev <link.json>` 接入；renderer HMR、preload 页面重载、Host 重启和原生模块重启分层处理。
涉及任务或输入状态的更新须确认 checkpoint，正式更新器不接管开发实例。

验收：实例上下文、私有 IPC、presentation、Host 代次、打包完整性均有对应
`tests/electron/main/application/`、`tests/electron/main/plugin/`、`tests/electron/preload/host-bridge.test.ts`、
`tests/packaging/plugin-artifact.test.ts` 回归。
真实 IM3 Main 的窗口与旧入口停用负例验收脚本位于 IM3 工程；实际结果与未验平台以实施记录为准，
真实客户 static、OA、Linux 桌面和人工窗口操作不能由模拟服务或 stub 测试替代。

R2 回归另外覆盖两轮真实 React 菜单输入、相同 WebContents/timeOrigin、普通副窗改父、失败回挂、
主窗缺失、并发迁移、原生 modal 拒迁移。IM3 的 View 清理按实例去重，等待所有已登记文档的 destroyed；
失败保留原 owner 和重试入口，禁止在旧资源尚未清完时重新创建同键 View。账号清理失败会阻断插件访问，
后续账号发布必须实际重试并排空失败 owner，原 IM 页面继续可用。
