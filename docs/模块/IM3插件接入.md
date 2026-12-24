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

内嵌工作区外沿由 IM3 通用 View 层使用原生圆角裁剪，跟随 IM 内容卡的 6 CSS px、主题底色与缩放；弹出取消该卡片裁剪，收回恢复。Cogent 不维护另一套宿主圆角 CSS，页面、草稿和租约在移窗时保留。

当前消费开发归档 `@im3/plugin-sdk@1.5.0`，主适配使用 `NativeDelayedWorkspaceContext`。IM3 在创建页面前提供专属 Session，
Cogent 在首个可信文档导航前绑定 IPC、角色和窗控。宿主给私有 preload 传入通用的
`--im3-plugin-presentation=embedded|detached` 和 `--im3-plugin-view-role=<role>`。
迁移开始发布 `migrating=true`，成功、失败恢复以及主窗暂缺的收尾均先清标志，再发布最终事件与返回值。
内嵌头部右端的弹出按钮与“视图”菜单共用移窗动作，独立窗从菜单收回。迁移中两处都禁用，完成后恢复。最大化与还原由当前容器事件同步现有窗控渠道。
弹出后宿主恢复 IM 内容与原业务导航，不把已搬走的 View 继续当作右侧选中内容；收回再恢复插件选中。

控制台、内嵌 demo 经插件的声明窗口入口创建；各自绑定角色与 Cogent preload。
文件选择等 Electron 原生对话框直接使用当前容器为 parent，不因 parent 是 IM3 主窗而注入 IM3 preload。
业务子窗须由实例追踪，模态操作经宿主端口协调；不能按任意 `BrowserWindow` 认领主页面。

`window.cogent.im.native` 的选文件、截图、选人和开聊沿主文档专属 IPC 调用 `ctx.im.native`。设置页显示当前可访问的 IM 显示名和账号状态。
IM3 把审批限定到具体制品和实例，调用时再次核对文档和账号。客户配置用 `plugin` 数组选择插件。
纯网页插件、独立服务插件与受信原生应用的通用合同由 IM3 工程维护；旧 Agent 入口不再选择或激活提供者。

## IM3 业务页操作（P5）

IM3 插件态开启「设置 → 浏览器」总开关与「允许 AI 查看与操作 IM3 业务页」（默认关）后，插件后台挂接 `Im3PageRegistry` 与共享纯页面控制内核薄壳，支持在主窗、业务 `<webview>`、抽屉及独立弹窗上动态发现、后台只读观察与受控写入，不依赖 Cogent 聊天窗，也不改 `im3-plugin` 源码。[发现与互斥](../../src/electron/main/browser/im3/discovery.ts) · [控制薄壳](../../src/electron/main/browser/im3/control.ts) · [缩略图预览](../../src/electron/main/browser/im3/thumbnails.ts)

- 发现清单过滤内部壳页与登录/空白/截图页，保留主窗与 `http(s)` 业务页，按账号作用域隔离旧 guest，并在全部出口清洗敏感查询参数。
- 插件选中态覆盖活动 `<webview>` 时，`writeBlockReason()` 对写动作先以 `unsent: true` 阻断并提示调用 `display` 无损露出（不误锁 `ActionLedger`）；只读观察与主窗侧栏导航不受阻断。
- 开态同步暴露内置技能 `im3-guide`（关态 `skills.list` 与模型清单均过滤，0 token）、顶部可选预览入口（默认关）及 `/im` 快捷预览墙。
- IM3 业务页写动作同时观测 `onPageCreated`（回执 `im3OpenedPages`）与宿主可选的 `observeExternalOpen` 端口（新版 `im3-plugin` 注入，回执脱敏 `externalOpened` 并立即以 `done` 收口防重提；旧宿主无该端口时由 `im3-guide` 规则兜底禁止重复点击外链/「查看详情」）。

验收：Windows 真实 IM3 联调（P5.0–P5.3）及 10 场景仿真宿主真实模型评测（`m01`–`m10`）通过，详见 [P5 方案](../计划/工作区协同与浏览器操作/P5-IM3业务页面操作.md) 与 [优化记录](../计划/工作区协同与浏览器操作/浏览器操作优化记录.md)；企业复杂 OA 与 Linux 待验。

## Cogent 后台请求

