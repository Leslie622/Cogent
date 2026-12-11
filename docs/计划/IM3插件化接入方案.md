# Cogent 插件化接入 IM3 架构与实施方案（v2.1 修订稿）

> 定位：将 Cogent 以**独立开发、独立出包的第一方原生插件**形态接入 IM3（`axchatPlugin`），替代 IM3 原有 `agent` 插件；同步升级 IM3 Electron 基线至 40.9.3、建设通用宿主内核，并完成 `automation` 插件去耦合与旧 Agent 退役。
> 状态：2026-12-11 按[审批意见](IM3插件化接入方案-审批意见.md)完成 v2 修订（回填 R1–R7、§3–§4 全部阻断项与补全项；移出 DreamBot），随后完成 [S1 第一步实机验证](IM3插件化接入方案-S1验证报告.md)并对实测问题完成源码级复核，现已将全部实测结论、探针盲点与纠偏合入本稿（v2.1）；**当前冻结在方案定版态，不推进代码实现**。
> 源码事实基准：Cogent `main`（Electron 40.9.3、Node 22 Host、React 19、Tailwind v4）；IM3 `feature/agent-deepagents`（当前 Electron 22.3.27，验证副本 `D:\Desktop\im3-plugin` 已在 `s1-electron40-probe` 探针升级至 40.9.3）。

---

## 1. 目标、前提与非目标边界

### 1.1 明确目标

1. **统一 Electron 运行基线**：IM3 升级至与 Cogent 一致的 **Electron 40.9.3**（Chromium 144 / Node 24），以 `WebContentsView`、`protocol.handle`、`webUtils.getPathForFile` 与 Chromium 144 渲染能力作为底座。
2. **双形态单 View 承载**：Cogent 主 UI 在首发按**同一个 `WebContentsView` 在 IM3 主窗与独立窗口间迁移**设计（本地 Electron 40.9.3 隐藏探针已验证基本迁移不重载且可附加内层 `<webview>`，完整产品行为仍须通过 S1/S3 真机门禁；同时并存两个 Cogent UI 属于后续多视图合同，不在首发承诺范围内）。
3. **双仓独立开发、不耦合业务代码**：
   - Cogent 继续在原仓（TS / ESM / `electron-vite 6`）开发与出包，输出自包含插件制品交给 IM3 加载；
   - IM3 主进程与 `native3.0.js`（`window.native`）不再为具体插件硬编码业务方法与菜单项；两仓通过**版本化、可运行时校验的公共契约**协作，不依赖彼此源码树。
4. **旧插件收口边界**：
   - **旧 `agent` 插件**：在 S3 完成功能替代、依赖清零与旧数据处置后退役；
   - **`automation` 插件**：解除对旧 `agent` 的代码、Node 二进制与打包脚本耦合，保留完整能力并在 Electron 40 下复验；
   - **`dreambot` 插件**：按用户决策**不再纳入本次适配与维护范围**（不为其重写登录/重启适配，但须同步清除其在 IM3 主进程退出链中的 `app.exit()` 旁路，避免破坏统一退出合同）。

### 1.2 首发非目标（显式排除）

- **IM 登录态业务联动**：暂不接入服务端下发模型/API Key、WS 远端对话桥（`websocket-chat-bridge.js`）、企业技能同步（`aiServer`），且在迁移中不得把旧胶水隐式带入。
- **支持平台裁剪**：延续 Cogent 当前产品矩阵（Windows x64、Linux x64 / arm64），不投入 Windows 7 与 32 位 Windows（`ia32`）兼容；注：放弃 Win7 源于 Electron 40/Node 22 无官方 Win7 支持，放弃 `ia32` 属于产品矩阵收敛决定，两者分开记录。
- **运行期热卸载 Main 模块**：首发仅承诺**启动期装配**，插件安装、禁用、升级与特权 scheme 变更均**重启生效**；`deactivate()` 仍提供完整资源收尾，不承诺运行期热卸载已加载的 Main 模块。
- **多账号隔离与旧 Agent 数据自动迁移**：首发数据域按插件安装实例/OS 用户落盘，不把多 IM 账号隔离写成已实现能力；旧 Agent 的会话/技能/配置不承诺自动无损映射到 Cogent（S3 退役前只读归档保留，绝不自动删除）。

---

## 2. 总体架构、信任模型与隔离边界

### 2.1 架构拓扑：薄宿主内核（`HostKernel`）+ 分级插件

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   IM3 Desktop Shell Kernel（宿主内核）                      │
│  • PluginLoader       早读受信本地配置白名单、校验包/版本/摘要、启动期装配   │
│  • SchemeRegistry     app.ready 前汇总受审特权协议，合并注册一次            │
│  • ViewHost           管理单 WebContentsView 串行迁移（内嵌 ↔ 独立窗）与回收 │
│  • WebContentsRouter  登记 WebContents/Session 归属，定向分发钩子           │
│  • ServiceBus         携带宿主派生 CallContext 的受权公开服务与订阅总线      │
│  • ExitCoordinator    统一托盘/关窗/登出/更新退出链，禁止插件调用 app.exit   │
└───────┬──────────────────────────┬──────────────────────────┬──────────────┘
        │                          │                          │
        ▼ (IM3 既有域)              ▼ (第一方原生应用插件)      ▼ (子进程 / 未来轻插件)
┌───────────────────┐  ┌─────────────────────────────┐  ┌─────────────────────────┐
│ IM3 主壳与静态页   │  │ plugins/cogent/ (native-app)│  │ plugins/automation/     │
│ • IM Session      │  │ • out/main/plugin-entry.mjs │  │   (sidecar-service +    │
│ • native3.0.js    │  │ • 多角色 Session 集合       │  │    薄 Main 适配)        │
│   → window.native │  │ • out/preload/index.cjs     │  │ • 独立 Node 进程 + CDP  │
│   (含通用 plugin  │  │   → window.cogent (私有隔离)│  │                         │
│    受权入口)       │  │ • out/renderer/ (React 19)  │  │ 未来 plugins/<light>/   │
└───────────────────┘  │ • Node 22 Host + 7 workers  │  │   (web-light)           │
                       └─────────────────────────────┘  │ • 无副作用 window.imHost │
                                                        └─────────────────────────┘
