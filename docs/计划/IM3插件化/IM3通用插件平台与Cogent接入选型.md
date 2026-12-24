# IM3 通用插件平台与 Cogent 接入选型

2026-12-12 选型依据与实测记录。执行时从 [v3.0 实施总纲](IM3插件化接入方案.md) 开始。以[跨仓合同](跨仓接口与制品合同.md)和各步执行单为准。既有 v2.1 的逐项缺陷见[复审报告](实施记录/IM3插件化接入方案-v2.1复审.md)。

## 1. 先决定使用体验

**已确认的边界。** IM3 现有业务行为必须保留，客户端只做小范围适配，远程 static 页面零改动。接入不依赖服务端发版、改动远程页面的 HTML、JS、CSS 或调用协议，也不通过注入脚本、改写 DOM 或替换响应改变远程业务。下文以此为准，旧方案中的远程页迁移不再作为接入步骤。

**两个交付结果。** 先从 IM3 本地侧栏打开完整 Cogent，再由 Cogent 接管旧 Agent 的目标业务。原页面继续使用旧接口，替换发生在客户端适配层。旧 Agent 可退役，未阻塞接入时可暂留代码。具体切换、验收和回滚见 [G6](G6-旧Agent替代与退役.md)。

### 本地客户端的最小改动范围

- 标准主窗由 `im3-plugin@4da123561` 的 `app/main/index.html:986,1221–1250,1329–1352` 读取应用配置并在本地渲染侧栏。保留原列表、顺序、默认选中项和角标规则，另外从本地受信插件清单增加入口。`1204–1218,1355–1361,1715–1749` 的普通应用创建流程默认带 IM preload。插件需在预加载和点击进入普通 webview 分支前分流，按视图 ID 展示专属页面，不能仅把插件 URL 填入现有列表。
- 只给本地壳增加必要的视图显示、隐藏、位置同步和窗口移入移出接口。插件启用、按需装载、宿主退出清理与制品选择尽量在独立模块完成。已有全局钩子限定到自己的页面，旧业务的处理逻辑保持不变。复用截图时调用 `electron/main/features/ipc/files.js:33–34` 已用的截图服务，按原语义处理取消与忙碌。选人若复用现有页面则保持 `electron/preload/parts/tabs_dialogs.js:95–113` 的地址和回调约定。无需远程页导入插件 SDK。
- 消息页自身新增菜单、提供当前消息及附件对象，需有已存在且可复用的入口。仅有 `native.chatTo` 的会话跳转不能证明支持直接发文件。缺少既有接口时，把操作放在插件自己的页面或本地壳，例如在 Cogent 内选择文件。未核实的消息级联动不得列为已支持能力。
- `electron/main/features/windows/main-window.js:66–91` 还支持远程 `config.index` 和大屏模式。这些配置可能没有本地侧栏。保留原首页和大屏的交互，单独核实有无现成入口。若只有本地菜单或独立窗可用，应列为体验差异，不能宣称满足相同侧栏内嵌要求。
- Electron 版本、证书、跨域、Cookie 和 GPU 政策影响整个应用。单独验证运行时升级和插件接入，不把大规模改造 IM3 或远程页作为解决方案。如小范围适配不能同时满足 IM3 业务和 Cogent 运行条件，暂停该配置的同进程路线，评估独立进程及其体验差异。

本次按完整工作区、无重载迁移、双仓独立开发出包、Windows 和 Linux 支持这四个目标比较路线。旧 Agent 替代另按 G6 验证。另假定“独立出包”允许 IM3 在客户打包时选择兼容的插件版本。如要求任一插件的原生代码崩溃都不能带走 IM3，或 Cogent 必须拥有自己的 Chromium 版本，就应采用下表的轻面板路线。

