# IM3 插件接入的边界与取舍

当前接线见[模块页](../../模块/IM3插件接入.md)，完整调研与方案比较见
[通用插件平台与接入选型](../../计划/IM3插件化/IM3通用插件平台与Cogent接入选型.md)。
本文整理已完成的同主题源码研究与当前实现，不把文档整理当成新的实机验证。

## 要解决的问题

Cogent 和 IM3 各自维护和构建；Cogent 最终成为 IM3 侧栏中的完整应用，并保留独立桌面形态。
客户远程 static 不允许改造，IM3 的既有业务和 Electron 运行环境也必须保持原有归属。
通用插件能力需要同时容纳网页、独立服务与受信原生应用，不能把 Cogent 业务变成宿主的特别分支。

这要求把应用业务装配与独立桌面壳分开：完整 Cogent renderer/Host 能力复用，
窗口归属、账号作用域、安装更新与宿主能力授权则由 IM3 明确供给。
若直接运行两个 Main 入口，重复托盘、退出、单实例和全局 IPC 会互相干扰；若把 Cogent 当远程网页，
其文件预览、可信 preload、浏览器租约和本地引擎又不能仅靠一个普通 iframe 获得原有能力。

## 为什么按实例传递环境

Electron `app`、Main 模块缓存和默认 session 是进程级对象。插件 Main 与宿主 Main 同进程，
靠 `app.setPath` 或临时修改 `process.env` 切换 Cogent 环境会污染并发业务。
当前实现用 `DesktopInstance` 和 AsyncLocalStorage 保持现有模块的实例访问，并经明确端口取得路径、窗口、session 和生命周期。
特权 IPC 直接属于插件 WebContents；文档、角色、frame 和代次共同证明调用者，而非仅按一个 URL 字符串放行。

实例上下文降低接入改造量，但不构成安全沙箱。受信原生代码仍与宿主共享 Main 的权限与故障影响范围。
若产品要求任意原生插件崩溃也不能影响宿主，需要另选独立进程架构，不能用更多 try/catch 宣称解决。
Cogent 的高负载 Agent 引擎已在独立 Node Host，UI 只是私有 preload 连接的客户端。

## 能力与数据为何分开

Cogent 主页面使用 `window.cogent.im.native`，Main 通过生命周期约束下的 `ctx.im` 转到 IM3 原有服务。
弹新网页窗口与打开系统文件选择框分别受窗口声明和原生能力约束；parent 容器不决定 preload 身份。
主页面移入独立窗后仍保有同一 WebContents，工具、草稿和浏览器租约的 owner 不随窗口装饰变化。

共享一个 Electron 安装不意味着资料应写到同一目录。IM3 注入专属账号业务根，Cogent 自己拥有业务存储与写锁。
运行时随 Cogent 包分发，Host、MCP 和工具子进程取得投影后的环境；不通过全局 PATH 或宿主 userData 寻找隐式依赖。
这样把共享限制在必要的窗口容器、Electron API 和明示能力上。