```

### 2.2 明确的信任模型（不把装配边界包装成恶意沙箱）

参照 VS Code Extension Host 官方安全说明（Node 扩展宿主与主进程同权限，安全沙箱只在 Webview 层）与 `zcode` 扩展权限说明，本方案显式声明各层信任级别：

| 组件 | 信任级别 | 真实边界说明 |
| --- | --- | --- |
| `cogent`（`native-app` Main 模块 + Node 22 Host） | **受信第一方组件（与宿主同权限）** | 同进程 Main 可访问 Electron/Node，Node 22 Host 具有 OS 用户文件/网络权限；`HostKernel` 契约提供的是**装配解耦、资源归属与防误用隔离**，不构成恶意插件沙箱或同步崩溃隔离。 |
| `automation`（保留完整 browser 级 CDP） | **受信第一方组件（与宿主同权限）** | `automation.js` 连接的是 browser 级 CDP 端点，Session partition 过滤**只能防误操作，不能构成安全隔离**。未启用 `automation` 的客户包不得开启 CDP 端口；若未来需要与 Cogent 强安全隔离，须改为宿主受限调试代理或独立 Electron 进程（另行立项）。 |
| IM 远程 static 业务页 / 未来 `web-light` 轻插件 | **不可信或低信任页面** | 禁止注入 `window.cogent`；仅允许访问白名单能力，经 `ServiceBus` 调用插件能力时强制走宿主派生的 `CallContext` 与方法级 ACL；`web-light` 禁止提供 `mainEntry`。 |

### 2.3 五条硬边界（v2.1 修订版）

1. **Preload 与 Web 安全物理隔离**：IM 页面只见 `window.native`，Cogent 页面只见 `window.cogent`（严禁把带 DOM/主题/缩放/WebSQL/`document.onclick` 副作用的 `native3.0.js` 注入 Cogent，也严禁把 `window.cogent` 暴露给 IM 远程页）；严禁使用进程级 `--disable-web-security`、`--ignore-certificate-errors` 或全局 `http` 特权 scheme（S1 实测会压过每窗口 `webSecurity: true` 并污染 Cogent 安全边界）。
2. **页面身份、容器与全局钩子仲裁分离（响应 R1 + S1 实测）**：插件页面的真实身份是 `primaryContents`（`WebContentsView.webContents`）及其文档 URL 与文档代次（`docGen`）；`containerWindow`（当前挂载它的 `BrowserWindow`）仅用于窗口控制、原生对话框父窗与模态定位，绝不拿容器窗口的 `webContents` 充当插件页面身份。全进程只允许 `WebContentsRouter` 注册**唯一一份** `app.on('web-contents-created')`，按 `owner` / `pluginId` 仲裁 `will-attach-webview`、`did-attach-webview` 与 `setWindowOpenHandler`，防止 IM3 与 Cogent 互相拦截或覆盖。
3. **多角色 Session 隔离与显式分区（响应 R5 + S1 实测）**：Cogent 内部保持原有四类 Session 分区策略，全部脱离 `session.defaultSession` 与 IM 隔离；任何嵌套 `<webview>` 均须显式指定带插件命名空间的 `partition`（S1 实测不写 `partition` 会回落 `defaultSession`，不继承父 `WebContentsView` 的 session）；协议 handler 挂到对应角色 Session（严禁再用顶层 `protocol.handle` 挂进 `defaultSession`）。
4. **私有 IPC 与公开服务分离（响应 R2）**：Cogent 的私有 `cogent:*` IPC 只放行归属 Cogent 且通过 `trusted.ts` 角色/文档/代次校验的页面；IM 页面及其他插件只能经 `ServiceBus` 访问显式白名单公开方法，禁止整体暴露 `engineRequest`。
5. **独立数据域与受控退出（响应 R3、R4）**：插件拥有宿主分配的独立 `dataRoot`（禁止触碰 IM3 `userData` 或全局环境变量）；全应用所有退出路径收口到统一 `ExitCoordinator`，进程树真实退出前不得释放存储锁，且退出时须显式安全关闭所有 `WebContentsView`。

---

## 3. 跨仓四大最小合同（实施前置基线）

两仓共享一个**单源契约包**（至少拆为 `main` 端口契约 + 无 Electron 依赖的 `renderer` wire schema 与运行时校验器，两仓锁定同一版本号；Mock 与真实实现跑同一套契约测试，不依赖纯 `.d.ts`）。

### 3.1 合同 A：插件制品、路径、数据域与能力版本（响应 R3、§3.1、§3.2）

1. **统一 `manifest.json`（兼容既有 `sidecar-service`）**：
   - 必填字段：`id`、`name`、`version`、`kind`（`native-app | sidecar-service | web-light`）、`contractRange`（如 `^1.0.0`，支持版本范围与能力协商）、`artifactFormatVersion`、`engines`（目标 `electron` / `node` 版本范围）、`platforms`、`activation`（首发固定 `onStartup`）；
   - `main.privilegedSchemes`：声明 ready 前需注册的 scheme 与 privileges；
   - `views`：声明视图 id、标题、图标、相对入口、preload 路径、支持模式与侧边栏贡献；
   - **安全约束**：禁止 manifest 声明跳出插件根目录的相对路径或任意宿主 `from/to` 复制规则；宿主加载前校验目录归属与制品完整性摘要。
2. **保留 Cogent 原相对产物目录关系**：
   - 不将 Cogent 强拆成脱离原结构的 `main/` + `host/` 两棵树，**保留 `out/main`、`out/preload`、`out/renderer` 相对位置**，维持共享 chunks、`preservePiModuleUrls` 资源 URL、`office-worker` 与 `pdfjs` 相对路径不变：
   ```text
   plugins/cogent/（位于 IM3 extraResources，不进 app.asar，不经混淆器）
   ├─ manifest.json
   ├─ package.json                ← 明确 "type": "module" 与运行时包边界
   ├─ out/
   │  ├─ main/                    ← plugin-entry.js、host.js、mcp.js、7 个 worker、共享 chunks
   │  ├─ preload/                 ← index.cjs、guest.cjs、browser-dialog.cjs
   │  └─ renderer/                ← index.html、office-preview.html、assets/、pdfjs/、licenses/
   ├─ node_modules/               ← 经 runtime-closure 审计后的独立运行时外部依赖（含原生/WASM，禁向上解析 IM3）
   ├─ bundled/                    ← 内置办公插件、技能
   └─ runtime/                    ← 对应平台自带 Node 22（真实结构含 bin/）与工具链
   ```
3. **唯一 `PluginPaths`、ESM 加载与数据根规则（响应 R3 + S1 实测）**：
   - 宿主向插件传入只读安装根 `pluginDir`、可选开发态 `rendererUrl`（如来自 `IM3_COGENT_DEV_URL`，替代全局 `process.env.ELECTRON_RENDERER_URL`）与可写专属目录 `dataRoot`（默认位于 IM3 数据根下的 `plugins-data/cogent/`，与 `~/.cogent` 物理隔离）；
   - Main 与 Host 均显式消费注入的 `dataRoot` 与 `pluginDir`，**禁止用 `app.isPackaged ? process.resourcesPath : ...` 猜测资源位置**（插件模式下 `app.isPackaged` 与 `process.resourcesPath` 归属 IM3），**禁止修改 `process.env.COGENT_HOME` 或全局 `app.setPath`**；
   - **ESM 入口加载**：Cogent `out/main` 为 ESM（`plugins/cogent/package.json` 含 `"type": "module"`），IM3 主进程为 CJS；Electron 40 内置 Node 24 原生支持异步动态导入，统一约定 IM3 `PluginLoader` 用 `await import(pathToFileURL(entryPath).href)` 加载 `native-app` 入口（无需 Cogent 侧二次转译为 CJS 或 polyfill `import.meta.dirname`），同时在 S2 补齐 `trusted.ts` 的 `isAppDocument` 在插件目录 `realpath` 下的单测；
   - **禁用旧 `userData` 自动迁移**：插件模式下彻底跳过 `migrateFromUserData`（防止把 IM3 的 `userData` 文件当作独立 Cogent 旧文件迁移并删除）；
   - **与独立版 Cogent 并存**：因默认使用独立 `dataRoot`，IM3 插件版与独立安装版 Cogent 可同时启动、互不抢锁；若用户显式要求导入旧 Cogent 数据，走独立可控的导入流程（凭据按目标应用 `safeStorage` 身份重新加密或提示重输，不承诺直接复制跨应用密文，尤其 Linux keyring）。
   - **切号/登出策略**：首发按安装实例存储数据时，明确 IM 登出/切号时的默认策略——立即撤销全部外部 `ServiceBus` 订阅与未完成请求，暂停外部触发；是否按 IM 账号分目录作为后续多账号迭代单独立项。
4. **修复 IM3 Node 版本比较缺陷（S1 实测确认）**：
   - 修正 `im3/electron/main/core/plugins/runtime-registry.js:41-60` 的 `matchesVersionSpec`（当前正则 `/^>=\s*(\d+)/` 仅比对 major，实测会将 `22.18.0`/`22.0.0` 误判满足 `>=22.19`），改为完整 `major.minor.patch` 语义化版本校验。

### 3.2 合同 B：View、页面身份、全局钩子仲裁与多 Session 归属（响应 R1、R5 + S1 实测）

1. **`ManagedPluginView`、身份语义与生命周期（S1 实测修订）**：
   - **Electron 40 实测语义**：`view.webContents.getOwnerBrowserWindow()` 与 `BrowserWindow.fromWebContents(view.webContents)` 在挂载态均返回**承载它的宿主 `BrowserWindow`**（不是 `null`），但 `owner.webContents` 是宿主壳页面、不等于 `view.webContents`；`view.webContents.getType()` 返回 `"window"`；`BrowserWindow.getAllWindows()` **不包含** View，只有 `webContents.getAllWebContents()` 包含它；
   - 宿主托管的视图接口显式暴露：`viewId`、`webContents`（稳定不变的 `primaryContents`）、`getContainerWindow()`（动态返回当前宿主 `BrowserWindow | null`）、`getState()`（`idle | embedded | migrating | standalone | hidden | disposed`）、`getBounds()`、`setBounds()`、`setVisible()`、`setMode()`、`dispose()`；
   - **串行迁移事务**：`setMode` 内部加串行队列；从旧容器 `removeChildView` 到新容器 `addChildView` 期间状态为 `migrating`（不能依赖 `BrowserWindow.fromWebContents` 反查，迁移间隙或容器关闭瞬间会返回旧窗或 `null`）；迁移失败须回挂原容器并恢复可见与焦点；
   - **创建与销毁硬规则（含 S1 生命周期陷阱）**：创建 `WebContentsView` 后**先完成归属登记、协议/权限/webview 防护绑定，再加载文档**；主窗销毁/重建时安全摘除并保留或按策略迁出 View；独立窗关闭默认收回至主窗或隐藏；最终退出或停用时必须显式关闭回收（S1 实测：关闭宿主窗不销毁 View，其 `owner` 变 `null`；而显式调用 `wc.close()` 后 `view.webContents` 变为 `undefined`，对旧 `wc` 引用再调 `wc.isDestroyed()` 会抛 `Object has been destroyed`，因此 `ViewHost.dispose()` 必须先缓存 `wc` 并在 `try/catch` 中安全收尾）。
2. **全局 Electron 钩子仲裁（`WebContentsRouter`，S1 实测新增一等合同）**：
   - **同进程必现冲突（源码实证）**：Cogent `webview-policy.ts:25-30` 与 IM3 `main-window.js:117-172` 均直接挂 `app.on('web-contents-created')`；前者对非 Cogent trusted contents 的 `will-attach-webview` 直接 `event.preventDefault()`（拦死 IM3 全部业务 webview），后者对全进程所有 contents 挂 `registerDownloadPopupHost` 并无条件覆盖 `setWindowOpenHandler`（劫持 Cogent 主视图、内置浏览器与子弹窗，且第 124–125 行对无 owner 的 View 会空指针报错）。
   - **仲裁规则**：
     - 全进程**只由 `WebContentsRouter` 注册唯一一份** `app.on('web-contents-created')`；
     - `WebContentsRouter` 按 `webContents` 注册表与 `session/partition` 归属表将 `will-attach-webview`、`did-attach-webview`、`setWindowOpenHandler` 定向分发给对应 owner（`im-core` 或特定 `pluginId`）；
     - 插件侧钩子（含 Cogent `hardenWebviewAttachment()`）改为向 `ctx.webContents` 注册，**严禁直调 `app.on('web-contents-created')`**，且前置判定非本插件归属即直接 `return`（绝不对他域 `preventDefault`）；
     - IM3 原有全局下载弹窗与外链 tab 拦截仅对 `im-core` 归属 contents 生效，跳过全部插件视图及其子 webview/附属窗。
3. **`ShellAdapter`（Cogent 侧身份分离合同）**：
   - 显式分离四个维度，禁止混用：
     - `primaryContents: () => WebContents | null`（始终指向 Cogent 主 UI 的 `WebContentsView.webContents`）；
     - `containerWindow: () => BrowserWindow | null`（仅用于系统弹窗父窗、窗口最小化/最大化/关闭、窗口状态广播；所有原 `BrowserWindow.fromWebContents` 调用收口至此）；
     - `ownedContents` 登记表（记录主 UI、运行时控制台、附属窗与已附加 guest，**所有 `engine` / `mcpApps` / `browser` 事件按该登记表定向投递，彻底替换 `BrowserWindow.getAllWindows()` 遍历**）；
     - `presentationMode`（`embedded | standalone`）——独立于 `trusted.ts` 的权限角色，**严禁复用 `trusted.ts` 中只读的 `embedded` 角色**，Cogent 主 UI 在内嵌态依然保持 `main` 权限角色。
4. **多角色 Session 工厂与显式分区硬规则（响应 R5 + S1 实测）**：
   - 宿主按插件身份分配并登记其拥有的**一组独立分区 Session**（全部不落 `session.defaultSession`），而非单一 Session：
     - `uiSession`（`persist:plugin-cogent`）：承载 Cogent 主 UI、主 UI 权限策略，并**显式将 `cogent-sandbox://`、`cogent-document://`、`cogent-sound://` 挂载到 `uiSession.protocol.handle`**（不得继续调顶层 `protocol.handle` 或 `session.defaultSession.protocol.handle`，否则插件模式下三项协议全失效）；
     - `browserSessions`（普通持久分区 `persist:plugin-cogent-browser-v1` 与私密随机内存分区 `plugin-cogent-browser-<uuid>`）：保留 Cogent 现有 `BrowserProfileManager` 隔离、`cogent-preview://`、下载与站点权限；
     - `staticPrintSessions`（每 slot 随机内存分区 `plugin-cogent-print-<uuid>-<slot>`）：`cogent-print://` 仅挂载到静态打印分区，维持禁 JS/Node/preload/外联；
     - `guestSessions`（每 guest 随机内存分区 `plugin-cogent-demo-<uuid>`）：维持每 guest 独立拒绝原生权限与导航撤销。
   - **嵌套 `<webview>` 显式分区约束（S1 实测）**：`WebContentsView` 内嵌 `<webview>` 若未显式指定 `partition`，会落回 `session.defaultSession` 而**不继承**父 View 的 partition。因此 Cogent 所有内层 `<webview>`（含浏览器与 demo）均须在 `will-attach-webview` 中强制校验并写入带插件命名空间的 `partition`，绝不依赖父 View 继承。
   - 分清两步：**scheme `privileges` 是 `app.ready` 前的进程级声明**，`protocol.handle` 则是按上述角色 Session 分别挂载。不同插件不得跨插件声明或占用他人 `partition` 与 `preload`。