两个入口向共享运行时提供同一种会话来源。插件适配器跟随 IM3 授权和 `chatServer`。独立入口默认以空会话启动，本地功能照常运行。独立 Main 可以成对更新服务地址和 Token、撤销会话，并在应用退出时清除内存值。[插件适配器](../../src/electron/main/plugin/im-adapter.ts) · [独立入口装配](../../src/electron/main/index.ts#L165)

Host 启动和会话更新只接收可用性与修订号。实际请求才经同代私有 stdio 读取当前地址和 Token。HTTP 客户端保留部署路径，随修订变化取消旧任务，Host 重启后继续向同一来源取值。[HTTP 客户端](../../src/host/runtime/im/chat-client.ts)

验收：两种来源经过共享运行时和真实 Host 请求本地合成服务，覆盖无视图、按需取值、分页、换代取消、撤销恢复和重启。HTTP/WS 鉴权测试覆盖网络入口拒绝私有方法。[会话集成](../../tests/integration/im-session.test.ts) · [HTTP/WS 鉴权](../../tests/integration/http-auth.test.ts)

## 宿主菜单与实时浮层

插件清单的 `views` 声明工作区，`menus` 声明入口。Cogent 提供 `cogent/open`，默认位于 `sidebar`，按需打开 `cogent/workspace`。图标来自包内 `resources/icons/icon.png`。IM3 的本地项目组可覆盖插槽、排序、标题和显隐。

IM 用户菜单、业务 popup、更多、企业菜单和抽屉由 IM3 的一个同窗共享 `WebContentsView` 承载。它与 Cogent 工作区是不同的文档；浮层打开时工作区保持绘制，不截图、不暂停，也不给 Cogent 注入 IM `native`。没有工作区或本地 `pluginPlatform.workspaceMode="off"` 时，IM 使用原 DOM 菜单路径。详细步骤与本轮证据见[菜单与共享浮层接入单](../计划/IM3插件化/插件菜单与共享浮层接入单.md)。

## 存储、运行时与生命周期

语义 owner 是 Cogent 业务实例；IM3 注入安装根、账号作用域业务根、桌面 userData、专属 session 和 partition 前缀。
`app-paths.ts`、`storage-root.ts`、browser profile、凭据、协议和预览按实例取路径，
插件不改 IM3 的 `app.setPath`、环境变量或默认 session。独立版现有资料不被自动迁入插件业务根。

Cogent 资料由原存储实现单写，壳和 Host 的存储租约防重复占用；配置持久化与就绪语义仍由各业务 owner 负责。
已启用且受信的 Cogent 声明 `onAuthenticated`。IM3 在登录和旧账号排空后异步激活后台，首次打开工作区与后台调度共享同一激活任务。
插件激活后，Host 独立完成握手并发布 `running`。视图崩溃、重载或销毁只清理视图和文档，重新打开从当前 Host 拉取会话状态。
验收入口和平台状态见[无头常驻方案](../计划/IM3插件化/无头常驻与视图延迟挂载方案.md#7-实施与验收)。

宿主负责安装、启停及账号生命周期；插件负责停止服务、释放页面 IPC/协议/worker、排空 Host，再释放业务根租约。
退出任一资源失败需保留诊断；没有完成资源排空时不能提前把写锁交给下一实例。

插件候选包自带 Node、工具链、资源、运行依赖与许可，不借 IM3 或系统 PATH 取得运行时。
`resources/html-render/` 提供对话内可视化用的图表库。展示协议复用宿主的 `cogent-sandbox:`，按实例的 Session 和主文档授权，
离屏执行器使用自己的非持久 Session。[对话内 HTML 可视化](对话内HTML可视化.md)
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
首次发布链接前，会显式预转换 renderer 入口及已发现的模块依赖；并发限制为 16，CSS 内部导入沿入口合并。
准备期间终端显示 `Renderer preparing`，完成才显示 `READY`；超时或转换失败保留旧链接并发布失败状态。
此过程不执行页面或启动 Host，只减少开发服务冷图在用户点击后才转换的等待。正式包不走 Vite，不能套用该性能结论。
IM3 使用 `--plugin-dev <link.json> --plugin-dev-im=cogent` 联调当前账号、Token、服务配置和窗口动作。Windows 候选另外用合成身份验证按需取值与续期。renderer HMR、preload 页面重载、Host 重启和原生模块重启分层处理。[开发命令](../计划/IM3插件化/G5-双仓联调与完整工作区.md)
早期 A/C/D 对照和候选资料隔离见[R1–R7 用户真机测试手册](../计划/IM3插件化/实施记录/R1-R7-用户真机测试手册.md)。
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

2026-12-14 补充真实切号回归：原 `changeUserInfo` 用例不替代用户菜单“切换账号”的 Login/Main 更替。
IM3 共享浮层需保留绑定时的 WebContents 身份，不能在旧 BrowserWindow 的 `closed` 回调或下一次绑定时重新读取其 getter。
本次修复在宿主侧；Cogent 开发插件已完成两轮完整登录窗切换、可见输入、会话隔离、实际 Host PID 和写锁复验。

开发重启还须区分进程与开发服务会话：IM3 启动器等待 link、准备状态和服务 nonce 一致，运行中的 IM3 则始终绑定原 nonce。
Cogent 开发服务换代需等待新的 READY 后重启 IM3，不通过切号或取消 preload 身份校验来恢复。
开发资料独立按 link 路径与插件 ID 绑定稳定 profile，nonce 换代不再改变模型、密钥和会话存储根；首次沿用当前旧 profile，历史其他目录不自动合并。账号与部署作用域仍隔离。
切号的登录名按原存储字节恢复，登录窗在旧 Main 销毁后显式显示并取得焦点；操作步骤见上述真机测试手册。
