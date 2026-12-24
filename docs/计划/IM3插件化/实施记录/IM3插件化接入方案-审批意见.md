# IM3 插件化接入方案审批意见

> 历史记录。2026-12-11 对早期草案的首轮审查，保留当时版本和阶段名。当前执行顺序及用户决定见 [v3.0 实施总纲](../IM3插件化接入方案.md)。
> 结论：**认可总体方向，当前稿退回修订，不建议按现有 M0–M4 清单直接全面实施。**
> 本文记录源码证据、技术验证和修订条件；没有批准或实施两仓架构改造。

## 1. 审批结论与调研范围

可以保留的设计：Cogent 继续在原仓开发并独立出包；受信第一方 Main 模块挂入 IM3；Cogent 自带私有 preload，UI 继续使用 `window.cogent`；IM 独有能力通过宿主契约注入；使用同一个 `WebContentsView` 承载内嵌与独立窗口。

不能照当前稿执行的部分：所谓「六处极小改动、独立模式无影响」不符合真实调用链；私有 IPC 的校验不能保护新增 ServiceBus；旧 Agent 也不是只有 DreamBot 胶水需要抽离。先修订基础合同，再将 Electron 升级与技术验证作为独立阶段推进，旧 Agent 退役最后执行。

| 实读对象 | 版本与工作区 | 范围 |
| --- | --- | --- |
| Cogent | `main`，`e2128967d3da4dd50f2b3390bf8fc3783f6a8807` | Main 装配、窗口/IPC/事件、HTTP/Guest ACL、存储/凭据/lease、多 Session、构建及发行闭包 |
| IM3 | `D:\Desktop\im3`，`feature/agent-deepagents`，`6eb85af81e80f74df1d659083a82e1fd6baefdb6`；工作区干净 | 插件 Manager/Host/runtime、三插件、Main/preload/窗口、登录登出/更新、客户打包 |
| pi | `b4afdddf44e059c67ccf5097e5317d913521b470`，干净 | 扩展注册事务与生命周期 |
| deepseek-harness | `841f76d3c51966375ebed9b25512ebce4ac02079`，干净 | 调用主体、资源授权、订阅/连接撤销 |
| zcode | `a4b4445141eb7d3b3e99eada9292775383bfc44e`，干净 | Extension Host、manifest/schema、激活与能力合同 |

Cogent 工作区原有未提交修改包括 `package.json`、锁文件、打包配置、Host MCP 两文件、`McpAppTab.tsx` 和方案/计划索引。本次按实际工作树审查，不将其归因于本次任务，也不覆盖这些改动。下文 Cogent 链接对应本次工作树；IM3 路径与行号均相对上表仓库及固定提交。

## 2. 实施前必须修订的八项问题

### R1 · P1：必须分开插件页面身份和承载窗口，现有适配会丢事件并拒绝文件能力

涉及原方案 §4.2、§5.1、§5.2。

`WebContentsView.webContents` 与承载它的 `BrowserWindow.webContents` 是两个对象。把 `getWindow()` 改成 `BrowserWindow.fromWebContents(...)` 只能找到原生容器，不能替换页面身份。

实际失败点：