### 3.3 合同 C：私有桥、`ServiceBus` 授权与 IM 能力注入（响应 R2、§3.2）

1. **严格分开两套通道**：
   - **插件私有 IPC**（`cogent:*`）：仅由插件自有页面通过私有 preload（`window.cogent`）调用，经 `ctx.ipc.handle` + Cogent `trusted.ts` 校验调用者角色、frame、文档 URL 与 `docGen`。
   - **公开服务总线（`ServiceBus`）**：供 IM 主壳、IM 远程 static 页与其他插件调用。服务处理器**必须接收宿主派生的不可伪造 `CallContext`**：
     ```ts
     export interface ServiceCallContext {
       readonly caller: {
         readonly kind: 'im-shell' | 'im-remote-page' | 'plugin'
         readonly id: string                  // 如 'im-main-shell' / 规范化 origin / targetPluginId
         readonly webContentsId?: number
         readonly frameUrl?: string
         readonly docGeneration?: number
       }
       readonly scopes: readonly string[]     // 宿主按调用方身份签发的静态权限集合
       readonly signal: AbortSignal           // 调用方导航、崩溃、关闭、登出、取消时自动 abort
       readonly resolveTarget?: () => Electron.WebContents | null // 供 automation 等校验真实宿主链
     }
     ```
     **禁止调用方通过请求参数自报 `pluginId`、`owner`、`sessionId` 归属或任意 `webContentsId` 来认领权限**。
