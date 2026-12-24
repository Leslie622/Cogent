# Cogent 作为 IM3 插件接入的 v2.1 复审

2026-12-12 历史复审。当前执行请读 [v3.0 总纲](../IM3插件化接入方案.md)。以下判断针对原提交中的 v2.1 实施方案、[首轮审批意见](IM3插件化接入方案-审批意见.md)和 [S1 报告](IM3插件化接入方案-S1验证报告.md)。本次只评估 IM3 做宿主、Cogent 做第一方原生插件。提交 `d4b9d6347c8fb3f7c009725f64a51bf7a7ff5183` 只改了四份文档。下文保留复审当时的技术判断。用户随后明确 Cogent 要替代旧 Agent，允许退役，不阻塞时可以保留旧代码，执行以 [G6](../G6-旧Agent替代与退役.md) 为准。

**认可接入方向，v2.1 退回修订。可以继续 S1，暂缓冻结合同、全面进入 S2 和退役旧 Agent。** 在 Windows 上，两个测试页分别加载了两边的真实 preload，Cogent 的 View 往返两窗时持续收到真实 Host 转发的模拟模型回复。当前最影响交付的三件事是客户包仍声明旧依赖、数据根选址可能破坏文件预览、首发文本接口无法等价替代旧 Agent。能打开 Cogent、允许远程 IM 页调用 Agent、下线旧 Agent 应分别验收。

## 1. 技术可行性与边界

IM3 当前的 `electron/main/core/plugins/plugin-manager.js:202–249` 通过 `plugin-host.js:143` 拉起子进程。下文 IM3 的 `core/` 和 `features/` 均相对 `electron/main/`。Cogent 的窗口、协议、文件对话框和系统通知需要 Electron Main 参与。直接把 Cogent 目录放进这套 sidecar 加载器无法获得这些能力。建议保留 v2.1 的第一方 Main 适配、私有 preload、独立 Node 22 Host 和独立出包，先做出一条能验收的完整调用链。