- [engine.ts:57](../../../../src/electron/main/ipc/engine.ts#L57) 只枚举 `BrowserWindow.getAllWindows()` 并向 `window.webContents` 发事件。改为 View 后，Cogent 页面收不到流式增量、终态和 MCP Apps 事件。
- [files.ts:13](../../../../src/electron/main/ipc/files.ts#L13) 要求 sender 与 `getWindow().webContents` 相等；[browser.ts:45](../../../../src/electron/main/ipc/browser/index.ts#L45) 有同类检查。View 页面将被拒绝。
- [file-views.ts:26](../../../../src/electron/main/ipc/file-views.ts#L26) 将文件 owner 及导航/销毁监听绑定到容器页面；[preview.ts:8](../../../../src/electron/main/file-views/preview.ts#L8) 也用容器页面 ID 取预览资源，会绑定错主体。
- [mcp-apps.ts:26](../../../../src/electron/main/ipc/mcp-apps.ts#L26) 的截图几何使用容器尺寸，内嵌后不等于插件页面尺寸。
- [trusted.ts:79](../../../../src/electron/main/ipc/trusted.ts#L79) 的既有 `embedded` 是受限角色，只能调四个只读引擎方法。不能因为视图处于内嵌态就把正常 Cogent 主 UI 注册成这个角色。

**修订要求**：`ShellAdapter` 至少明确 `primaryContents`、`containerWindow`、owned contents registry、视图呈现状态。文件/会话/MCP Apps/Guest 授权属于插件文档及代次；原生容器用于窗口控制、父子窗口和原生对话框。事件按真实 contents 登记表定向投递。迁移仅改变容器，不能重建资源主体。

`ViewHost` 还需定义串行迁移、失败回挂、主窗销毁/重建、独立窗关闭、最终销毁和焦点恢复。创建时先装防护再加载文档；未归属 contents 不能默认执行 IM 的全局宽松逻辑。IM3 `electron/main/features/windows/main-window.js:115` 当前会给全部新 contents 装 IM 弹窗/下载处理，需要替换这条全局分支。

**审批门禁**：真实 Cogent 视图在流式生成时往返迁移，文件选择/另存、预览、MCP Apps、浏览器权限/popup 正常；跨迁移的迟到对话框、重载/崩溃旧文档授权有明确处理。DPI/zoom、遮挡/层级、全屏、原生拖拽区在 Windows/Linux 实机验证。

### R2 · P1：ServiceBus 缺少调用主体和资源授权，会绕开已有安全边界

涉及原方案 §3.2、§3.4、§4.2、§6.3。

`services.invoke(targetPluginId, method, params)` 和按事件名订阅只是路由，不是授权。远程 IM 页通过总线进入插件 Main 后，若直接调用 `HostManager.request`，走的是受信 stdio；[trusted.ts:63](../../../../src/electron/main/ipc/trusted.ts#L63) 的 frame/文档/代次检查与网络 Guest ACL 都不会自动生效。

原方案「HTTP/WS 为现成直接接入路径」也不准确：

- [guest.ts:28](../../../../src/electron/main/ipc/guest.ts#L28) 只为已经硬化并登记的 Cogent guest webview 签票，IM3 远程 static 页不属于该集合。
- [guest-access.ts:93](../../../../src/host/http/guest-access.ts#L93) 限定新建自有 ask 会话，拒绝指定 cwd/project/draft；[guest-access.ts:102](../../../../src/host/http/guest-access.ts#L102) 限制可用方法，提交只保留文本等少量字段。
- [method-access.ts:144](../../../../src/protocol/method-access.ts#L144) 起的 MCP Apps、附件、文件及 lease 大量方法没有网络入口。普通 `write` scope 不能代替 Guest 资源归属约束。

automation 同样依赖真实调用方：IM3 `electron/main/features/automation/index.js:324` 与 `invoker.js:86` 会核验 IM chatbox 和 OA owner 链；调用者不是 automation 自有 UI。直接迁到「仅插件自己可调用」的 `ctx.ipc` 会拒绝现有业务；若换成没有 caller 的总线，又会丢掉权限依据。

**修订要求**：分开插件私有 IPC 与公开服务，服务处理器额外收到宿主派生的 `CallContext`，至少带主体、frame/文档代次、安装/数据作用域、有效期/取消信号，以及授权目标句柄。页面参数不能自报 pluginId、owner 或任意 webContentsId 来认领权限。

公开方法表逐项声明输入/输出 schema、允许主体、所需权限和资源 ACL；订阅逐条过滤事件。导航、崩溃、关闭、停用、登出和 Host 换代撤销订阅、票据和已有连接；跨 await 重核身份。文件通过选择授权/lease/短期句柄传递，`files: string[]` 只是载荷，不等于读文件授权。IM 主壳的视图几何/开关权限与远程业务页也要分开。补齐消息大小、并发/排队和订阅预算、慢消费者回收、请求超时/取消；重连补拉自有会话快照，超时重试不得隐式重复提交 Agent 运行。

首发建议先提供一条经授权的总线入口：创建、提交、取消自有文本会话及过滤后的事件；审批仍由 Cogent UI 人工处理。HTTP 直连复用同一策略后再开放，不在首发同时维护两套权限逻辑。不能整体暴露 `engineRequest(method, params)`。

**审批门禁**：两个 IM 页面/两个插件互不可读写对方会话；导航后的新页面收不到旧事件；伪造会话/窗口/文件 ID、审批提权和事件订阅均被拒；legacy automation 与通用入口共享同一调用方验证。

### R3 · P1：数据根、密钥身份与独立客户端并存没有定义

涉及原方案 §3.2 的 `userDataDir`、§5.1、§7。

[storage-root.ts:20](../../../../src/electron/main/storage-root.ts#L20) 与 [host-main.ts:102](../../../../src/host/host-main.ts#L102) 默认使用 `~/.cogent`；[Main:184](../../../../src/electron/main/index.ts#L184) 与 [Host:137](../../../../src/host/host-main.ts#L137) 分别取得 shell/Host 独占 lease。插件跳过 Electron 单例锁，并不解决 IM3 与独立 Cogent 同时访问同一数据根的冲突。

更危险的是 [credentials/store.ts:43](../../../../src/electron/main/credentials/store.ts#L43) 与 [Main:197](../../../../src/electron/main/index.ts#L197) 的旧文件迁移：插件环境中的 `app.getPath('userData')` 是 IM3 的目录；[storage-root.ts:51](../../../../src/electron/main/storage-root.ts#L51) 迁移会删除源文件，目标已存在也会删旧源。不能照搬独立客户端迁移入口。

专属 Session 只隔离 Chromium 数据，不产生独立 safeStorage 应用身份。特别是 Linux keyring，两应用密文能否互用必须验证，不能承诺复制凭据文件即可。

**修订要求**：首发就明确插件 `dataRoot`、缓存与 Session 根、并存和旧数据导入策略。建议默认使用宿主分配的插件专属目录，Main/Host 显式注入同一根，禁止插件修改全局 `process.env.COGENT_HOME` 或全局 `app.setPath`。插件模式禁用自动迁移 IM3 userData；已有 Cogent 数据通过明确导入流程处理，凭据重输或经可信流程重新加密。

暂缓模型登录下发不影响先确定数据域。若首发按 OS 用户/安装实例存储而不按 IM 账号隔离，应明确切号后的可见性、暂停运行和撤销外部调用政策；若选择共享旧根，就明确互斥且仅该插件加载失败，不可退出 IM3。不能把多账号隔离写成已实现。

**审批门禁**：独立与插件同时启动；同根路径别名抢锁；两客户包并存；坏密文/无 keyring；导入中断；插件失败不删除 IM3 文件、不终止宿主。

### R4 · P1：退出、停用和激活回滚没有形成资源合同

涉及原方案 §3.2、§4.2、§5.1、§6.2、M1/M3。

IM3 真实出口尚未统一：

- `electron/main/features/session/exit-flow.js:35` 在退出登录并关应用时直接 `app.exit()`，不会走 `before-quit`。
- `electron/main/features/agent/dreambot-plugin-bridge.js:29` 收到 `externalShutdown` 就 `app.exit()`。原方案要求保留这个兜底，会中断其他插件清理。
- `electron/main/features/startup/on-app-ready.js:78` 的 `will-quit` 清理没有等待；`agent-service.js:495` 也未返回完整等待链；`features/updater/index.js:67` 的 `quitAndInstall()` 需要纳入协调。
- `electron/main/core/plugins/plugin-host.js:504` 超时后 kill 即结束等待，未确认真实 exit；DreamBot `plugins/dreambot/index.cjs:372` 也会 kill 后丢句柄。不能据此承诺无孤儿进程。

Cogent 当前 [Main:300](../../../../src/electron/main/index.ts#L300) 有存储锁与 Host 收尾顺序；[HostManager:404](../../../../src/electron/main/host/manager.ts#L404) 包含优雅关停和进程树退出确认。插件超时不能简单 `Promise.race` 后丢失句柄/提前释放锁。[browser/runtime.ts:69](../../../../src/electron/main/browser/runtime.ts#L69) 仍直接监听 app 退出；[ipc/browser/index.ts:39](../../../../src/electron/main/ipc/browser/index.ts#L39) 还有不经过 `ctx.ipc.handle` 的监听。多数 register 函数也不返回 disposer。

**修订要求**：所有正常退出和升级安装统一走宿主协调器；插件不得调用 app.exit/quit。先停受理和撤销外部授权，再处理运行/交互并排空 Host/worker，关闭自有页面/协议处理器，最后释放数据锁。单项失败继续收其他资源并汇总，最终强退由宿主按总期限裁决。`externalShutdown` 仅是服务处理结果。

激活需要并发去重、冲突检测、部分注册回滚和迟到结果失效；IPC、服务、订阅、Session handlers、快捷键都有所属者和 disposer。第一方 Main 同步卡死无法用 Promise 超时隔离，须明确风险。

首发建议仅承诺启动时装配，安装/禁用/升级重启生效；`deactivate` 仍负责明确收尾，但不承诺运行中热卸载 Main 模块。启动期特权 scheme 不能动态撤销，其变更必须重启。

**审批门禁**：托盘/关窗/退出登录/更新安装四类出口；生成/审批/打印中退出；插件激活中失败；清理第一步失败后继续执行；重复退出只等待一次；进程树真实结束前不能移交存储锁；最终销毁时显式 close 所有 owned View contents。

### R5 · P1：不能把 Cogent 所有功能压到一个 Session，进程级策略也没有审全

涉及原方案 §2.3、§4.1、§5.2。

Cogent 现有隔离不是「一个插件一个 Session」：

| 角色 | 当前事实 | 迁移要求 |
| --- | --- | --- |
| 主 UI / MCP Apps / 文档资源 | [sandbox-protocol.ts:128](../../../../src/electron/main/sandbox-protocol.ts#L128) 当前使用 defaultSession | 可转到插件 UI Session，保持每实例/文档授权 |
| 普通与私密浏览器 | [profile-manager.ts:30](../../../../src/electron/main/browser/profile-manager.ts#L30) 分别持久/随机内存分区，有权限、预览、下载策略 | 保持独立，按安装/插件身份命名 |
| 静态打印 | [static-print.ts:30](../../../../src/electron/main/office/static-print.ts#L30) 每 slot 内存 Session；[static-print.ts:79](../../../../src/electron/main/office/static-print.ts#L79) 禁 JS/Node/preload、拒外联 | `cogent-print` 仅装打印 Session，不移到主 UI |
| Guest | [webview-policy.ts:47](../../../../src/electron/main/webview-policy.ts#L47) 每 guest 随机内存分区、拒原生权限 | 保留独立主体及撤销 |

宿主应登记插件拥有的 Session 集合或提供角色化工厂；`cogent-preview` 留在浏览器域。scheme 的 privileges 是 ready 前的全局声明，handler 才挂具体 Session，两者必须分清。

IM3 `electron/main/features/startup/app-globals.js:29` 不仅有 `disable-web-security` / `ignore-certificate-errors`，还禁用了 SameSite、第三方存储分区、PNA 等功能；`:272` 将内置 `http` 声明为 secure 并带 `bypassCSP`。原方案要求直接合并这项旧特权，仍会引入进程级政策，不能靠专属 partition 宣称隔离完成。

**修订要求**：完整列出所有进程级开关与 scheme privileges，逐项说明去留和证据。移除或重新论证全局 `http` 特权，不盲目合并；按真实业务 URL、证书和 Cookie 行为验证 IM 兼容。`Session` 没有等价的 `webSecurity` 开关，`webRequest` 改头与证书回调也不是关闭 SOP/CORS/SameSite/PNA 的通用替代方案。

**审批门禁**：IM 登录/文件接口/跨站 Cookie 正常，同时 Cogent 主 UI、文档沙箱、MCP Apps、浏览器和打印保留原有拒绝策略；不同插件无法指定别人的 partition/preload。

### R6 · P1：旧 Agent 退役会破坏 automation，打包也尚未通用化

涉及原方案 §4.3、§6.1、§6.3、§6.4、§7.3、M1。

已确认的跨插件依赖：

| IM3 源码 | 事实与影响 |
| --- | --- |
| `electron/main/features/automation/index.js:26` | 从旧 `agent-plugin-backend` 导入错误格式器，删 Agent Main 目录会加载失败 |
| `pack/build:70`、`package.json:261` | automation 的 Node 从 `plugins/agent/bin` 复制；删 Agent 包后无法独立构建 |
| `electron/main/core/plugins/plugin-runtime.js:58` | 所有插件仍收到指向 agent 的 `AI_CHAT_RESOURCES_PATH` |
| `pack/build:121`、`:405` | Linux 完整性校验/预处理硬依赖 agent 文件与 Node |
| `scripts/prepare-portable-runtime.js:8`、`scripts/prepare-sidecar-runtime.js:326`、`pack/verify-render.js:91` | 运行时准备与验证也有旧 Agent 假设 |
| `pack/build:38`、`:571` | `PLUGIN_PAYLOADS` 写死三个插件；未知 ID 直接报错，放一个新插件目录尚不能自动出包 |
| `electron/preload/parts/system.js:93` | `native.call('chat')` 仍调用旧 `native.chat`，不能只删 agent preload 文件 |

**修订要求**：先迁共享错误/运行时逻辑，automation 有自己的运行时制品来源；按插件生成环境和完整性清单，再删除 Agent。通用发布合同应是校验后的插件根目录、平台/架构和摘要，不允许 manifest 注入任意宿主文件 from/to 路径。先将旧三包迁到同一制品规则，新增未知业务名 demo 无需改中央 payload 表即可分发。

automation 的兼容桥保留现有 legacy/V2 事件、任务归属、取消/确认语义，内部转同一个公开服务入口；不是把五个文件移动后换一个 invoke 就完成。远程 static 消费者不在本仓，本次无法证明旧 API 已无调用，退役要有消费者升级或明确错误策略。

**审批门禁**：物理移走整个 `plugins/agent` 与 Agent Main 代码后，仅启 automation 能构建、运行、取消；关闭 automation 不开调试口；未知 ID 的标准 demo 可独立打包；开/关 Cogent 的客户包均通过。

### R7 · P1：browser 级 CDP 不受 Session 隔离，必须明确 automation 的信任级别

涉及原方案 §2.2、§2.3、§6.3。

IM3 `plugins/automation/automation.js:819` 从 `/json/version` 取 browser WebSocket，`:838` 连接整个 Electron browser，`:898` 枚举 targets；`plugins/automation/index.mjs:39` 的 transport 能原样转发 CDP。排除 Cogent URL/partition 能降低误操作，不能限制持有该端点的代码附着 Cogent 页面。

**修订要求**：首发明确选择：保留完整 CDP，则 automation 是与宿主同信任的第一方组件，目标排除只作防误用；若要把它与 Cogent 真正隔离，需宿主持有调试能力并提供绑定目标/明确方法的代理，或使用独立 Electron 进程，另评估实施成本。不能承诺简单 partition filter 已实现安全隔离。

同进程 Cogent Main 也属于受信代码，可以 import Electron/fs/child_process 并绕开 ctx；sidecar Node 默认也有 OS 用户文件/网络权限。`kind`、签名和命名空间有助装配与归因，不构成恶意插件沙箱或 Main 故障隔离。

条件开启 CDP 必须先在 ready 前取得受信本地插件启用清单。当前 IM3 `electron/main/index.js:21` 装开关早于配置合并，不能直接在原位置读尚未存在的 `global.config.plugin`。调试端点的监听范围、第三方访问和生产启用政策也需明确。

**审批门禁**：方案明确权限承诺；端点不被交给不受信页面/轻插件；允许目标集合在枚举、附着前核验；验证 Electron40 CDP 与 Puppeteer/shim 的兼容。未启 automation 的客户包没有该端点。

### R8 · P1：DreamBot 可保留核心，但登录/重启适配必须重写

涉及原方案 §6.2。

DreamBot 自带 Node18、无 preload/UI，这部分事实正确；「Electron40 零影响」「唯一耦合点」「80 行内」「index.cjs 原样保留」没有证据支持。

- IM3 `plugins/dreambot/index.cjs:446` 当前收到 `$/contextChanged` 直接返回，不会自动完成配置同步。
- `electron/main/features/agent/agent-service.js:412` 的登录链以 agent 启用为前置；`:348` 的 setConfig 需要用户/token、clientVersion、deviceId、aiServer、projectId，`:432` 的 projectId 还可能来自 Agent 技能同步结果。
- `electron/main/core/plugins/plugin-manager.js:372` 只给 ready 插件发上下文变化，不存快照。插件启动慢/重启会丢登录态。
- `electron/main/features/session/auth-flow.js:90` 在用户配置完全合并前调用 Agent 登录钩子，原竞态不能随搬迁保留。

**修订要求**：保留监督服务业务核心，宿主持有带账号代次/revision 的当前快照；握手、重启和 token 更新可重放，插件按序 setConfig，提交前复核仍是当前身份。登出清理先于下个账号配置。另定不依赖旧 Agent 技能同步的 projectId 来源，以及 Node HTTP 与原 Electron net.request 的代理/证书/超时差异。退役范围不包含删除 DreamBot 仍需的登录字段。

**审批门禁**：仅启 DreamBot、没有 Agent；先登录后 ready；A 登出/B 登录交错；服务和监督进程分别重启；外部实例复用/停止不强退宿主。

## 3. 制品、契约和表述的必要补全

### 3.1 插件包不能只复制几个入口目录

原方案 §5.3 是目标布局，不是已验证闭包：

- [host/runtime.ts:61](../../../../src/electron/main/host/runtime.ts#L61) 单独解析 resourcesPath，改 app-paths 不足；[host/runtime.ts:36](../../../../src/electron/main/host/runtime.ts#L36) 的真实 Node 路径含 `bin/`，与 manifest 示例不一致。
- [trusted.ts:30](../../../../src/electron/main/ipc/trusted.ts#L30)、[console.ts:70](../../../../src/electron/main/ipc/console.ts#L70)、[document-protocol.ts:12](../../../../src/electron/main/document-protocol.ts#L12) 等还有相对目录/开发 URL 假设。
- [electron.vite.config.ts:90](../../../../electron.vite.config.ts#L90) 当前 Main、Host、MCP 和七个 worker 共管线，存在共享 chunks 和资源 URL。不要无收益拆成 `main/` 与 `host/` 两套目录后再逐处补路径；优先保留 `out/main`、`out/preload`、`out/renderer` 的相对关系。
- [runtime-closure.mjs:276](../../../../packaging/lib/runtime-closure.mjs#L276) 特意创建模块边界和嵌套依赖闭包；[bundle-audit.mjs:35](../../../../packaging/lib/bundle-audit.mjs#L35) 的现有审计硬编码 unpacked 路径，不能直接覆盖新插件根。
- IM3 `electron/main/core/plugins/runtime-registry.js:40` 只比较 Node major。本次探针中 `22.18.0` 和 `22.0.0` 都错误满足 `>=22.19`，必须改为真实版本比较。

修订版需明确唯一 `PluginPaths`、包级 `package.json/type`、Main 与 Node22 两种运行时的依赖边界、平台资产/原生与 WASM、工具链/办公包/技能、许可及源码交付清单、摘要与完整性验证、只读安装目录和可写数据根。正式包不得靠开发机 PATH 或向上解析到 IM3 的同名依赖才运行。

构建闭包及许可/源码门禁必须可指定插件 artifact root，并在没有两个源码仓的干净机验收。可选办公资产层若首发保留，需要同时投影工具/技能/能力显隐及缺失反馈，不可只删目录而宣称功能完整。插件不进宿主混淆器是合理交付约束，但 IM3 当前混淆脚本仅处理两个宿主 bundle，不能写成已有递归混淆故障。

### 3.2 类型契约需要运行时合同与版本范围

纯 `.d.ts` 对 TS 开发有用，不能验证 IM3 JS 或跨进程输入。修订版应给出缺失的 `ManagedPluginView`、公开服务 schema/错误码、订阅终止、取消、能力不可用、activate/deactivate 状态机及可回收注册。

单源契约包至少分 Main 端口与无 Electron 依赖的 renderer wire schema；两仓锁同一发布版本，Mock 与真实实现跑相同契约测试。`apiVersion:1` 之外还应有兼容范围/能力协商、目标 Electron/Node 和包格式版本。未知方法、拒绝、不支持、暂不可用、取消需可区分。

「新增第 N 插件不改宿主」仅适用于既有能力范围内的插件；出现新的原生能力仍需宿主扩展接口，这是正常依赖。目标应改为不依赖对方源码、不把具体插件方法写进共享 preload，并通过版本化合同协作，不能承诺没有任何契约依赖。

### 3.3 纠正事实与过度承诺

1. Windows7 淘汰与 ia32 淘汰是不同决定。当前 Cogent 支持矩阵只含 Win x64、Linux x64/arm64，可以维持该产品边界；不能把 Electron40/Node22 不支持 Win7推导成技术上必然不支持所有 32 位 Windows。
2. WebSQL 不可用是升级风险；IndexedDB/SQLite 并非同名替换即可保持原 transaction/executeSql 行为。远程业务页是否依赖它仍需真实消费者证据。
3. VS Code 的 Node Extension Host **不是强权限沙箱**。官方明确它具有与 VS Code 本身相同的权限；Webview 的受限消息桥与 Node 扩展宿主应分开讨论。
4. 「支持无重载迁移」应改为有局部技术证据的目标；「全部 UI/内层 guest 无需改动」「毫秒级 HMR」「六处改动、行为100%不变」尚未有产品验证依据。
5. 独立窗口与内嵌首发按同一个 View 在两容器间移动理解；同时显示两个 Cogent UI 是另一种多视图合同，不应隐含承诺。

## 4. 修订后的联动与分阶段门禁

两仓应先约定四个最小合同，之后各自实现：

| 合同 | IM3 负责 | Cogent 负责 |
| --- | --- | --- |
| 插件制品与能力版本 | 校验包、平台/路径/摘要、分配插件数据域与 capability grants | 产出闭包、模块边界、元数据和许可；显式使用注入路径 |
| View 与资源归属 | 创建/托管/迁移容器，登记 contents/Session，提供真实调用主体 | 以 primaryContents/文档代次管理文件/会话/MCP Apps，定向收事件 |
| 私有桥与公开服务 | 通用 preload/路由及主体验证，保留 IM 原有兼容入口 | 保留 window.cogent 私有桥；公开服务逐方法授权；IM 能力按支持情况显隐 |
| 激活/退出 | 全应用状态机、退出升级协调、超时裁决和资源登记 | 可失败/可回滚装配、明确 disposer，停 Host 并确认进程退出后交锁 |

推荐调整原 M0–M4 顺序：

| 阶段 | 可以执行的范围 | 进入下一阶段的条件 |
| --- | --- | --- |
| S0：修订设计 | 将 R1–R8 和本节合同回填原方案；明确数据/凭据、CDP 信任与首发重启语义 | 用户审阅修订稿；不以本次审批意见代替用户批准 |
| S1：升级与技术验证 | 独立验证 IM3 Electron40 兼容；最小插件验证带私有 preload/内层 webview 的 View 迁移与退出 | IM3 原业务冒烟、接口合同、Windows/Linux View 验收通过；保留旧 Agent 以便比对 |
| S2：两仓并行适配 | IM3 实现通用宿主及旧两插件适配；Cogent 实现 ShellAdapter/公开服务/插件闭包 | 两边各自定向验证；运行时/依赖/构建或全局重构达到完整验收节点时跑各仓要求的全量检查 |
| S3：集成与退役 | 双仓 HMR、真实 IM 能力、公开服务授权、迁移/退出；处理旧 Agent 数据与消费者 | 功能替代及旧依赖清零，再移走旧 Agent，单独复测 DreamBot/automation |
| S4：发行 | 含/不含 Cogent 的客户包、完整性/许可、安装升级/回滚 | Win x64、Linux x64/arm64 干净机与产品矩阵通过，不借用开发机环境 |

旧 Agent 会话、技能、配置没有自动映射到 Cogent 的证据。退役前须明确备份保留/只读归档/支持的导入范围，不能删除旧数据或承诺自然迁移。首发不承接的 WS桥/企业技能/模型下发继续排除，避免迁移时被旧胶水隐式重新引入。

## 5. 同主题参考与官方资料

本节为 2026-12 实读，版本见 §1；比较只适用于注明的范围，不整套移植运行时。

| 来源 | 本次实读文件 | 可借鉴与边界 |
| --- | --- | --- |
| pi `b4afdddf4` | [loader.ts:542](../../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L542)、[loader.ts:625](../../../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L625) | 注册先 pending，成功 commit、失败 discard/退订；不提供 Electron View/Session 方案 |
| deepseek-harness `841f76d3c` | [peer.ts:26](../../../../reference/deepseek-harness/packages/client/connection/src/peer.ts#L26)、[gateway:770](../../../../reference/deepseek-harness/packages/api/gateway/src/index.ts#L770)、[token:106](../../../../reference/deepseek-harness/packages/host/authentication-token/src/index.ts#L106) | 宿主固定 principal，先 schema/资源授权后分派，owner AbortSignal 与 token/socket 撤销；不需要引入整套 Cordis |
| zcode `a4b444514` | [grants.ts:3](../../../../reference/zcode/packages/shared/src/extension-host/grants.ts#L3)、[manifest.ts:16](../../../../reference/zcode/packages/shared/src/extension-host/manifest.ts#L16)、[registry.ts:312](../../../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L312)、[registry.ts:420](../../../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L420) | 明示同进程 grants 非安全边界；版本/schema、并发激活与事务收尾可借鉴 |
| zcode `a4b444514` | [extension-host/index.ts:1](../../../../reference/zcode/packages/desktop/src/extension-host/index.ts#L1)、[capabilityClient.ts:46](../../../../reference/zcode/packages/desktop/src/extension-host/capabilityClient.ts#L46) | 非 UI 扩展进 utilityProcess，能力输入/订阅失联明确；不证明 Cogent 应把全部 Electron 能力搬进它 |

官方资料实读：

- [VS Code Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host)：区分本地 Node、Web 和远程宿主。
- [VS Code Extension runtime security](https://code.visualstudio.com/docs/configure/extensions/extension-runtime-security)：原文 “The extension host has the same permissions as VS Code itself.”
- [VS Code Webview](https://code.visualstudio.com/api/extension-guides/webview)：隔离页面与消息桥；它的安全边界不等于 Node 扩展权限隔离。
- [Electron40.9.3 protocol](https://github.com/electron/electron/blob/v40.9.3/docs/api/protocol.md)：特权 scheme 在 ready 前注册、只允许调用一次；handler 随 Session。
- [Electron40.9.3 WebContentsView](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents-view.md)：View 持有 WebContents，一个 contents 只能在一个 View 呈现。
- [Electron40.9.3 BaseWindow](https://github.com/electron/electron/blob/v40.9.3/docs/api/base-window.md#resource-management)：附属 View contents 需显式 close，不随容器自动回收。

## 6. 本次验证、已知失败与未验证范围

**通过的定向回归**：

```text
node tests/run-tests.mjs run --project node tests/host/http/guest-access.test.ts tests/host/http/guest-auth.test.ts tests/electron/main/ipc/trusted.test.ts tests/host/storage/storage-lease.test.ts tests/shared/method-access.test.ts
5 文件通过，20 通过，1 跳过。
```

这批测试证明当前授权/存储边界的既有回归通过，不证明尚未实现的 IM3 接入方案通过。

**真实 Windows Electron40.9.3 隐藏探针**：创建两个隐藏 BrowserWindow 和一个 WebContentsView，页面内附加 webview，进行重挂和销毁；没有启动两仓 `npm run dev`。

| 观察 | 结果 | 结论范围 |
| --- | --- | --- |
| 同一 View 从窗口1移至窗口2 | contents ID 不变，JS值42保留，did-finish-load 仅1次 | 基本迁移不重载可行 |
| View 内附加 webview | did-attach 成功，guest.hostWebContents 为该 View contents | 这类承载能附加内层 guest |
| 枚举 BrowserWindow.webContents | 不包含插件 View contents | R1 的广播遗漏是确定问题 |
| 销毁承载 BrowserWindow | View contents 仍未销毁 | ViewHost 必须显式回收 |
| remove 与重新 attach 之间 | fromWebContents 仍返回旧窗口，attach 后才变成新窗口 | 迁移需要显式状态，不能只靠动态反查作为事务依据 |

可复验脚本与原始结果保留在忽略目录 [view-probe.cjs](../../../../tmp/im3-review-20261211/view-probe.cjs)、[run-view-probe.cjs](../../../../tmp/im3-review-20261211/run-view-probe.cjs)、[view-probe-result.json](../../../../tmp/im3-review-20261211/view-probe-result.json)。这些是本机审查材料，方案的关键结论已完整记录于本文，不依赖这些文件入库。

**已确认的未通过项**：IM3 Node 版本探针把 `22.18.0`、`22.0.0` 都判为满足 `>=22.19`。这是现有版本匹配器的行为，不是本次引入的改动。必须在接入前修正。

**未运行/未验证**：IM3 缺项目依赖，不能用本次审查宣称 `test:base`/构建通过；没有安装其依赖或升级 Electron。没有跑 Cogent 完整四关、没有真实模型调用、没有完整 Cogent UI 迁移、IM远程业务/登录/截图/自动化联调、Linux实机、干净机打包或密钥跨应用迁移。局部探针不替代这些门禁。

**文档验证**：`git diff --check` 通过。直接执行文档检查有4处「链接目标未入库」，均来自尚未入库的方案/审批文件相互引用及计划入口；不是断链。复制现有索引到 `tmp/`，仅在该临时索引加入本次三个明确文档路径后，检查通过：143文档、1644链接、76处章节引用；行数及旧参照提示不阻断。原始检查记录位于 [docs-check-result.json](../../../../tmp/im3-review-20261211/docs-check-result.json)。真实 Git 索引摘要前后一致，没有暂存或提交任何文件。