2. **Cogent 首发公开服务白名单（最小可用面）**：
   - **禁止整体暴露 `engineRequest(method, params)`**；
   - 首发仅开放受 ACL 保护的最小文本会话集：`session.createOwned`（强制 `ask` 权限档、禁止指定任意 `cwd/projectId/draftId`）、`session.submitOwned`、`session.cancelOwned`、`session.snapshotOwned` 与经主体过滤的流式事件订阅；
   - 审批/提问/计划裁决在首发仍统一留在 Cogent 主 UI 人工处理，不向远程 IM 页开放自动放行或提权；
   - 跨 `await` 重核调用方身份与文档代次；导航、崩溃、关闭、停用、登出或 Host 换代时立即撤销订阅与句柄；
   - 文件传递禁止把页面自报的 `files: string[]` 直接当可读授权，必须走宿主选择授权/短期只读 lease 句柄；
   - 补齐单帧大小上限、并发排队上限、单调用方订阅配额、慢消费者丢弃/断开回收与请求超时；超时重试不得隐式重复提交 Agent 回合，断线后由调用方拉取自有会话快照补偿；
   - **HTTP/WS 直连延后**：不在首发并行维护 `ServiceBus` 与 HTTP/WS 两套 IM 外部页授权逻辑，待总线策略稳定后再按同一 ACL 复用开放。
3. **IM 视图控制与业务调用分权**：
   - `window.native.plugin.openView / updateViewBounds / hideView / setViewMode` 仅允许 `im-shell`（IM 主窗壳本地文档）调用，远程 static 页调用直接拒绝；
   - 远程 static 页仅可访问 `window.native.plugin.invoke / subscribe`（走 `ServiceBus` ACL）。
4. **IM 独有能力（`ImHostCapabilities`）**：
   - 仅经主进程 `ctx.imHost` 注入给 Cogent Main，Cogent UI 统一经 `window.cogent.host.*` 调用；
   - 明确区分错误码：`UNKNOWN_METHOD`、`UNAUTHORIZED`、`UNSUPPORTED`、`UNAVAILABLE`、`CANCELED`、`TIMEOUT`、`INTERNAL_ERROR`；
   - 按能力探测表（`supported`）动态显隐 UI 入口；`sendToImChat` 等涉及文件的载荷只传受管文件句柄/校验后附件引用，不传不可信原始路径。

### 3.4 合同 D：激活回滚与统一退出资源合同（响应 R4）