- **迁移有实证。** 3 次 Windows 隐藏窗口实验中，容器 ID 均为 `1 → 2 → 1`，View ID 为 `5`，内层 guest ID 为 `6`，文档代次为 `1`，页面均只加载一次。三次落点分别通过真实 preload 和 `handleTrusted` 读取会话列表。每轮收到三段按序文本和一次 `run.completed`，Host 停止，销毁容器后仍需显式关闭 View。
- **现有代码须适配。** [事件出口](../../../../src/electron/main/ipc/engine.ts#L48) 枚举原生窗口，实验中该枚举没有 View。[文件](../../../../src/electron/main/ipc/files.ts#L13)、[浏览器](../../../../src/electron/main/ipc/browser/index.ts#L45)与[文件租约](../../../../src/electron/main/ipc/file-views.ts#L26)仍认容器文档。实验使用定向投递夹具，未验证现成 Main 可以直接加载。`HostManager` 的 [setEventSink](../../../../src/electron/main/host/manager.ts#L116) 只有一个槽位，UI 和总线应共用一个分发入口，分别过滤。第二次注册会覆盖第一次。
- **同一进程有共同约束。** Main 故障、GPU 政策和 browser 级 CDP 作用于整个应用。独立窗口、不同 preload 和 Session 可以隔离页面能力与站点数据，无法消除这些共同约束。如果客户要求两套 GPU 策略、保留全局关闭 Web 安全的旧行为，或要求完整 browser 级自动化同时对 Cogent 强隔离，该客户不满足当前同进程方案的前提。须先改变对应要求，或另行评估进程隔离。

## 2. 必须修订的项目

### P1-1 · 开发基线和客户包模板已分叉

对应方案 §4.1、§4.4 和 S1 报告第 114 行。IM3 `4da123561` 根 `package.json:48` 已锁 Electron `40.9.3` 并移除 `@nut-tree/nut-js`，`pack/package.json:30,50` 仍声明 `^3.1.2` 与 Electron `^22.3.27`。`pack/build:946,1005–1017` 读取后者并把渲染结果写回打包中转目录，Linux 也从同一模板渲染。仅凭开发启动或裸 `--dir` 无法认定客户包实际采用哪个 Electron 版本。

独立副本运行 `npm test`，`pack/verify-render.js` 报三处失败。准备两份 sidecar 后只消除了一处，余下两处正是 `verify-render.js:178–179` 的生产和开发依赖比对。仅在试验副本把这两个声明对齐后，渲染验证通过，随即还原模板。**S1 中“全部由 sidecar 未准备导致”的归因不成立。**

同一变更还影响 IM3 投屏受控端。`electron/main/features/remote-control/mouse.js:12–21,76–98` 在缺依赖时跳过键鼠操作。截图可用不能证明远程控制可用。`core/plugins/runtime-registry.js:41–60` 还会把 `22.0.0`、`22.18.0` 都判为满足 `>=22.19`，本次复现。Cogent [Host 自己仍执行精确版本检查](../../../../src/electron/main/host/manager.ts#L493)。

**建议验收**　统一根清单、模板和锁文件的依赖来源，明确键鼠实现或批准功能缩减。修正版本判断，覆盖最低版本前后。用实际客户打包入口核对最终 `process.versions`、插件闭包和键鼠控制，分别验证含与不含 Cogent 的包。渲染校验通过只覆盖构建配置，最终运行版本仍需从安装包核验。

### P1-2 · `dataRoot` 与 `userData` 的包含关系会改变功能

对应方案第 106、249、307 行。IM3 的 `features/startup/app-globals.js:118` 用 `app.getPath('userData')` 生成 `userDataPath`。若将“IM3 数据根下”落实为 `<userData>/plugins-data/cogent`，即使跳过迁移，Cogent [网页预览策略](../../../../src/electron/main/file-views/preview-policy.ts#L17)仍拒绝整个 Electron `userData` 子树。受管根只豁免自身的 Host 保护。[调用点](../../../../src/electron/main/file-views/preview.ts#L13)会在预览准备阶段遇到该拒绝。

对照实验调用实际 `createPreviewPolicy`，使用两个隔离进程、相同的 `workspace/draft-a/index.html` 和受管根。嵌套目录返回“应用数据目录不能作为网页资源目录”，与 `userData` 并列的根返回 `index.html`。这只证实受管 HTML 的这条路径，其他普通项目文件不作同样推断。

**建议验收**　宿主分配独立、稳定、与 IM3 `userData` 和独立版 `~/.cogent` 都不重叠的数据根，按真实路径验证。保留对 IM 私有目录的拒绝规则。区分业务文件与 Chromium 分区数据，实验中持久 Session 仍写入 `sessionData/Partitions/probe-ui`。明确配置、缓存、备份与卸载各自的范围。覆盖草稿预览、附件、办公产物、浏览器资料和独立版并存。

还有一个独立入口需要接线。[Main](../../../../src/electron/main/host/mcp-access.ts#L38)按自身根写对外 MCP 连接信息，[独立 MCP 入口](../../../../src/host/mcp-server/config.ts#L28)按调用进程的环境或默认目录寻找。若要保留插件版对外 MCP，须让客户端启动配置明确选择对应实例，实测两份应用同时运行和一方退出。禁止修改 IM3 全局环境。若首发关闭该能力，需明确告知用户。

### P1-3 · 旧 Agent 退役存在确定的调用差异

方案第 25、166、222、283 行规定首发仅提供自有文本会话并移除旧入口。IM3 `electron/preload/parts/agent.js:208–260` 与 `doc/native/chat.md:21–74` 要求 `conversationId`、回调事件、`stop`、`clean_conversation`、`unsubscribe`、`finished`，另有附件和 `native.skills`。`native.call('chat')` 只覆盖一种调用方式。直接调用 `native.chat` 的页面不会经过该分支。明确返回停用错误也意味着该功能已消失。

旧目录还有装配依赖。`electron/main/index.js:57–65`、`features/startup/on-app-ready.js:80,116`、`features/session/auth-flow.js:93,139`、`features/session/exit-flow.js:29`、`electron/preload/index.js:21–23` 和 `app/main/index.html:2111–2123` 涉及启动、登录、刷新、登出、预加载和本地菜单。部分在模块加载或登录时直接调用。只处理 automation 的错误格式器和资源路径仍可能导致构建、启动或登录失败。

**建议验收**　按实际远程 static 版本建立消费清单，逐项标为兼容、已切换或明确下线。兼容层要处理会话映射、一次终态、停止、清空、重连和附件授权。对不承接的模型配置下发、企业技能、远端对话桥、DreamBot 和旧会话导入逐项确认产品影响。只读归档仅保留旧数据，继续原会话还需要转换和导入。退役前在物理移走旧目录的副本跑启动、登录、切号、automation 单独启用、更新和客户打包，并准备可回退版本。

### P1-4 · 对外文本会话还缺少执行范围和结果范围

方案第 150–171 行已经要求来源校验、自有会话和 `ask`。仍须定义模型能调用哪些工具、会话可继承哪些上下文、哪些结果会发回 IM。Cogent [无项目时的工作根](../../../../src/host/runtime/session/manager.ts#L702)可回落到用户主目录，[普通会话](../../../../src/host/kernel/pi-session-factory.ts#L434)会装入本地工具，[审批判定](../../../../src/host/runtime/session/interaction-broker.ts#L240)对普通内置读操作可直接放行。现有 [Guest 过滤](../../../../src/host/http/guest-access.ts#L79)约束调用和归属，不能单独兑现“仅文本”的产品含义。

IM3 的 `electron/preload/parts/system.js:68–77` 还保留通用调用方法。Cogent [已有通道](../../../../src/shared/ipc.ts#L48) 使用 `app:*`、`engine:*`、`window:*` 等名称。方案中的 `cogent:*` 是目标约定，实施时应统一核对调用与监听两端，所有授权均在 Main 核验。

**建议验收**　首发远程文本服务建议默认关闭本地工具、项目上下文、自动技能、MCP 与委派，确有业务需要再按能力授权。由 Host 固化调用主体、权限上限和资料范围，快照与流式结果使用同一份输出字段清单。明确页面实例、文档代次、登录代次、Host 代次与会话的绑定关系。同源两个页面并发、导航后重连、超时重试、撤销时存在已受理回合都要有确定结果。若暂时做不到，先只开放可信壳显示 Cogent 视图，远程文本服务单独验收。

### P1-5 · 退出到登录页、退出进程和更新必须分开处理

IM3 `features/session/exit-flow.js:18–57,167–207` 的普通登出会回到登录窗，清理的是登录窗或主窗所在 Session。插件的独立窗、浏览器分区、控制台、Host 与持久资料不会仅因主窗销毁或总线退订而自动消失。方案第 28、111 行接受按 OS 用户共享数据，未规定下一位 IM 用户可否看到上一位的本地工作区。

**建议验收**　明确是共享 OS 个人工作区还是按 IM 身份隔离。共享模式也要说明重开时的可见范围。普通登出立即停外部入口，处理在途外部回合、待审批、通知、独立窗与附属窗，再允许下一次登录。若客户要求账号隔离，独立数据根、浏览器分区与 Host 都要跟随账号切换，现有首发范围不满足这类客户。

真正退出时在 `features/updater/index.js:73` 的 `quitAndInstall()` 调用前等待统一清理。区分 [Main 的 shell 锁](../../../../src/electron/main/index.ts#L315)和 [Host 自己的写锁](../../../../src/host/host-main.ts#L390)。停止接受新业务后保留在途清理确认，收尾失败要保留诊断和锁的正确归属。覆盖更新与退出竞态、激活超时后的迟到注册、慢打印、Host 重启和系统中断后的恢复。Windows 系统关机和注销不保证发出常规退出事件。

## 3. 双方功能的联调清单

| 功能 | 接入后的判断 | 产品验收 |
| --- | --- | --- |
| IM3 登录、消息、通讯录、标签页 | 业务页面大多由服务器下发。测试页没有覆盖真实登录、上传、历史数据和音视频 | 用客户部署验证账号登录、扫码、收发、拖放附件、会话恢复、通知跳转、通话和屏幕共享。查远程代码是否使用已移除的 `openDatabase` 或 `File.path`，复测跨站 PDF、证书、Cookie、内网请求 |
| IM3 消息可读性 | `core/window-readable.js:36–46` 只看主窗展示、聚焦、最小化及静默状态，`features/windows/main-window.js:179–186` 只跟踪窗口事件。用户在同窗切到 Cogent 时主窗仍可能有焦点 | 新消息在 Cogent 覆盖聊天页时不误清角标、不误发已读。切回聊天、弹出 Cogent、静默启动、托盘还原分别核实。实际回执取决于远程页，尚未确认出现误读 |
| IM3 远程首页、大屏 | `features/windows/main-window.js:68–94` 与 `features/windows/web-kiosk.js:243–245` 可绕开本地 `app/main/index.html`。仅改本地侧栏不能覆盖这类客户 | 指定哪些壳提供内嵌入口。远程首页或大屏可由可信菜单打开独立窗，或者在该配置明确隐藏功能。保留主壳专属的窗口控制权 |
| IM3 截图、投屏和 automation | 截图、受控键鼠和 OA 自动化属于不同链路。`features/automation/invoker.js:86–155` 依赖发送页面及 OA 所属链，`plugins/automation/automation.js:898` 使用 browser 级目标列表 | 核实截图选区、恢复与取消、投屏控制、OA 确认和取消。关闭 automation 的包不开调试端点。开启时核对真实目标与进程归属，保留当前信任说明 |
| Cogent 主窗、控制台、通知 | [窗控](../../../../src/electron/main/ipc/window.ts#L11)现按发起者寻址，[控制台](../../../../src/electron/main/ipc/console.ts#L47)有自己的窗控，[通知点击](../../../../src/electron/main/notifications.ts#L95)只显示并聚焦窗口。若按 v2.1 第 247 行将所有窗口查询替换为无参数 `containerWindow()`，控制台的关闭按钮可能误关 IM3 主窗 | 按发送者区分主 View 和副窗，内嵌态不操纵 IM3 主窗，控制台只关闭自己。点通知应选中正确视图。迁移中处理旧父窗的模态框，核对 IM 侧栏浮层、输入法、焦点、快捷键、缩放和拖拽 |
| Cogent 文件、浏览器、MCP Apps、办公 | 继续按主文档管理租约，内层 guest 与弹窗使用各自 Session。MCP Apps 用 iframe，不能用 webview 的附加测试替代 | 真实工作区打开文件、HTML、PDF、Office，测试浏览器下载、私密窗口、站点权限、页面工具、截图与静态打印。迁移保持租约，重载和崩溃撤销旧租约 |
| Cogent 桌面设置和性能 | IM3 `features/startup/app-globals.js:29–60` 与 [Cogent 启动设置](../../../../src/electron/main/index.ts#L43)的 GPU 策略不同。Cogent 设置中的关闭行为、硬件加速在插件中不再独立决定。`backgroundThrottling: false` 也会影响共窗绘制 | 插件模式清楚标出由宿主管理的选项，独立模式保持原行为。对比不开插件、打开、隐藏和流式输出时的登录耗时、首条消息延迟、内存、后台 CPU/GPU 与 PDF 滚动。当前没有性能无损证据 |

## 4. 复审当时的放行建议（已由 v3.0 取代）

1. **S1 继续验证。** 以方案第 305 行的验收要求为准，纠正 S1 报告第 337 行允许直接开始 S2 的冲突。先统一客户包基线，决定键鼠能力去留，修正版本校验，完成真实业务回归。Windows 本机已补无 CORS 头的对照，未覆盖客户内网。
2. **下一版先锁定最小接入范围。** 确定数据根、登录与退出语义、主窗与副窗的归属、首发公开能力及兼容清单。启动时冻结本地插件白名单和经宿主核准的权限，不能随后从可变 `global.config` 重新推导。`core/config-loader.js:41–67` 和 `features/session/auth-flow.js:115–131` 都会合并外部配置。预加载期只读清单并一次注册特权协议，激活失败则撤回本次注册，迟到完成不能重新发布。不可回滚的进程级设置须注明重启生效。
3. **S2 先联通一个真实插件。** 保留旧 Agent。通过原生插件制品启动真实 Cogent 主界面，验证 IM3 正常登录、插件缺失或加载失败仍可聊天、迁移不中断、两类窗口可独立关闭、完全退出后可立即重开。`web-contents-created` 发生于构造期间，实验中这时新 View 的 owner 为空。先登记归属再加载，未归属期间不套用 IM 的窗口策略。保留独立 Cogent 的原有启动、托盘和恢复测试。
4. **S3 分别验收远程服务和退役。** 真实消费者验证通过再切换调用入口。仅因新窗口可用就删除旧目录会造成兼容空档。旧入口退出前核对无插件、仅 automation、仅 Cogent、两者同启四种组合。
5. **S4 依据安装后的产物放行。** Windows x64、Linux x64 与 arm64 各验冷启动、办公及原生依赖、升级和回滚，使用无两仓源码的环境。实测安装器大小和安装后占用，复核许可与工具链。Windows 7 和 ia32 的客户范围变化须明确告知，不计入本方案通过的平台。

## 5. 证据与复验边界

- Cogent 实读 `d943738e3`，三份接入文档与 `d4b9d6347` 相同。后续提交涉及 GPU 就绪和窗口恢复。IM3 实读 `im3-plugin` 的 `s1-electron40-probe@4da123561`，基于 `45b72ca` 导入副本。测试从提交导出，未使用本机改过的 `config.json`。
- Windows x64，系统构建 26200，Node 24.14.0，Electron 40.9.3，Chromium 144.0.7559.236，Cogent 自带 Node 22.23.5。Cogent 定向 node 测试 14 文件、105 通过、2 个平台用例跳过。`guest-auth`、`host-startup`、`host-shutdown`、`external-mcp` 集成共 4 文件 10 通过。部分退出日志出现“用量服务已关闭”，未在本次核实其对用量记录的影响。
- IM3 隔离副本带仓库 `.npmrc`，`npm ci --ignore-scripts` 后执行 `npm test`。十项 `electron/tests` 脚本通过，包括 95 个 IPC 通道、104 个 preload 方法的契约检查。旧 Agent 222 例通过。整套结果仍为失败。`node scripts/prepare-sidecar-runtime.js` 后 `node pack/verify-render.js` 余两项失败。构建未执行 Electron 安装脚本，探针使用 Cogent 同版本 Electron。
- [窗口实验](../../../../tmp/im3-review-20261212/probe.cjs)使用两个隐藏 BrowserWindow、IM3 编译的 preload、Cogent 构建的 preload、真实 `HostManager`、`trusted.ts`、`host.js` 和本地模拟 SSE。Host 由测试驱动提交，页面经真实桥读列表和接收流，IM3 的配置应答用桩。未装整套双 Main、真实 React 工作区或远程聊天页。[一轮原始结果](../../../../tmp/im3-review-20261212/probe-result.json)与[目录对照结果](../../../../tmp/im3-review-20261212/preview-results.json)仅保留在本机忽略目录。
- 无全局放宽开关，两个本地 HTTP 端口模拟跨源，资源未返回 `Access-Control-Allow-Origin`。同一宿主下普通 webview 读取失败，沿用 IM3 现有 `webSecurity=false` 的测试 webview 读到固定文本。两个请求都到达服务端。该结果只说明 Chromium 的响应读取行为，正式部署优先修正服务端跨源与证书配置。未接触生产账号、真实模型、内网服务或真实更新器。未跑 Linux、GPU 交互、正式安装器及完整四关。

### 同主题源码和官方依据

| 实读版本 | 依据与适用范围 |
| --- | --- |
| pi `b4afdddf4` | [loader.ts:542–558](../../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L542) 和 [提交/丢弃调用](../../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L637)支持暂存注册、成功发布与失败退订 |
| deepseek-harness `841f76d3c` | [gateway:781–803](../../../../reference/deepseek-harness/packages/api/gateway/src/index.ts#L781)在分派前按主体、动作与资源裁决，[事件分发](../../../../reference/deepseek-harness/packages/api/gateway/src/index.ts#L610)另作校验 |
| zcode `a4b444514` | [registry.ts:312–319](../../../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L312)复用激活任务，[388–434 行](../../../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L388)校验有效上下文并清理，[权限说明](../../../../reference/zcode/packages/shared/src/extension-host/grants.ts#L3)限定同进程授权的承诺 |
| Electron `v40.9.3` | [WebContentsView](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents-view.md#L44)、[窗口回收](https://github.com/electron/electron/blob/v40.9.3/docs/api/base-window.md#L70)、[guest 创建顺序](https://github.com/electron/electron/blob/v40.9.3/lib/browser/guest-view-manager.ts#L83-L104)、[协议注册](https://github.com/electron/electron/blob/v40.9.3/docs/api/protocol.md#L38-L69)、[Session 数据](https://github.com/electron/electron/blob/v40.9.3/docs/api/app.md#L614)、[Windows 退出事件](https://github.com/electron/electron/blob/v40.9.3/docs/api/app.md#L77-L95)、[后台节流](https://github.com/electron/electron/blob/v40.9.3/docs/api/structures/web-preferences.md#L77-L84)、[File.path 移除](https://github.com/electron/electron/blob/v40.9.3/docs/breaking-changes.md#L442) |
| Electron、VS Code | [Electron 远程内容建议](https://github.com/electron/electron/blob/v40.9.3/docs/tutorial/security.md#L100-L116)说明按来源授予能力、校验 IPC 调用者的必要性。[VS Code 扩展运行权限](https://code.visualstudio.com/docs/configure/extensions/extension-runtime-security)说明本地扩展与宿主同权限的含义。两者均无法替代 IM3 产品验收 |