| 路线 | IM 内体验 | 对原有功能的影响 | 平台代价与适用条件 |
| --- | --- | --- | --- |
| 独立应用，IM 只发起任务 | IM 通过本地入口打开独立窗口，内容交接限于已有接口 | Cogent 原有桌面壳保留，IM3 改动小。没有内嵌工作区 | 需要通用应用启动与任务交接，适合只要求互通的客户 |
| **IM 内轻面板，完整工作区在独立进程** | 面板可收发、停止、查看进度，按会话打开完整应用 | 两套桌面政策可独立，进程故障影响小。打开完整应用要按会话恢复，未提交草稿、焦点、预览状态需另行交接 | 普通页面加连接服务即可起步。额外维护一份轻 UI 和两个进程的版本、唤起及退出，适合强隔离场景 |
| 完整页面与外部服务，宿主只提供通用桌面 API | 同一个页面可在 IM 内和独立窗之间移动 | 需要为浏览器、打印、文件授权等重写宿主适配，当前 HTTP 接口覆盖不足 | 长期可支持多款复杂桌面产品，初期容易把某一款应用的专有接口全部塞进 IM3。等出现第二个真实消费者再推广 |
| **通用页面与服务，按需附带受信桌面适配模块** | 同一个完整工作区可内嵌、弹出和收回 | 沿用 Cogent 私有 preload 与 Host，保留大部分桌面能力。Main 故障及进程级设置由两个产品共同承担 | **优先验证的候选**。大多数插件使用标准页面和服务，只有经审核的桌面应用才加载 Main 模块 |

Electron 的 `WebContentsView` 接收本应用里的 `WebContents` 对象。官方没有将另一个独立 Electron 应用的现有窗口直接迁入本进程 View 的跨平台接口。应用间可以交接会话和数据。若产品要求连正在使用的文件预览、输入位置和子页面一起保留，优先验证复用同一 View 的方案，实施成本仍需用完整场景核算。

### 与上次方案的关键差异

窗口迁移的技术选择保持不变。平台建设的顺序和交付单位有三处调整。

1. 允许一个包任意组合页面、命令、服务。运行时按需要声明，提供页面无需伪造后台服务，提供新服务也无需增加一种插件类别。受信桌面适配由宿主发行策略单独核准。
2. 启动时发现清单并生成菜单，按需加载页面和服务。页面私有调用优先使用 Electron 已有的按文档来源分派能力。先做确有消费者的跨插件接口，避免全量转发 Cogent 私有协议。
3. 接入工作区与接管旧聊天服务分步验证。客户端按真实消费者保留兼容入口，切换后目标客户停止旧 Agent 服务。过渡期间记录两套引擎带来的包体与资源开销，避免重复预热。

## 2. IM3 需要稳定的四项约定

| 问题 | IM3 负责 | 插件负责 |
| --- | --- | --- |
| 客户安装什么 | 读取按客户、系统和架构生成的已核验插件清单，校验版本、来源、摘要和所需宿主能力 | 独立构建完整制品，提供清单、页面和可选运行时，不依赖其他插件源码目录 |
| 用户从哪使用 | 先提供本地侧栏入口，其他本地扩展点按需要增加。统一处理尺寸、焦点、关闭、弹出与恢复 | 声明要显示的入口、标题、可用条件和目标视图或命令。只用页面的插件无需 Node |
| 本地功能如何运行 | 复用现有 `PluginManager` 发现和管理实例，支持按打开视图、执行命令或确有需要时随应用启动 | 普通后台功能走独立服务。已有专用运行时可由受信适配模块管理生命周期。每个进程只有一个管理者 |
| 谁可以调用什么 | 根据来源文档、插件实例、当前账号代次和已授予的能力建立调用上下文。负责取消、超时、版本匹配和失效通知 | 服务提供版本化方法、输入与输出校验、进度和取消语义。只发布明确允许跨插件使用的业务接口 |

**通用性的验收标准**　在已有入口和能力范围内，新增一个陌生业务插件只需要它自己的制品与客户选择。IM3 主进程源码、公共 preload、主窗 HTML、打包脚本均不用改。新增一种操作系统能力或本地界面位置时，由平台扩展相应接口并做版本协商。远程页面不承担平台扩展职责。插件自己的功能开关和业务模型留在插件内。

### 一个与 AI 无关的插件示例