1. **激活状态机与失败回滚**：
   - 激活状态：`discovered → activating → ready | failed → deactivating → stopped`；
   - 同插件并发激活去重（共享同一次 Promise）；借鉴 `pi` 扩展加载事务，激活过程中经 `ctx` 注册的 IPC、服务、订阅、Session handler、快捷键均先挂入本次事务的 `disposers` 列表，**任何步骤抛错或超时立即逆序回滚全部已注册项**，不留半残通道；所有 `register*` 模块（含 Cogent `browser/runtime.ts`、`ipc/browser.ts` 等）必须返回显式 `dispose()` 且不再直接私自监听全局 `app.on('before-quit')`。
2. **全应用统一退出协调器（`ExitCoordinator`）**：
   - 收口 IM3 全部退出入口：托盘退出、主窗关闭退出、`features/session/exit-flow.js` 退出登录并关应用、`features/updater/index.js` 的 `quitAndInstall()`；
   - **硬禁令**：任何插件（及 IM 业务子模块）不得直接调用 `app.exit()` 或 `app.quit()` 绕过协调器；
   - 退出顺序不可颠倒：
     1. 置全局退出态，停止受理新 `ServiceBus` 请求与 IPC，触发全部 `CallContext.signal` 撤销外部订阅；
     2. 并行通知各插件执行 `deactivate()`（对 Cogent：优雅停止 `HostManager` 及全部 worker、取消在途打印/归档并**确认子进程树真实退出**，禁止 `kill()` 后不确认 exit 直接继续）；
     3. 显式 `close()` 所有插件 `WebContentsView` 与附属窗，卸载 Session protocol handlers 与全局快捷键；
     4. 所有持锁写入方确认退出后，显式关闭存储独占 `storage-lease`；
     5. 单项清理失败记录汇总并继续执行其余清理，绝不因首项失败跳过后续收尾；重复退出请求复用同一次清理 Promise；仅当宿主总预算超时才由宿主裁决强退并记录诊断。

---

## 4. IM3 侧改造清单

### 4.1 Electron 22 → 40 升级与进程级策略审计（S1 实测 + 复核定稿）

| 核验项 | IM3 现状位置 | 修订后处理要求（已合入 S1 实测与源码复核） |
| --- | --- | --- |
| **WebSQL (`window.DB`)** | `electron/preload/parts/database.js`（`openDatabase`） | **S1 实测**：Electron 40 已删除 `openDatabase`（18/22 仍为 function）；源码复核确认 `database.js:15` 直接挂在 preload 隔离世界（未走 `contextBridge`），在 `contextIsolation: true` 下页面主世界本就始终为 `undefined`，本地页无消费者。内网唯一必查项：远程 static 页是否**直接调浏览器原生 `openDatabase()`**；若有则按真实 SQL 用法设计替代/兼容层，否则下线 `database.js` 并留诊断。 |
| **原生依赖与供应链** | `@nut-tree/nut-js@3`、`electron-screenshots@0.6`、`electron-store@8`、`electron-updater@5`、`electron-builder@23` | 升 `electron` 至 `40.9.3`；`electron-screenshots`（含 `node-screenshots`）/ `electron-store` / `electron-updater` 实测可加载，`electron-builder@23.5.1` 可出 `--dir` 包（NSIS/Linux 与自定义 `pack/build` 仍待验，是否升 26 视打包链决定）。**S1 供应链阻断**：`@nut-tree/nut-js@3.1.2` 与 `@nut-tree/libnut@2.5.2` 已从 npm/npmmirror 下架（404），`mouse.js:12-21` 虽有 `try/catch` 降级但 fresh `npm ci` 必挂——S1 必须决策：若仍需投屏远程键鼠注入，改用 `@nut-tree-fork/nut-js@4.2.6` 或内网私有源/vendor tarball；若业务已弃用则直接移除依赖。 |
| **`--disable-web-security`（红线）** | `app-globals.js:31` | **S1 实测确认**：进程级开关会**压过所有窗口的 `webSecurity: true`**，击穿 Cogent guest/MCP Apps/内置浏览器隔离 → **必须删除全局开关**。全量盘点 IM3 窗口：`file://` 页面（登录窗/主窗壳/tabs 窗）默认放行跨源 `fetch`/`$.ajax`；`app/main/index.html`、`resources/chat/js/tabs.js:331` 全部业务 `<webview>` 与 `generic-dialog.js:50` 已显式设 `webSecurity=false`；仅 `main-window.js:88`（`config.index` 为 http 时）、`web-kiosk.js:243`（大屏远程页）、`notice-dialogs.js:46`（远程 url）3 处未设，按内网实测按需单窗配置。**复核纠偏**：S1 的 `probe-scope.js:20` 误带了 `Access-Control-Allow-Origin: *`，因此 `<webview webpreferences="webSecurity=false">` 在**无 CORS 头**场景下的放行效果须在 S2 前补跑一次独立复验。 |
| **`--ignore-certificate-errors`** | `app-globals.js:30` | **必须删除全局开关**，改用 Session 级 `setCertificateVerifyProc`（S1 实测分区隔离有效）。**复核纠偏**：因本方案 §3.2 已规定 Cogent 全部四类 Session 均在独立分区、绝不落 `session.defaultSession`，故仅在 IM3 所在 Session（`defaultSession` 或 IM 专属分区）挂 `setCertificateVerifyProc` 即可天然与 Cogent 隔离，不会波及 Cogent 主 UI。 |
| **`http` 特权 scheme** | `app-globals.js:272`（`secure + bypassCSP`） | **禁止在合并进程里把 `http` 注册为全局特权 scheme**。**复核纠偏**：`bypassCSP: true` 在 Electron/Chromium 中的真实语义不是“关掉 http 页自己的 CSP”，而是“允许其他受 CSP 限制的页面把 `http:` 资源绕过 CSP 加载”，对 Cogent 沙箱是安全隐患；全局 `secure: true` 也会让 Cogent 内置浏览器里的任意 `http://` 站点误获 `isSecureContext`。若 IM 内网确实需要特定 `http://` 站点拥有安全上下文，改用 **origin 级** `--unsafely-treat-insecure-origin-as-secure=<im-origin>`（S1 实测 Electron 40 有效，由早读本地 `config.json` 生成，仅作用于白名单 origin）。 |
| **`disable-features` 三组项** | `app-globals.js:37` | ① **`SameSiteByDefaultCookies,CookiesWithoutSameSiteMustBeSecure`**：Chromium 早已移除该过渡 flag，S1 在 Electron 18/22/40 实测均为无效 noop → **直接删除**；真实跨站 PDF 预览若需携带 cookie，走服务端 `SameSite=None; Secure`（HTTPS）或主进程 `net.request` 代理（内网必验）。② **`ThirdPartyStoragePartitioning`**：S1 实测关闭有效但属进程级、无 per-session 替代 → 优先移除并回归远程页；仅在确认旧远程 iframe 强依赖跨 top-level 共享 `localStorage` 且短期不可改时才经产品决策保留，并记录对 Cogent 浏览器第三方存储隔离的降级代价。③ **`PrivateNetworkAccess*` / `BlockInsecurePrivateNetworkRequests`**：S1 尚未单测正反对照，纳入内网验收矩阵（评估内网 HTTP 登录/接口依赖 vs Cogent 浏览器防内网探测安全影响）。 |
| **GPU 与 `9223` CDP 开关** | `app-globals.js:39-60` | `9223` 改为早读本地 `config.json` 后仅在启用 `automation` 时开启；GPU 开关因 S1 测试机为远程桌面无法对照，需在带硬件 GPU 的真机对比 Cogent 动画/PDF/Diff 后再定是否解除非 Win7 全禁 GPU。 |
| **启动早读受信配置（响应 R7）** | `electron/main/index.js:21` 装命令行开关早于本地配置合并 | 在 `app.ready` 之前增加只读、无副作用的本地 `config.json` 预读，供 `SchemeRegistry`、`automation` 条件开 `9223` 与 `--unsafely-treat-insecure-origin-as-secure` 白名单 origin 拼装使用，避免读取未初始化的 `global.config`。 |
| **全局 `web-contents-created` 与 `BrowserView` 遗留** | `main-window.js:117`、`download-popup-tabs.js:106`、`web-kiosk.js:273` | 全部收口进 `WebContentsRouter`（见 §3.2 钩子仲裁合同，IM3 全局钩子跳过插件归属 contents，不覆盖 `setWindowOpenHandler`、不误挂 `registerDownloadPopupHost`）；S2 同步将 `web-kiosk.js:273` 已弃用的 `BrowserView` 迁为 `WebContentsView`。 |