IM3 在账号和配置生效时发布只读投影。Token 按请求读取，变更通知只含可用性和修订号。Cogent 在 Node Host 选择请求路径、校验响应并处理结果。续期和配置换址时取消旧请求。库存夹具使用同一工厂，审批只开放显示名和选人。[设计对照](../../计划/IM3插件化/IM宿主能力统一接入方案.md#5-设计对照)

独立入口把会话留在应用 Main，窗口重建和 Host 重启期间继续持有。每次更新成对替换地址和 Token，旧修订随即失效。逐请求读取参考 deepseek-harness `841f76d3c` 的凭据解析。退出时清除会话和订阅，采用 pi `b4afdddf4` 与 zcode `a4b444514` 的订阅随所有者释放原则。[独立入口装配](../../../src/electron/main/index.ts#L165) · [deepseek-harness](../../../reference/deepseek-harness/packages/credentials/credentials/src/index.ts#L210) · [pi](../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L200) · [zcode](../../../reference/zcode/packages/desktop/src/extension-host/extensionContext.ts#L232)

## 呈现事务与公共端口的修订

嵌入式工作区由 Cogent 自己绘制弹出按钮，宿主标题栏只保留 IM 窗控。紧凑和展开两种菜单仍可弹出或收回，三处入口复用同一呈现状态。IM 本地菜单、popup 和抽屉由宿主同窗共享浮层呈现，工作区原生 View 持续绘制。之前的静帧交接已移除。

独立复审 R2 证明，原迁移事件先于 `finally` 清除 `migrating`，preload 保留该事件后，真实「收回 IM3」菜单
一直拒绝点击。修订将最终通知移到清标志之后；开始、成功、恢复和主窗缺失都以同一个 View owner 表达。
事件和应答的竞态仍由 preload 的操作号与事件修订号处理，不依赖延时重新拉状态。
弹出时另归还 IM 右侧显示权，避免本地壳继续隐藏业务 guest 而只剩空白。

SDK 1.2.0 将 `desktopUserData`、`getContainer`、`trackChild`、`withModal`、视图尺寸、chrome、contents
订阅和焦点端口纳入公共类型，完整工作区消费 `NativeWorkspaceContext`。Host API 1.2.0 的 preload 参数
改为 `--im3-plugin-presentation`。无关 inventory 原生插件与 Cogent 使用相同端口，并通过真实 IM3 Main
加载、模态拒迁移和普通副窗换父；这比只让 Cogent 自己重新声明一个可编译接口更能检验通用性。

补充审查还发现，清理失败后删掉 View record 会丢失尚存文档的重试 owner，副窗容器关闭也不等于其
WebContents 已 destroyed。现在并发清理共享同一次任务，全部登记文档确认销毁后才移除 record；超时或
异常保留失败 owner、移除本次等待 listener，后续显式重试。账号清理结果向调用方汇总，不能只记录后换代。
真实 Electron 随后暴露另一层差异：容器或 View 销毁后，其 `webContents` getter 可能已经失效。
销毁回调和重试因此必须保留创建时的 WebContents 引用，不能在回调中重新从已销毁 View/BrowserWindow 读取。
本轮先留下失败诊断，再固定文档引用并加入模拟 getter 清空的确定性回归；新版真实 Electron 10 项和实际退出通过。

## 菜单与页面解耦

SDK 1.3.0 把 `menus` 与 `views` 分开；省略菜单时按旧 `placement` 合成默认入口，显式空数组则无入口。宿主只接收稳定菜单 ID，点击时重新解析受信目标、目录修订及账号代次。原生主工作区按首个声明的 view 固定，多个入口不会改变主实例的身份。命令复用服务路由，按插件和命令归并，主文档重载、切号及退出均撤销在途请求。

同主题参考仍为下表的 pi 命令注册和 zcode 静态贡献：定义身份、执行归属与视觉位置分开。IM3 特有的原生合成层级不能直接由参考实现推出；本轮使用正式主壳、真实 WebContentsView、系统窗口像素与输入证明，结果以[接入单](../../计划/IM3插件化/插件菜单与共享浮层接入单.md)链接的实施记录为准。

## 登录后激活与视图挂载

`onAuthenticated` 将插件运行期限绑定账号代次。账号排空完成后调度后台激活，点击工作区也进入同一激活队列。
`PluginManager` 按现有策略核对原生审批、已发现的清单与安装摘要，程序就绪由 `HostManager` 在本代握手后发布。
首个文档可以先于或晚于实例订阅到达，IM3 统一在导航前完成绑定。视图回收保留实例订阅，重新打开连接在运行的 Host。

pi `b4afdddf44e0` 在 `packages/coding-agent/src/modes/rpc/rpc-mode.ts:469-484,693-694` 提供无界面状态与消息查询。
deepseek-harness `841f76d3c519` 在 `apps/desktop/src/host-process.ts:308-338,411-434` 分别确认进程就绪和退出。
zcode `a4b4445141eb` 在 `packages/desktop/src/host/windowHostAttachmentRegistry.ts:58-104` 按句柄分配和回收窗口连接。
本地采用现有 stdio 协议和文档代次校验，实施记录见[无头常驻方案](../../计划/IM3插件化/无头常驻与视图延迟挂载方案.md)。

## 设置页绘制开销

在 Windows x64、Electron 40.9.3、设备像素比 1.3125 上复现。IM3 启动时禁用 GPU 合成，实际 `gpu_compositing=disabled_software`，移动到另一个窗口仍共用该进程配置。设置弹窗覆盖在活跃对话之上，侧栏悬停或右侧滚动会使合成器重新采样全窗 `blur(16px)`。同一窗口仅撤下这层模糊，滚动追踪的 `DirectRenderer::DrawFrame` 平均用时由 68.6 ms 降到 18.2 ms。换成对底层内容做实时 `filter:blur` 仍慢。进一步分别控制底层输入卡滤镜和主页特效绘制，两者都会增加软件合成开销。

宿主模式（`presentation !== standalone`）在根节点标记 `data-software-compositing`，所有 Dialog / AlertDialog 遮罩统一跳过实时模糊并改用 42% 深色遮罩；`SettingsDialog` 另标记 `data-hosted-settings`，CSS 仅在此弹窗挂载期间让下层输入卡也跳过实时模糊。独立客户端关闭硬件加速时同样标记 `data-software-compositing`。`HomeHero` 在设置弹窗遮挡期间通过 `paused` 暂停被盖住的主页特效（当前 `LogoDots` 点阵；旧 `SoftAurora` 同样接收该开关）逐帧绘制、场景轮播与指针采样，保留画布，关闭设置后继续。未改 IM3 全局 GPU 策略、用户偏好、会话或独立客户端的呈现逻辑。原生滚轮和悬停的测量方法见[设置页用例](../../测试用例/设置页.md)。

## 主页点阵绘制开销

后备缓冲的像素预算约束 Canvas 2D 的清屏和光栅化。全尺寸 Canvas 放大到内容区后，软件合成还要处理显示尺寸对应的像素。在同版本 Electron 的离屏窗口中，固定设备像素比 1.3125 和约 140 万后备像素，将内容区从 1920×1080 扩到 3200×1800 可复现合成耗时上升。

IM3 内嵌和弹出窗口共用 `LogoDots` 的软件合成路径。主体画布按造型及爆散边距分配，后备缓冲的像素比上限为 1。浮尘、拖尾和点击粒子由独立 SVG 图元绘制。浮尘在静置时保持原位，指针和切幕冲击波仍可推动它。内容区的物理像素超过 400 万时，绘制上限为 30 帧每秒，轮播间隔为 5.2 秒。

在 Windows x64、Electron 40.9.3 的软件合成离屏对照中，保持输入卡模拟模糊，3200×1800 内容区的主体画布缩到 1000×721。`DirectRenderer::DrawFrame` 单帧中位耗时静置时从 50.6 ms 降到 5.3 ms，持续移动指针并点击时从 48.7 ms 降到 14.1 ms。

各场景按 760×480 的基准采样一次并按质量档复用。调整宽高时更新布局和缩放，保留每幕的主体点数与 220 颗浮尘。切幕颜色在每个绘制帧计算一次，静置浮尘沿用基础点色。

在同版本 Electron 的软件合成离屏对照中，400×560 到 3200×1800 的多个尺寸下，AXCHAT 均为 2,908 点，TEXT & CHAT 均为 4,219 点，BROWSER 均为 2,550 点。960×720 内容区持续移动指针并点击时，绘制间隔中位数约 17 ms。3200×1800 静置时绘制间隔中位数约 33 ms，计入爆散边距的主画布为 1204×880。真实宿主整窗帧率待联调。

## 正式首屏的后台任务调度

IM3 的“正在打开插件…”只覆盖宿主选择至 `loadURL` 完成，通常早于 Cogent 的模型/会话/项目初始 RPC 完成。优化这两段必须分别计时，下面的 Host 调度收益不能当作宿主提示收益。

2026-12-14 的正式布局探针确认，函数叫 `Async`、或由 `setImmediate` 启动，都不保证它不阻挡 Host：原工具链核验在首个 await 前同步读取3.5MB清单、构造目录集合并做2014次目录检查，随包 Node22 上占约580ms。改为异步读取、按目录集合去重及最多16个异步目录检查后，同一探针的首次事件回调由589.25ms降至2.94ms；JSON解析和校验仍在 Host 执行，完整内容摘要也仍须通过。单轮总核验受文件缓存影响，不能据此宣称整个扫描同比加速。

原 `Promise.allSettled` 并发导入三个厂商 SDK，也会集中触发模块读取和同步求值，实测约800–929ms期间普通回调无法执行。预热现在逐项进行，每项前 `await setImmediate()`，在 SDK 之间处理已到达的stdio请求；保留三方言、同一模块URL和失败时的原懒加载路径。已开始的模块导入无法取消，退出检查只阻止启动下一项，不声称强制排空或取消 ESM 求值。

未把 pi-ai 或厂商 SDK 临时打成第二份入口：本轮实读 pi 钉板 `b4afdddf44e0` 的 [lazy.ts](../../../reference/pi/packages/ai/src/api/lazy.ts) 90–105行把预热与实际请求归到同一模块URL，[session-resources.ts](../../../reference/pi/packages/ai/src/session-resources.ts) 3–21行持有模块级资源回收集合。只合并部分子路径可能复制模块状态或丢失预热缓存；该方案需要独立闭包论证，不纳入本轮局部修复。

定向行为测试与正式布局前后对照归[首屏初始化记录](../../计划/IM3插件化/实施记录/首屏初始化优化.md)。页面仍等模型、会话、项目等必要数据完成才解除遮罩，没有预启 Host 或提前放行输入。

提示前的页面加载另用生产 renderer 压缩：`electron-vite` 默认 `minify=false`，显式启用标准压缩后功能依赖图仍为静态，Main/preload/Host构建字节不变。CSP仍在最终HTML处理阶段计算内联脚本摘要，没有放宽脚本来源；体积缩减不直接当作耗时收益，以同Host、同安装审批的独立目录对照为准。

压缩对照没有证明提示明显提速，后续CDP采样定位到文件图标的`generateManifest()`顶层深合并约508ms。当前直接静态导入同包预生成JSON，5个消费字段经深比较等价，全部3547个关联核name与深浅SVG。这个改动移除重复计算，没有推迟图标功能或改主页面就绪语义；性能结论仍见上述记录的独立对照。

## 开发首开的模块准备

本节只解释 Vite 开发服务。正式产物的启动瓶颈与 IM3 校验执行优化另见[正式插件记录](../../计划/IM3插件化/实施记录/正式插件启动优化.md)，二者数据不能互相替代。

2026-12 实读 Vite 8.3.6 的 `dist/node/chunks/node.js`：`DevEnvironment.waitForRequestsIdle()`
只代表首次静态导入 crawl 结束；依赖优化器在服务初始化时便订阅它，可能在业务入口开始转换前已结算。
后台 `warmupRequest()` 还会记录并吞掉转换错误。因此仅等该信号，不能证明发布开发链接时依赖已完成。

`scripts/plugin/renderer-warmup.mjs` 先转换主入口、允许首次 crawl 结束，再沿公开 module graph 显式等待依赖结果，
去重并限制每批 16 个。已发现的动态导入也只转换、不执行。CSS 图同时记录已合并的内部导入用于 HMR，
不能把这些文件脱离主题单独转换；只转换实际 CSS 入口。开发准备故障上限为 120 秒，失败不发布新链接。
独立 cacheDir 继续按开发输出目录隔离，不借用正在运行的用户服务缓存。

这项优化只把开发编译移到 `dev:plugin` 的准备阶段，不提前启动完整 Host、不修改正式制品校验，
也不提前关闭页面遮罩。真实 Vite 回归覆盖依赖转换、循环、并发、缺文件拒绝及不执行代码；
实测和磁盘清理范围见[本轮记录](../../计划/IM3插件化/实施记录/磁盘清理与插件首开优化.md)。

## 第二轮修订的实测边界

[第二轮复验](../../计划/IM3插件化/实施记录/S1-S9-修订与整包验收.md)确认三个不同的完成条件。后台能回答请求不代表 View 已显示，
原生 View 可见也不代表 Chromium 正在绘制。测试要核父窗、布局、选中状态、渲染帧和实际输入，另留受遮挡及恢复的结果。
Electron 40.9.3 的 renderer 退出回调中立即恢复原 WebContents 会触发原生重复观察者断言，移窗恢复先让该事件返回再重新导航。

多层清理只有最内层仍保留失败步骤时才可重试。浏览器 Profile 退出按实际 Session 身份保留失败资源，防止同 ID 私密分区重建后重试到新实例。
插件在获锁前登记装配失败的释放入口。外层汇总所有错误，排空失败时继续拒绝重启和交锁。

## 旧 native 入口与产品退役

2026-12-14 开发联调补充：服务启动中磁盘旧 link 不代表当前服务就绪，应同时核 ready、generation 和 nonce，启动器等待发布与回环身份一致。
运行中服务换代仍撤销原会话，不自动给新 preload 授权。真实切号应覆盖登录窗显示与记住账号的初始化时序；原编码值只能原样恢复，不能二次编码。
开发资料身份与这项代码授权分开：固定 link 路径/插件 ID 对应稳定 profile，首次映射可引用当前旧目录；不能让随机 nonce 同时决定持久化根，否则服务重启后模型配置和历史看起来被清空。切账号、租户和部署继续使用原作用域隔离。

用户澄清后，Cogent 不接管旧 Agent 协议，使用自身完整工作区即可。先前增加的纯模型兼容域、
`im.assistant.*` / `imAssistant.*` 及新旧 provider 选择已移除。R3 的旧请求 pending 与 R7 的默认接管
由删除该兼容链消除，不把旧业务功能补齐作为本期验收目标。
原 static 无法修改，因此 IM3 保留最小停用响应，避免探测接口报错或永久等待；这些调用不激活 Cogent。
旧资料保持原字节，非 Agent native 分支、automation、DreamBot 及通用后台服务保留。
历史[兼容接管记录](../../计划/IM3插件化/实施记录/G6-兼容接管记录.md)仅保留审查证据，
当前边界由[G6 退役执行单](../../计划/IM3插件化/G6-旧Agent替代与退役.md)定义。

## 同主题 reference 源码对照

以下版本、路径和行号来自前期接入选型的实际阅读，保留原研究范围；当前代码差异以模块页为准。

| 来源与实读版本 | 源码入口 | 参照点与本项目取舍 |
| --- | --- | --- |
| pi `b4afdddf4` | [loader.ts:258](../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L258)、[loader.ts:542](../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L542) | 扩展加载暂存、失败回滚。IM3 仍须拥有安装事务和版本目录，不能拿模块加载成功替代制品提交 |
| deepseek-harness `841f76d3c` | [peer.ts:26](../../../reference/deepseek-harness/packages/client/connection/src/peer.ts#L26)、[gateway/index.ts:781](../../../reference/deepseek-harness/packages/api/gateway/src/index.ts#L781) | 连接端固定调用身份、逐资源授予。Cogent 接入采用宿主身份及命名能力，避免页面自报来源或全量 native 暴露 |
| zcode `a4b444514` | [manifest.ts:43](../../../reference/zcode/packages/shared/src/extension-host/manifest.ts#L43)、[扩展进程入口](../../../reference/zcode/packages/desktop/src/extension-host/index.ts#L1)、[registry.ts:312](../../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L312) | 静态贡献、按需激活和实例去重。保留 IM3 每插件独立服务能力；受信应用 UI 才使用其明确的原生接入合同 |

Electron 40.9.3 的 [WebContentsView](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents-view.md#L40-L46)
和[页面专属 IPC](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents.md#L2297-L2322)
为主页面容器迁移和页面私有路由提供具体 API。它们不自动处理账号、模态父窗、数据归属或退出排空，
这些约束必须由插件合同、实例 owner 与行为验收共同承担。