[报销插件的完整清单](跨仓接口与制品合同.md#11-目标清单示例)只申请本地文件选择，打开侧栏时先显示页面。用户在报销页选择票据后，宿主按授权交付一次选择的只读引用，后台服务按需启动。纯手册只需要页面，后台提醒只需要服务。三种业务都无需改变远程聊天页。

## 3. 三个实现选择决定后续接入成本

### 3.1 入口、服务和权限分别声明

- 清单读取与运行时启动分开。先列出可用入口，点击后才加载页面或启动服务。旧 `protocolVersion: 2.0` 属于现有服务传输协议，单独保留。清单格式、宿主 SDK 和跨插件服务各自协商版本。
- 调用自己的服务时，宿主根据来源视图确定插件实例，方法使用插件内局部名称。跨插件时明确选择服务和版本。多个实现提供同一能力时，按客户配置或用户选择确定提供者，未配置时提示选择或返回不可用。已开始的请求及取消始终指向原实例。
- 通用客户端只需打开视图、调用已授权命令、接收进度和取消。IM3 的旧 `native.chat` 是现有业务合同，保留兼容层。新增普通插件无需给 `native3.0.js` 追加业务方法。服务在清单中声明可用方法，并在启动握手时确认，冲突或版本不合时只停对应能力。

### 3.2 默认使用页面专属的调用入口

在 Electron 40 的原型中，两个插件使用同一份 preload、同名 `invoke`，Main 通过 `view.webContents.ipc.handle` 绑定各自的服务。视图移窗后绑定仍然有效。保留顶层 frame、文档、实际来源与代次核验。对无处理器时可能落到全局入口的行为采用独立通道名并默认拒绝。`send` 会送到多个监听层，不能沿用 `invoke` 的独占处理假设。

普通页面默认使用平台 preload 和独立 Session。Node 服务虽在别的进程中，仍拥有 OS 用户权限。声明权限约束宿主授予的能力，无法替代操作系统沙箱。客户自建页面、可信本地服务和受信 Main 适配有不同的分发与审核要求。只有客户包明确允许的第一方制品才能携带专用 preload 或 Main 模块。

### 3.3 账号与生命周期由宿主管理

- 从 IM3 已有登录、切号、登出完成点获取通知，由插件管理模块维护带版本的最小状态快照，按插件授权投影。订阅时先获得当前状态，再接收更新，重启后重新取得当前版本。旧用户的在途请求、附件引用、订阅及窗口按策略撤销。不能依赖某一个 Agent 插件负责广播。
- 同一插件并发激活复用一次任务。首次启动、超时、重试和关闭都校验实例代次，加载成功后才发布动态能力。插件启动失败仍要能正常收发 IM 消息。视图隐藏和服务停止独立处理，后台任务存活时须有可见的恢复与取消入口。
- 开发目录、发布制品与安装后的运行时使用同一套清单解析器。客户构建从受信制品目录选择插件，生成包含平台、依赖、版本与摘要的安装清单。构建和启动消费同一份选择。保留旧插件的兼容转换，逐步移除集中维护的插件目录表和复制规则。启动前的全局协议声明与按需加载分开，变更全局策略时重启生效。

## 4. Cogent 在平台上的接法

| 接入部分 | 归属与边界 | 完成标准 |
| --- | --- | --- |
| 工作区入口 | 清单声明一个可弹出的主视图及相关命令。由 IM3 管容器、托盘、登录、更新和进程级设置 | 独立开发仍用 Cogent 原壳。进入 IM3 后按原文档迁移，通知能选中正确视图，切到 Cogent 后 IM 消息不误判已读 |
| 第一方桌面适配 | 由 Cogent 仓构建，随兼容的插件制品交付。复用 Cogent 自有 preload、文档身份、文件与浏览器租约、MCP Apps、打印和对外 MCP。适配模块接收宿主分配的视图、Session、路径及清理回调，进程级协议在启动前由宿主统一登记 | IM3 不需要理解 Cogent 的工具、会话、审批或 Office 协议。全局策略不兼容的客户选择独立进程路线。适配模块共享 Main 权限和故障范围 |
| 引擎 | 由 Cogent 的 [HostManager](../../../src/electron/main/host/manager.ts#L89) 唯一管理自带 Node Host 及其专用握手。IM3 等待适配模块报告就绪和停止。普通插件继续用 IM3 的 Node 服务管理器 | 同一实例并发打开视图、从 IM 发起及恢复窗口只启动一个 Host。业务根与 IM3 `userData` 和独立版目录互不包含。退出、更新时各写入方完成清理后放锁 |
| 聊天框与其他调用方 | 现有 `native.chat` 入口保持，客户端后端适配调用 Cogent。工作区与受权服务共享一个引擎 | 逐项核实旧接口、事件、句柄、历史与审批。会话固定提供者，未接管项和回退方式显式登记 |

**完整 UI 通过现有 HTTP 接口直接运行的成本。** 对 [METHOD_ACCESS](../../../src/protocol/method-access.ts#L17) 用 TypeScript AST 计数，152 个登记方法中有 97 个允许 `engine:request` 转发，其中 48 个没有 `httpScope`。另外还有[专用 IPC](../../../src/electron/main/ipc/index.ts#L32)和 [CogentApi](../../../src/shared/cogent-api.ts#L9) 的文件选择、凭据、窗控、打印等功能。计数仅表示接口覆盖差异，不能按比例推算开发工时。内嵌轻面板可以使用小范围服务，完整 UI 直接映射现有桌面合同更容易保持功能。

**哪些能力暂时留在 Cogent。** IM3 按需提供本地视图、宿主菜单和受权文件选择等通用能力。Cogent 内部继续处理模型、项目、工作区授权、站点权限、办公运行时和审批。等第二款产品也需要类似原生能力时，再依据两个产品的相同语义提取公共接口。可复用部分在首次接入时就放到 IM3，例如视图迁移、插件清单、命令注册和关闭顺序。

### 4.1 Main 和 preload 分别在哪里运行

本节描述共享 Electron 的候选方案。IM3 启动应用，加载 Cogent 的受信 Main 适配模块。两者共享一个主进程、事件循环、`app`、全局 IPC 注册和进程级设置。Cogent 独立版的完整 Main 入口不在 IM3 中再次执行。Cogent 的 Node Host 是单独的子进程，管理引擎、工具链和 MCP。两款客户端分别独立启动时，各有自己的 Electron 主进程。

`preload` 由 Main 在创建 `WebContents` 时指定，在对应渲染进程中、页面脚本之前执行。IM3 主壳的 `BrowserWindow.webContents` 和右侧 Cogent 的 `WebContentsView.webContents` 各有自己的文档。开启 `contextIsolation` 后，每份 preload 的 JavaScript 上下文还与所在页面的主世界隔离。`contextBridge` 只把约定的 API 暴露给该页面。主壳的 `window.native` 和工作区的 `window.cogent` 不会自动出现在对方页面中。需要复用 IM3 能力时，从 Cogent 的桥通过 IPC 调用宿主服务，无需加载第二份 preload。

同一份 preload 文件可在多个窗口分别运行，变量与回调表各自独立。同源且使用同一 Session 的页面可以共享站点存储。IM 与插件分别分配 Session，普通窗口的页面身份按实际 `WebContents`、frame、当前文档、代次和角色校验，不能依赖进程 PID、窗口标题或 preload 文件名来授权。

### 4.2 窗口由谁创建、加载哪份 preload

**按目标页面的归属选择开窗路径。** IM3 保留 `native.showDialog` 和 `electron/main/features/windows/generic-dialog.js:30–53,109,150,206`。新增的插件窗口管理器只处理插件自有窗口。插件清单登记窗口 ID、页面入口、preload 标识、Session 类型、单例规则和窗口角色。渲染页面只请求已登记的窗口 ID，不提交任意 preload 路径或窗口权限。以下 `ctx.windows.open`、`ctx.imHost.contacts.selectUsers` 是建议接口，尚未实现。

| 目标 | 发起与创建路径 | preload 和页面权限 |
| --- | --- | --- |
| IM3 业务弹窗，包括从 Cogent 请求选人 | IM3 原有 `native.showDialog` 路径保留。Cogent 通过 `ctx.imHost.contacts.selectUsers` 请求宿主复用选人流程，保持 `electron/preload/parts/tabs_dialogs.js:95–114` 既有地址与回调 | IM3 的 `native3.0.js` 提供 `window.native`，沿用 IM Session，远程 static 无需改动 |
| Cogent 工作区弹出、收回 | IM3 创建或选择容器，将原 View 挂到目标容器。无导航时保留原文档 | 继续使用 Cogent `out/preload/index.cjs` 和原 UI Session，不重新执行 preload |
| Cogent 自有控制台 | 保留 [openConsole](../../../src/electron/preload/index.ts#L194) 入口。插件适配模块调用 `ctx.windows.open('console')`，由宿主按插件实例和窗口 ID 创建或复用 `index.html#console` | [控制台](../../../src/electron/main/ipc/console.ts#L35)使用 `index.cjs` 提供 `window.cogent`。显式指定插件 UI Session，仍按 [console 角色](../../../src/electron/main/ipc/trusted.ts#L77)限制调用，仅操作自身窗口 |
| 插件内的普通网页、开发演示 guest、静态打印 | 走各自的浏览器、guest 或打印策略 | 分别使用 [browser-dialog.cjs](../../../src/electron/main/browser/runtime.ts#L359)、[guest.cjs](../../../src/electron/main/webview-policy.ts#L15)、[无业务 preload 的打印窗](../../../src/electron/main/office/static-print.ts#L79) |
| 普通插件自有页面、系统原生文件选择框 | 前者由宿主按清单打开，后者由主进程调用 Electron 原生对话框 | 普通插件默认使用公共插件 preload。系统文件框没有网页，不执行 preload |

选人窗口现有固定 ID 与 `dialog_return_data` 回调需要客户端适配并发、取消、切号和调用页失效。只向原请求的有效调用方返回选择结果。内嵌主页面不能关闭 IM3。弹出、收回和关闭旧容器时检查从属窗口的父窗归属，见下文窗口实验。

**本地验证。** 2026-12-12，Windows x64、Electron 40.9.3，使用两仓编译后的 preload、相同本地测试 HTML 和模拟 IM 配置。一次运行中 Main PID 为 35352，IM 主壳和内嵌工作区的渲染 PID 分别为 37348 和 31128。工作区弹出后 PID、文档标记和 `WebContents` ID 保持。控制台与工作区使用相同 preload 和 Session，可以读到同源存储标记，但无法直接读到另一个页面的 `window` 标记。IM 页面使用另一分区，同名存储键互不覆盖。PID 是本次观察，运行时可以重新分配。详见本机[测试脚本](../../../tmp/im3-preload-20261212/probe.cjs)和[结果](../../../tmp/im3-preload-20261212/result.json)。测试不含真实选人回调和完整双 Main 装配。

### 4.3 双仓独立开发与联调

日常开发、真实联调与交付验收三条路径见 [G4 双入口与插件制品](G4-Cogent双入口与插件制品.md)和 [G5 联调步骤](G5-双仓联调与完整工作区.md#2-运行和调试)。IM3 生产环境只读客户包选定的正式制品。开发态使用通用 `--plugin-dev` 读取本次构建描述，取代最初仅为 Cogent 约定的专用变量。两仓各自构建，联调由 IM3 启动 Electron。

### 4.4 修改代码后如何生效

[按改动类型选择更新方式](G5-双仓联调与完整工作区.md#3-逐层修改与恢复)。UI 局部热更新、preload 文档重载、Host 进程重启、Main 整壳重启分别验收。

**实现依据与验证边界。** 当前 Cogent `electron-vite@6.0.0` 的 `createServer` 在 `rendererOnly` 下仍执行 `startElectron`。插件开发命令需单独调用 Vite 并监听构建，不能照搬独立版命令。IM3 `4da123561` 的 `package.json:16–18` 和 `electron/scripts/bundle.js:14–49` 已有本地壳构建与启动流程，可在开发启动时增加通用来源解析。生产转换和开发页面认证还需改造 [trusted.ts](../../../src/electron/main/ipc/trusted.ts#L30) 与 [控制台地址](../../../src/electron/main/ipc/console.ts#L71)，避免全局 `ELECTRON_RENDERER_URL` 影响其他插件。

Windows Electron 40.9.3、Vite 8.3.6 的[本机开发服务实验](../../../tmp/im3-devlink-20261212/run.mjs)使用隐藏壳和[插件测试页](../../../tmp/im3-devlink-20261212/probe.cjs)，分别加载 IM3 与 Cogent 编译的 preload，宿主状态查询用桩。修改 React 组件后文本更新、计数保留，壳与插件页各只加载一次。替换带版本标记的 preload 后，当前页面仍读到旧标记，单独重载插件页后新版本生效，组件计数重置，壳页草稿标记保留。见[实验结果](../../../tmp/im3-devlink-20261212/result.json)。尚未验证完整双仓开发命令、真实登录与选人回调、完整工作区热更新和正式插件交付。

## 5. 用陌生插件验证通用性

2026-12-12 在 Windows x64，以 `im3-plugin@4da123561` 的管理器和打包选择函数运行四个临时样例。报销和日历各带页面及服务，手册只有页面，提醒只有服务。第二项实验使用 Electron 40.9.3 的隐藏窗口、公共测试 preload、两个真实 Node 子进程及其 `initialize` 握手。样例没有接入客户账号或生产服务器。

| 核验点 | 本次结果 | 对设计的要求 |
| --- | --- | --- |
| 发现和按客户打包 | 发现报销、日历、提醒。手册被拒绝并提示缺少 `runtime.versionSpec`。打包选择函数拒绝 `expenses`，只列出三个内置 ID | 页面和服务独立可选。开发、打包与运行共用选择规则 |
| 冷启动 | 首次只传 `expenses/status` 返回 `CAPABILITY_NOT_FOUND`，显式传 `pluginId` 后成功 | 先从清单建立可启动的索引，支持按命令或视图首次激活 |
| 同名方法 | 先启动报销，再启动日历。调用 `summary` 并指定 `calendar`，返回的提供者仍为 `expenses` | 按实例与局部方法寻址。现有全局方法表优先于显式目标，不能直接承接多提供者 |
| 当前状态 | 激活前广播版本 1，后启动的两个服务都读到空值。广播版本 2 后它们均读到 2，再启动的提醒服务仍为空 | 宿主持有当前快照，激活、重启与切号都能按版本恢复 |
| 页面专属调用 | 两个页面共用 `review:status`。测试绑定根据真实页面选择 `expenses/status` 和 `calendar/status`。首次调用前两个服务均未运行，调用后启动。同窗、分窗、收回三阶段共六次查询均发往正确服务，各页面只加载一次 | 平台 preload 可以固定。该实验验证页面到服务的寻址，现有同名服务冲突仍需修复 |
| IPC 传播 | 同名全局 `invoke` 处理器命中 0 次。一次 `send` 同时触发页面与全局监听各一次 | 明确请求和事件的不同路由语义，保留调用身份检查 |

本机忽略目录保留[现有管理器实验](../../../tmp/im3-platform-20261212/probe-platform.cjs)、[原始结果](../../../tmp/im3-platform-20261212/platform-current.json)、[页面专属 IPC 实验](../../../tmp/im3-platform-20261212/scope.cjs)与[查询结果](../../../tmp/im3-platform-20261212/platform-scoped.json)。样例只证明所述行为。通用安装器、生产授权、双 Main 装配、真实账号切换、远程页面兼容和 Linux 客户包仍需后续验证。

## 6. 哪些证据还不足以定版

**2026-12-12 补测结论。** 暂保留同进程桌面适配为候选。建议先在目标环境用真实客户包验证业务与窗口约束，再冻结平台合同。上一轮流式迁移使用测试页面并直接把事件投给 View，绕开了产品里的窗口枚举逻辑。它证明可以搬动页面，无法证明完整客户端迁移时无功能损失。

### 6.1 Windows 隐藏窗口对照

使用 IM3 `4da123561` 的本地主窗 HTML、静态资源及编译 preload，Cogent `d943738e3` 工作区中的实际 React 构建产物、preload、IPC 注册模块、浏览器模块、独立 Node 22.23.5 Host，以及 Electron 40.9.3。IM 配置与用户用合成数据，禁止 IM 页联网，模型使用本地模拟 SSE。通过页面的 `engineRequest` 发起请求，独立监听器记录页面收到的事件。判定 React 挂载依据为 DOM 中出现应用头部和编辑器、启动遮罩消失。没有目视检验、实际键鼠输入或真实 IM 登录，也没有启动 IM3 完整 Main、自动更新、截图和托盘。

实验在忽略目录生成测试入口。所有组都由夹具启动、统一声明特权协议并分配独立数据目录。基线组使用现有 Cogent IPC 等模块，`getWindow()` 返回原生容器。适配组在临时构建中把文档身份和事件目标指向 View，限制 webview 钩子范围，并将三项协议处理器移到插件 Session。另用 `#review` 触发已有的立即挂载分支，仍然加载主 App。该参数只用于定位启动时序问题。两组弹窗实验额外固定普通子窗为隐藏状态。六组对照重跑后汇总一致，实验中复现的失败仍属于待修项。

| 观察 | 实测与限制 | 设计影响 |
| --- | --- | --- |
| React 隐藏启动 | [主入口](../../../src/renderer/src/main.tsx#L32)默认等待两次动画帧。隐藏 View 的 4.8 秒观察期内，额外注册的帧计数为 0，React 根为空，遮罩仍在。切换立即挂载分支后头部与编辑器出现。未证明可见状态也会卡住 | 不让后台服务或 IM3 启动等待隐藏页面首帧。分开判断服务就绪、页面初始化与首次可交互。覆盖静默登录、托盘恢复和首次点击 |
| 双方页面能否正常工作 | 基线组即使已挂载 React，Host 产生的开始、三段文本、完成共 5 个事件仍有 0 个到达页面。IM3 本地 tabs 未附加，浏览器预留被拒，Office 查看器入口返回 `ERR_UNKNOWN_URL_SCHEME`。适配组收到 5 个事件，IM tabs 加载、浏览器绑定与缩放成功，查看器 HTML 返回 200 | [窗口枚举](../../../src/electron/main/ipc/engine.ts#L57)、[主文档校验](../../../src/electron/main/ipc/browser/index.ts#L45)、[附加策略](../../../src/electron/main/webview-policy.ts#L25)和[协议归属](../../../src/electron/main/document-protocol.ts#L13)都要按插件接线。这里没有验证消息气泡呈现、全部 IM 标签、Office 转换与打印 |
| 内嵌窗控 | 调用 [closeWindow 对应处理器](../../../src/electron/main/ipc/window.ts#L13)会触发模拟 IM 主窗的 `close`。测试在关闭前拦截。各组均复现 | 宿主按来源与模式限制窗控。内嵌时禁用主 View 的最小化、最大化和关闭宿主操作。控制台等副窗只管自己 |
| 已存在的内层网页与弹窗 | View 从窗口 1 移至 2 后，内层网页的 `hostWebContents` 仍是该 View，但其 `getOwnerBrowserWindow()` 仍报 1，旧窗销毁后结果为 `null`，网页仍可执行和缩放。通过[实际浏览器策略](../../../src/electron/main/browser/runtime.ts#L351)创建的普通子窗仍挂旧窗，旧窗销毁时子窗也被销毁。用 `setParentWindow` 改挂到新窗后子窗存活 | 以主 View 和实时容器登记为准。移窗时处理已有子窗、回滚与旧窗销毁。对系统文件对话框、模态授权和正在交互的弹窗另做实测，不能迁移时延迟切换。普通子窗成功不能外推到所有弹窗 |
| 关停 | 已挂载且收到事件的适配组在停止 Host 时仍发起 `plugins.list`，返回 `host closed`。Host 最终进入 stopped。未观察到由此造成的数据丢失 | [失效事件](../../../src/electron/main/host/manager.ts#L448)会触发[工作区刷新](../../../src/renderer/src/features/workspace/WorkspaceFrame.tsx#L50)。区分可恢复的 Host 重启与真正退出，停止发起新请求后再关闭 Host |

Electron 40.9.3 源码中，[View 加入窗口](https://github.com/electron/electron/blob/v40.9.3/shell/browser/api/electron_api_web_contents_view.cc#L115-L125)会更新该 View 的窗口归属。[guest 创建时](https://github.com/electron/electron/blob/v40.9.3/shell/browser/api/electron_api_web_contents.cc#L985-L996)读取的是当时的嵌入方窗口。以上代码和实验支持分别跟踪 View、guest 与子窗的结论。

本机材料包括[启动与构建夹具](../../../tmp/im3-feasibility-20261212/run.mjs)、[测试入口](../../../tmp/im3-feasibility-20261212/main.cjs)、[六组结果](../../../tmp/im3-feasibility-20261212/summary.json)、[对照断言](../../../tmp/im3-feasibility-20261212/verify.mjs)。文件仅用于复审，断言覆盖了正向与预期失败结果。生产代码没有修改。

### 6.2 哪些结果会改变技术路线

| 定版前的验证 | 应停止当前投入的条件 | 替代方向 |
| --- | --- | --- |
| 真实客户环境、原生可信边界 | IM3 登录、文件、会议等必需功能只能依赖进程级宽松策略，或客户要求完整浏览器自动化同时对 Cogent 强隔离 | 保持远程 static 原样，先验证小范围客户端适配。仍不兼容时暂停同进程接入。轻面板加独立工作区只能作为另行评估的备选 |
| Windows 及目标 Linux 桌面 | 真实窗口中，中文输入、选人浮层、缩放、焦点、模态框、已读回执、关闭恢复任一关键链路无法保持，且业务不接受延迟移窗或恢复会话 | 先限定支持的呈现方式。如果保留完整状态是硬要求，暂停该平台双形态承诺，不能把新开会话当作无损迁移 |
| 真实发行闭包 | Windows x64、Linux x64 或 arm64 的目标安装包在无源码机不能启动原生依赖、Node、Python、MCP 或办公链，或更新无法安全回退 | 暂停对应平台发布，修正制品或改为独立发行。先确认客户模板版本，不能凭开发机已安装的依赖判定通过 |
| 组织数据及兼容 | 切号后仍可见上一账号的私有资料，或无法确认旧客户端实际调用的会话、附件、技能接口 | 暂缓受影响客户的切换，按 G6 核实数据归属、兼容与回退后再退役对应旧服务 |
| 通用性与故障恢复 | 接入陌生页面或服务仍需改宿主业务代码，或异常服务能阻塞登录、退出和更新 | 回到插件合同与生命周期验证。独立服务失效应局部降级。同进程原生模块导致的进程崩溃若也必须隔离，改用独立进程 |

## 7. 建议的实施与验收顺序

统一采用[实施总纲的八步顺序](IM3插件化接入方案.md#1-给实施者的第一条任务)。先做困难条件的真实试验，再让无关插件验证通用性，接通完整工作区后落实旧 Agent 替代和客户交付。本文各实验结果不自动放行任何阶段，复验及用户审查见[验收与审查手册](验收与审查手册.md)。

## 8. 实读依据

- IM3 `4da123561`，路径相对 `D:/Desktop/im3-plugin/`。`doc/方案/DreamBot与Agent插件化方案.md:11–24` 记录运行隔离、独立依赖、按需分发与通用接入目标。`electron/main/core/plugins/plugin-manager.js:30–60,94–135,193–251,316–326,354–377` 对应清单、发现、激活、路由与广播。同目录的 `plugin-host.js:117–203,235–248,481–522` 处理独立进程和握手，当前反向请求直接返回未支持。`plugin-runtime.js:58–80` 和 `electron/main/features/agent/agent-service.js:411–474` 仍有业务环境及登录依赖。`pack/build:38–78,556–632,1022–1029` 包含插件载荷映射和准备流程。`app/main/index.html:1727–1804` 是现有侧栏切换入口。
- Cogent `d943738e3`，见[当前架构](../../架构.md)、[HTTP 通道](../../模块/HTTP通道.md)、[内嵌页面](../../模块/内嵌页面.md)和[插件座](../../模块/插件座.md)。Cogent 自己的技能、子智能体与 MCP 插件由 Cogent 管理，IM3 只管理安装到 IM3 的应用和服务。
- pi `b4afdddf4` [loader.ts:258–275](../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L258) 与 [542–558 行](../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L542)提供暂存与回滚参考。deepseek-harness `841f76d3c` [peer.ts:26–45](../../../reference/deepseek-harness/packages/client/connection/src/peer.ts#L26) 和 [gateway:781–803](../../../reference/deepseek-harness/packages/api/gateway/src/index.ts#L781)展示由宿主固定调用身份和逐资源授予能力。
- zcode `a4b444514` [manifest.ts:43–123](../../../reference/zcode/packages/shared/src/extension-host/manifest.ts#L43)、[扩展进程入口](../../../reference/zcode/packages/desktop/src/extension-host/index.ts#L1)、[registry.ts:312–319](../../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L312)展示静态贡献、按需激活与去重。多款插件共享一个 Node 扩展进程有运行时版本及故障影响范围的约束，IM3 可保留现有的每插件独立服务。
- 官方对照包括 [VS Code 贡献点](https://code.visualstudio.com/api/references/contribution-points)、[激活事件](https://code.visualstudio.com/api/references/activation-events)、[扩展宿主](https://code.visualstudio.com/api/advanced-topics/extension-host)、[IntelliJ 插件清单](https://plugins.jetbrains.com/docs/intellij/plugin-configuration-file.html)，以及 Electron 40.9.3 的[进程模型](https://github.com/electron/electron/blob/v40.9.3/docs/tutorial/process-model.md#L44)、[WebContentsView](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents-view.md#L40-L46)和[页面专属 IPC](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents.md#L2297-L2322)。