### 4.2 宿主内核（`im3/electron/main/core/plugin-kernel/`）

落地 6 个模块：`plugin-loader.js`（白名单 + `contractRange` + `runtime-registry.js` 真实 semver 校验）、`scheme-registry.js`、`view-host.js`（单 View 串行迁移 + 显式关闭回收）、`webcontents-router.js`、`service-bus.js`（带 `CallContext` 与资源配额）、`exit-coordinator.js`。

### 4.3 `native3.0.js` 与主窗壳收口

- `native3.0.js` 新增一次性通用域 `window.native.plugin`（主壳专用视图控制 + 经 `ServiceBus` 鉴权的 `invoke / subscribe`），同步更新 `electron/tests/preload-api-contract.js` 与 `main-ipc-contract.js`；
- 新增纯 API、零 DOM/样式/缩放副作用的 `electron/preload/plugin-host-preload.cjs`（供未来 `web-light` 插件使用）；
- `app/main/index.html` 改由 `native.plugin.listViews()` 动态渲染侧边栏插件项，并放置 `#pluginViewMount` 占位容器（`ResizeObserver` 同步几何）；
- 修正 `electron/preload/parts/system.js:93` 的 `native.call('chat', ...)`（S3 退役旧 Agent 时按兼容策略改走受权 `ServiceBus` 或返回明确结构化停用错误，不悬空调用已删函数）。

### 4.4 通用化打包改造（响应 R6）

- 取消 `pack/build` 中写死的 `PLUGIN_PAYLOADS` 白名单映射，改为按「`config.plugin` 声明 ID → 校验 `plugins/<id>/manifest.json` 合法性、平台匹配与摘要 → 复制整个插件制品目录到 `extraResources/plugins/<id>/`」的通用规则；
- 按各插件自身声明生成环境与 Linux 完整性检查清单（移除 `WORKSPACE_MD5_BASE_FILES` / `WORKSPACE_ELF_BASE_FILES`、`prepare-portable-runtime.js`、`prepare-sidecar-runtime.js`、`verify-render.js` 对 `plugins/agent/` 的硬编码依赖）；
- 验收标准：放入一个未知业务 ID 的标准 demo 插件目录，不修改 `pack/build` 即可正常随白名单打包并启动。

---

## 5. Cogent 侧改造清单

> 修正原稿“六处极小改动、独立模式无影响”的乐观表述：Cogent 需在 **身份分离、事件广播、多 Session、资源回收、路径/闭包审计** 五条链路上做完整适配，并在独立模式与插件模式下跑通全量行为回归。

### 5.1 入口与装配拆分

- **`src/electron/main/runtime-assembly.ts`**：抽离核心装配与统一 `dispose()`，接收 `ShellAdapter`（提供 `paths`、`dataRoot`、`sessions`、`primaryContents`、`containerWindow`、`ownedContents`、`ipc`、`webContents` 路由、`imHost`、`mode`）；
- **`src/electron/main/index.ts`**：保持独立桌面客户端入口，装配 `StandaloneShellAdapter`（保留原单实例锁、托盘、`window-close.ts`、`before-quit` 与默认 `~/.cogent`；开发态可选挂 `MockImHost`）；
- **`src/electron/main/plugin-entry.ts`**：IM3 插件入口，导出 `activate(ctx)` / `deactivate()`，装配 `Im3PluginShellAdapter(ctx)`，跳过单实例锁/托盘/旧 `userData` 迁移，注册 `ctx.lifecycle.onBeforeQuit` 与最小白名单 `ctx.services.expose(...)`。

### 5.2 逐模块改造范围（完整清单）

| 模块/文件 | 必须改造内容 |
| --- | --- |
| **身份与事件投递（R1 + S1）** | `src/electron/main/ipc/engine.ts`（改为向 `ownedContents` 登记表定向广播，替换 `BrowserWindow.getAllWindows()`）；`ipc/files.ts`、`ipc/browser.ts`（校验 `event.sender === primaryContents()`，不再比对 `getWindow().webContents`）；`ipc/file-views.ts`、`file-views/preview.ts`（将文件 owner、导航/销毁监听与预览 ID 全部锚定 `primaryContents` 及 `docGen`）；`ipc/mcp-apps.ts`（截图矩形以 `primaryContents` 的 `view.getBounds()` 尺寸为准，不取容器窗 `getContentSize()`）；`ipc/trusted.ts`（`main` 角色支持 `WebContentsView.webContents`，保持既有 `embedded` 只读角色不动，不混用） |
| **窗口与附属窗（R1、R4 + S1）** | `src/electron/main/ipc/window.ts:13`、`ipc/mcp.ts:37`、`browser/runtime.ts:376`、`ipc/console.ts`、`ipc/embedded.ts`（所有 `BrowserWindow.fromWebContents` 调用收口到 `ShellAdapter.containerWindow()`，避免迁移间隙拿到旧窗或 `null`；控制台等附属窗走 `ctx.views.createAuxWindow` 并入 `ownedContents`；所有 `register*` 返回 `disposer`） |
| **多 Session、协议挂接与钩子仲裁（R5 + S1）** | `sandbox-protocol.ts:128`（从 `session.defaultSession` 改为注入 `uiSession`）、`document-protocol.ts:13` 与 `notifications.ts:187`（从顶层 `protocol.handle` 改为 `uiSession.protocol.handle`）、`app-permissions.ts` 挂到 `uiSession`；`webview-policy.ts:25`（插件模式不再直挂 `app.on('web-contents-created')`，改为向 `ctx.webContents` 注册并仅处理 Cogent 归属 contents，非 Cogent 直接 `return` 不 `preventDefault`）；`browser/profile-manager.ts`、`browser/local-preview.ts`、`office/static-print.ts`、`webview-policy.ts` 的 partition 统一加插件命名空间前缀并在 `will-attach-webview` 强制写入显式 `partition`（不依赖父 View 继承）；`browser/runtime.ts` 与 `ipc/browser.ts` 改由 `dispose()` 统一清理，不再直挂全局 `app.on('will-quit')` |
| **数据根与凭据（R3）** | `storage-root.ts`、`credentials/store.ts`、`credentials/mcp-store.ts`、`host/manager.ts` 支持由 `ShellAdapter` 显式注入 `dataRoot`，插件模式禁用 `migrateFromUserData`，禁止写全局 `COGENT_HOME` |
| **路径、布局与打包闭包（§3.1 + S1）** | 统一 `PluginPaths` 覆盖 `app-paths.ts`（消除 `app.isPackaged ? process.resourcesPath : ...` 对 `out/main`、`skills`、`plugins`、`runtime`、`icons` 的假设）、`host/runtime.ts:61-70`、`ipc/trusted.ts`、`ipc/console.ts`、`ipc/embedded.ts`、`document-protocol.ts`（显式注入 `pluginDir` 与可选开发态 `rendererUrl`，不依赖全局 `ELECTRON_RENDERER_URL`）；保留 `out/{main,preload,renderer}` 相对布局，补 `isAppDocument` 在插件目录 `realpath` 下的单测；扩展 `packaging/lib/runtime-closure.mjs` 与 `bundle-audit.mjs` 支持指定插件 `artifactRoot`，确保外部依赖闭包、原生/WASM、许可与源码归档全部自包含 |
| **Preload 与 UI 适配** | `src/shared/cogent-api.ts` 与 `src/electron/preload/index.ts` 新增窄域 `host` API（模式查询/切换、IM 能力探测与转发）；`src/renderer/src/features/shell/` 响应 `embedded / standalone` 切换（内嵌态隐藏窗控按钮与 `CloseAskDialog`、展示弹出按钮；独立窗态展示收回主窗按钮）；`imHost` 能力按 `supported` 动态显隐 |

### 5.3 插件构建与可选工具链约束

- 新增 `npm run dev:plugin`（watch 构建 `out/main`、`out/preload` + 启动 Vite HMR，保持独立 `cacheDir` 防污染独立 dev 缓存）与 `npm run build:plugin`（产出 §3.1 定义的 `out-plugin/` 制品包并执行插件根闭包与许可审计）；
- 若后续为控制客户包体积提供「精简版（不含重型办公工具链）」选项，须同步在运行时投影工具/技能可用性与 UI 缺失提示，**不可仅删目录而宣称办公能力完整**。

---

## 6. IM3 现有插件处置清单（不含 DreamBot）

### 6.1 DreamBot（按用户决策移出承接范围）

- 本次合入**不再适配或保留 DreamBot**；
- 唯一必做清理：在撤除 `agent-service.js` / `dreambot-plugin-bridge.js` 时，一并移除其中的 `app.exit()` 调用，确保 IM3 不再保留绕过 `ExitCoordinator` 的强退旁路。

### 6.2 `automation`（屏幕自动化）：先解耦旧 Agent，再按两阶段收口

1. **前置解耦（S2，必须在删除旧 Agent 之前完成，响应 R6）**：
   - 将 `electron/main/features/automation/index.js:26` 依赖的错误格式器抽到 `core/plugins/plugin-errors.js`；
   - 为 `plugins/automation/` 建立独立的 Node 运行时制品来源（不再从 `plugins/agent/bin` 拷贝）；
   - 将 `plugin-runtime.js` 中对所有插件注入的 `AI_CHAT_RESOURCES_PATH` 改为按插件声明注入，不再指向 `plugins/agent`。
2. **宿主解耦与兼容（S2）**：
   - 将 `electron/main/features/automation/`（5 个文件）整体迁入 `plugins/automation/main.js`，经 `HostKernel` 注册 `Ctrl+Shift+K` 快捷键、访问 `mainWindow` 与 `SidecarRunner`；
   - **保留真实调用方链路（响应 R2）**：现网远程 AI 博士聊天框与自动化控制台仍走 `parts/automation.js`（`puppeteerChat` / `cancelPuppeteerChat`），短期作为薄兼容转发进入 `ServiceBus`；**`ServiceBus` 通过 `CallContext.resolveTarget()` 完整保留 `invoker.js` 的 OA owner 宿主链、V2/legacy 事件流、取消与确认语义**；待远程业务页升级后再迁至通用 `native.plugin.invoke` 并退役 `parts/automation.js`。
3. **Electron 40 专项核验与边界（S1 / S3，响应 R7）**：
   - 明确 `automation` 保留 browser 级 CDP 时属于**受信第一方组件**；仅在启用 `automation` 的配置下开启 `9223` 调试端口；
   - 在枚举/附着目标前排除 Cogent 视图（防误操作，不宣称安全隔离）；
   - 在 Electron 40（Chromium 144）下实测 `plugins/automation/index.mjs` 顶部的 Electron 22 `filter` shim 与 `puppeteer-core@21.11` 的兼容性，按实测结果移除过时 shim 或升级 `puppeteer-core`。

### 6.3 旧 `agent` 插件：最后退役（S3）与旧数据处置

- **退役前置条件**：Cogent 插件完成全量联调、且 `automation` 与 `pack/build` 彻底脱离旧 `agent` 目录后，再物理删除 `plugins/agent/`、`electron/preload/parts/agent.js`、`parts/third-party-skills.js` 与 `electron/main/features/agent/`；
- **旧数据处置**：对用户磁盘上已有的旧 Agent 数据目录（如 `<userData>/data/skills/`、旧 checkpoint SQLite 与本地覆盖配置）**默认只读保留/归档备份，不自动删除**；不承诺自动无损迁移至 Cogent 格式。

---

## 7. 双仓日常开发与联调工作流

1. **Cogent 原仓独立开发**：运行 `npm run dev` + `MockImHost`（覆盖与真实 `ImHostCapabilities` 同一套契约测试），独立验证 UI、状态与自动化测试。
2. **双仓直连联调（仅开发态生效）**：
   - Cogent 仓运行 `npm run dev:plugin`（watch 构建 `out/` + 启动独立 `cacheDir` 的 Vite dev server）；
   - IM3 仓通过本地环境变量 `IM3_COGENT_PLUGIN_DIR`（指向 Cogent 产物根）与 `IM3_COGENT_DEV_URL`（指向 Vite dev server）启动 `npm run dev`，免打包拷贝直接联调真实 IM 能力与视图迁移。
3. **干净机发布验收**：正式构建必须由 Cogent 输出完整 `out-plugin/` 制品包，经闭包/许可/摘要门禁校验后放入 IM3 构建区，在**没有两仓源码的干净机**上完成安装包实测。

---

## 8. 修订后的分阶段实施路线与门禁（S0–S4）

按审批意见重排阶段，**Electron 升级与技术验证前置，旧 Agent 退役放最后**：

| 阶段 | 责任仓 | 范围与交付 | 退出门禁（硬验收） |
| --- | --- | --- | --- |
| **S0：方案与契约定版** | 双仓 | 本修订稿经用户审批；冻结单源契约包 v1（`manifest`、四大最小合同、错误码与 runtime schema） | 用户书面/回复批准本方案；契约测试骨架就绪 |
| **S1：IM3 升 Electron 40 与技术验证** | IM3 | 升级 Electron 40.9.3；完成 WebSQL、原生依赖、进程级开关与 `http` 特权实机审计；修正 `runtime-registry.js` semver 比较；用最小 `native-app` demo 插件验证带私有 preload + 内层 `<webview>` 的 `WebContentsView` 迁移、销毁与退出（**本阶段保留旧 Agent 以便回归比对**）。**局部已完成**：真实主进程/登录页/主窗壳/5 个 webview、View 内嵌↔独立窗热迁移（同 id、不重载、内层 webview 保持）、CDP（puppeteer 21.11 直连，可 attach/evaluate/close）、截图链路、`electron-builder@23.5.1 --dir`；详见 [S1 验证报告](IM3插件化接入方案-S1验证报告.md) | IM3 原业务全链路冒烟通过；`electron/tests/*` 基座套件与 agent 222 用例通过（`pack/verify-render` 3 项需先跑 sidecar 准备步骤）；Windows/Linux 实机验证 View 迁移（含 DPI/zoom、层级、拖拽、焦点、关闭回收）与 `automation` Electron 40 CDP 兼容。**S1 必补项**：① 无 CORS 头场景下 `<webview webpreferences="webSecurity=false">` 独立复验（补正 `probe-scope.js:20` 误带 `ACA-Origin: *` 的探针盲点）；② `@nut-tree/nut-js` 供应链去留/替换决策；③ `runtime-registry.js` semver 修复；④ 内网实机验收（真实登录、远程 static 页与 `openDatabase` 排查、PDF 跨站 cookie、`ThirdPartyStoragePartitioning`/`PrivateNetworkAccess*` 取舍、`automation` 端到端、截图选区、NSIS/Linux 与有 GPU 真机） |
| **S2：双仓并行适配** | IM3 + Cogent | **IM3**：落地完整 `HostKernel`（含全局 `WebContentsRouter` 钩子仲裁与 ESM `await import()` 加载器）、`ExitCoordinator`、`ServiceBus` ACL、安全开关收敛（删全局 `disable-web-security` / `ignore-certificate-errors` / `http` 特权 / SameSite noop）、`web-kiosk` `BrowserView → WebContentsView`、通用化打包，完成 `automation` 迁出与旧 Agent 解耦，移除 DreamBot 强退旁路；**Cogent**：落地 `runtime-assembly.ts`、`plugin-entry.ts`、§5.2 全部身份/多 Session（含三协议迁 `uiSession` 与内层 `<webview>` 显式命名空间分区）/钩子解耦/路径与数据根/disposer 改造、`MockImHost` 与插件闭包构建 | 两仓各自定向回归与契约测试全绿（含 `isAppDocument` 插件目录 realpath 单测、双 Main 同进程下 IM3 webview 与 Cogent 浏览器互不拦截测试、Cogent 协议挂 `uiSession` 可访问测试）；涉及依赖/构建/运行时变更节点跑齐各仓全量检查；仅启 `automation`（移走旧 Agent 夹具）可独立构建与取消；未知 ID demo 插件可不改 `pack/build` 出包 |
| **S3：双仓集成、安全验收与旧 Agent 退役** | IM3 + Cogent | 双仓 HMR 联调内嵌 ↔ 独立窗迁移、真实 IM 能力（如截图）与首发 `ServiceBus` 文本会话；执行安全/退出/并存专项测试；确认替代完整后**物理退役旧 `agent` 插件**并落地旧数据只读归档 | 满足全部安全与可靠性门禁：① 流式生成中往返迁移不断流，文件/预览/MCP Apps/内置浏览器全正常；② 两个 IM 页/插件互不可读写对方会话，导航/崩溃撤销订阅，伪造 ID/文件/审批提权全拒；③ 独立版与插件版 Cogent 同机并存不抢锁、不碰 IM3 `userData`；④ 托盘/关窗/登出/更新四类退出无孤儿进程与提前放锁；⑤ 删除 `plugins/agent` 后 `automation` 独立复测通过 |
| **S4：整包构建与干净机发行验收** | IM3 + Cogent | 产出含/不含 `cogent` 的多客户安装包（Win x64、Linux x64 / arm64），执行插件闭包、许可、源码归档与升级/回滚验收 | 不含 `cogent` 的客户包功能/体积无回归；含 `cogent` 安装包在无源码干净机（Win x64、Linux x64/arm64）完成冷启动、对话、迁移与退出实机验收 |

---

## 9. 同主题参考与实证依据

具体源码对照（`pi@b4afdddf4`、`deepseek-harness@841f76d3c`、`zcode@a4b444514`）、Electron 40.9.3 / VS Code 官方资料与 Windows Electron 40.9.3 `WebContentsView` 探针实测数据，详见[审批意见](IM3插件化接入方案-审批意见.md) §5–§6。
