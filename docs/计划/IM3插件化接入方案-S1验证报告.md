# IM3 插件化接入方案 — S1 第一步验证报告

> 定位：对[IM3 插件化接入方案](IM3插件化接入方案.md) **S1（IM3 升 Electron 40 + 进程级开关 / WebSQL 审计 + 最小 `WebContentsView` 迁移验证）** 的实机验证记录。
> 验证分支：`D:\Desktop\im3-plugin`，`s1-electron40-probe`（取自 im3 `feature/agent-deepagents` 6eb85af）。
> 验证环境：Windows 10.0.26200 x64、Electron **40.9.3**（Chromium **144.0.7559.236** / Node **24.14.1** / V8 14.4.258.32）、Node 24.23.0。
> 结论时间：2026-12-11。**本报告只代表 S1 局部技术验证，不等于完整产品验收。**
> 源码复核补注（2026-12-11，已全部合入 [实施方案 v2.1](IM3插件化接入方案.md)）：
> 1. **探针盲点**：`tmp/e40-probe/probe-scope.js:20` 误返回了 `Access-Control-Allow-Origin: *`，因此 `<webview webpreferences="webSecurity=false">` 在无 CORS 头下的放行效果须在 S2 前补一次独立复验（窗口级已由 `probe-http-cors.js` / `probe-global-websecurity.js` 证实；`probe-file-cors.js:38` 的 `http-localhost` 用例亦误写为 `data:` URL，由 `probe-http-cors.js` 补证）。
> 2. **因果纠偏**：`registerSchemesAsPrivileged` 的 `bypassCSP: true` 真实语义是“允许受 CSP 限制的其他页面将 `http:` 子资源绕过 CSP 加载”，而非关闭 `http:` 页面自身 CSP——这反而会对 Cogent 沙箱构成绕过隐患，因此合并进程禁止全局注册 `http` 特权 scheme；另因 Cogent 全部四类 Session 均在独立分区、不落 `defaultSession`，IM3 在 `defaultSession` 挂 `setCertificateVerifyProc` 不会波及 Cogent 主 UI。
> 3. **补充遗漏**：Cogent 侧 `sandbox-protocol.ts:128`（`session.defaultSession`）与 `document-protocol.ts:13` / `notifications.ts:187`（顶层 `protocol.handle`）均隐式挂在 `defaultSession`，迁 `uiSession` 时必改；`app-globals.js:37` 的 `PrivateNetworkAccess*` 未做正反对照，纳入内网验收矩阵；IM3 侧 `resources/chat/js/tabs.js:331` 已显式 `webSecurity=false`。

---

## 1. 结论摘要

**第一步可以继续，没有出现“做到一半做不下去”的技术绝路。** Electron 40 下 IM3 主进程、登录页、主窗壳、`<webview>`、preload、CDP、截图与 `electron-builder --dir` 均已跑通；`WebContentsView` 内嵌 ↔ 独立窗热迁移不重载，内层 `<webview>` 正常。

但实测推翻了 v2 方案中的 **4 个关键前提**，S2 必须按本报告修订后再动工：

| 级别 | 发现 | 对方案的影响 |
| --- | --- | --- |
| **红线** | `--disable-web-security` 是进程级开关，**压过每个 WebContents 的 `webSecurity:true`**；Cogent guest/MCP Apps 的硬化会失效 | 方案里“收敛到特定 Session/Partition”对这条不成立；必须移除全局开关，只给以 http(s) 加载且需跨源的 IM 窗口/webview 设 `webSecurity:false`（file:// 页面实测默认放行） |
| **红线** | Cogent 与 IM3 都有全局 `app.on('web-contents-created')` 钩子；Cogent 对非 trusted contents 的 `will-attach-webview` 直接 `preventDefault()` | 两边 Main 直接同进程加载会互相拦死 webview/窗口打开策略；HostKernel 必须先做全局钩子仲裁 |
| **重要** | 无 `partition` 的嵌套 `<webview>` 落到 **default session**，不继承 `WebContentsView` 的 partition | Cogent 浏览器/MCP Apps 内层 webview 必须显式带插件命名空间的 partition，否则隔离穿透 |
| **重要** | `disable-features=SameSiteByDefaultCookies,CookiesWithoutSameSiteMustBeSecure` 在 Electron 18/22/40 实测**都无效**；`http` 特权的 `bypassCSP` 也**从未生效** | 原方案/代码注释的因果判断需修正；跨站 Cookie 要改服务端 `SameSite=None; Secure` 或主进程代理，不能依赖这两个开关 |

其余为可修工程项：`@nut-tree/nut-js` 已从 npm 下架、`runtime-registry` 版本比较只比 major、Cogent 打包路径与插件根不一致、嵌套 webview 的 session 继承、`WebContentsView` 身份语义需按 `primaryContents` 注册表适配。

---

## 2. 验证环境与方法

| 项 | 内容 |
| --- | --- |
| 副本 | `D:\Desktop\im3-plugin`（独立 git 仓，`main` 初始提交 45b72ca，验证分支 `s1-electron40-probe`） |
| 真实客户端 | 同机正在运行 `谙信.exe`（Electron 18.3.13，占用 `9223` 与 `%APPDATA%\axchat`），所有探针均与之隔离 |
| 隔离手段 | 探针引导设置独立 `userData`、绕过单实例锁、禁用 `im://` 注册、CDP 改到 9323–9329；不改产品源码（`probe-main.js` 仅引导真实 `main.js`） |
| 依赖改造 | `electron@40.9.3`；临时移出 `@nut-tree/nut-js`（见 §4.11），其余依赖按原 lock |
| 运行基线 | `npm install` → `npm run build:electron`（esbuild 产出 `main.js` 637KB / `native3.0.js` 104KB） |
| 探针位置 | `D:\Desktop\im3-plugin\tmp\e40-probe\`（`probe-*.js`、HTML、日志、截图；不属产品代码） |
| 真实 IM 服务 | **不可达**：`im.dreamdt.cn` 解析到 198.18.0.135，TCP 连接超时；登录 / 远程 static 页 / 真实聊天只能留待内网机器验收 |

> 说明：本机 `谙信.exe` 为 Electron 18.3.13，仓库 `package.json` 为 Electron 22.3.27。为判断开关是否“40 回归”，另装了 Electron 22.3.27 与 18.3.13 做对照。

---

## 3. 已通过项

### 3.1 真实 IM3 主进程在 Electron 40 启动

用 `probe-main.js` 引导真实 `main.js`（隔离 userData，CDP 9323），结果：

- 主进程装配无崩溃；`getConfig` 对不可达服务器按原逻辑失败并继续；
- 插件平台启动：`agent` 插件 sidecar `Node 22.22.1` 激活、`dreambot` sidecar `Node 18.20.8` 起在 16663、`[screenshots-plugin] initialized`；
- 登录窗真实创建并加载 `app/login/index.html`，截图见 `tmp/e40-probe/shots/login-*.png`（“欢迎使用谙信Plugin / 确定 / 自动登录”渲染正常）；
- 登录页 `window.native` **108 个键**，`native.login` 为 function；`document.title = 登录`；
- 控制台无 Electron 40 相关的渲染崩溃；`render-process-gone` 未出现。

### 3.2 主窗壳 + `<webview>` + preload

加载真实 `app/main/index.html`（`preload = native3.0.js`，`webviewTag: true`，`nodeIntegrationInSubFrames: false`）：

- 壳页面 `window.native` 108 键；5 个 `<webview>` 均存在；9 张样式表已注入；`document.onclick` 已绑定（`native3.0.js` 的页面副作用正常）；
- `tabsWebview` 加载 `app/main/tabs-window.html`，`webContents.id = 2`，内部 `window.native` 108 键；
- 动态创建的本地 `<webview>`（带 `preload`）`window.native` 108 键；其 iframe 内 `window.native` 为 `undefined`（`nodeIntegrationInSubFrames:false` 生效）；
- `openDatabase` / `window.DB` 在页面主世界均为 `undefined`（见 §4.6）。

### 3.3 `WebContentsView` 内嵌 ↔ 独立窗热迁移

| 检查 | 结果 |
| --- | --- |
| 同一 `WebContentsView` 从主窗移到独立 `BrowserWindow` | ✅ 同一 `webContents.id`，`window.__marker`、`performance.timeOrigin` 均保持；`did-finish-load` 只发生 1 次 |
| 移回主窗 | ✅ 状态保持，仍 1 次加载 |
| 内层 `<webview>` 随迁移 | ✅ 同一 webContents id、`innerMarker` 保持、仍可访问 |
| 关闭宿主窗（view 仍挂在其上） | ✅ view **不自动销毁**，`owner` 变为 `null`，URL 仍在 |
| 显式 `view.webContents.close()` | ✅ 销毁成功；`view.webContents` 变为 `undefined`，再访问旧引用 `isDestroyed()` 会抛 `Object has been destroyed` |
| 独立 partition | ✅ `persist:probe-view` 与 default session 的 cookie 完全隔离 |

### 3.4 `WebContentsView` 的身份语义（R1 适配依据）

| 调用 | 实测结果 |
| --- | --- |
| `view.webContents.getOwnerBrowserWindow()` | 返回**承载它的宿主 BrowserWindow**（不是 `null`）；但 `owner.webContents` 是宿主壳，不等于 view |
| `BrowserWindow.fromWebContents(view.webContents)` | 返回宿主 BrowserWindow |
| `view.webContents.getType()` | **`"window"`**（不是 `"browserView"`） |
| `BrowserWindow.getAllWindows()` | **不包含** view 的 webContents |
| `webContents.getAllWebContents()` | **包含** view，`type` 仍为 `"window"` |

> 更正：审批意见 R1 的“直接换 `WebContentsView` 会丢事件、文件/浏览器能力校验会失败”成立；但“`getOwnerBrowserWindow()` 返回 `null`”这一具体表述与实测不符。真正断点是 **owner 是宿主壳、`getType()` 仍是 `window`、`getAllWindows()` 看不到 view**，所以 Cogent 必须改为 `primaryContents` / `ownedContents` 注册表，不能沿用窗口比对。

### 3.5 CDP / `automation` 兼容

- `puppeteer-core@21.11` **无需 Electron 22 的 filter 剥离 shim**即可直连 Electron 40；带 shim 也可连接（shim 在 Chromium 144 上无副作用）；
- `Target.getTargets` 能看到：宿主 page、`WebContentsView` page、内层 `<webview>`（type `webview`）；
- 对 view 页面可 `Page.captureScreenshot`、`Runtime.evaluate`；原始 `Target.attachToTarget` + `Target.sendMessageToTarget` 也能直接 evaluate；
- `Target.createTarget` 在 Electron 40 返回 **`Not supported`**（不能凭空建 target）；
- `Target.closeTarget` 对 `<webview>` 可用。

> 对 R7 的结论：CDP 不能“新建任意 target”，但**能 attach / evaluate / close 任何已存在 target**，包括 Cogent 的 view。所以“排除 Cogent target”只是策略过滤，不是沙箱；automation 与宿主同信任的前提必须写死。

### 3.6 截图链路

- `desktopCapturer.getSources({types:['screen','window']})` 正常返回屏幕/窗口缩略图；
- `webContents.capturePage()` 正常产出 PNG；
- `node-screenshots`（N-API Rust 模块）在 Electron 40 可加载，`Monitor.all()` 返回 1 个显示器；
- `electron-screenshots` 可 `require`，真实主进程 `initScreenshotsPlugin()` 日志为 `initialized`。

### 3.7 打包与测试

- `electron-builder@23.5.1 --dir --win --x64` 能为 Electron 40.9.3 产出 `win-unpacked`（`谙信Plugin.exe` 213MB；整目录 1.1GB，其中 `resources/plugins` 684MB）；未验 NSIS 安装器与 Linux；
- 裸 `electron-builder --dir` 未应用自定义 `pack/build` 的 `asarUnpack: ["**/*.node"]`；真实管线有该行，正式包需以 `npm run pack` 为准；
- `electron/tests/*` 基座套件（IPC/preload 契约、runtime 冒烟、插件框架、登录项、深链、上传 mock、闭包、缺陷回归）全部通过；
- `plugins/agent/tests` **222 个用例全过**；
- `pack/verify-render.js` 有 **3 项失败**，均为 `plugins/agent/.sidecar-runtime` / `plugins/automation/.sidecar-runtime` 未准备（fresh clone 前置，与 Electron 40 无关）；因此严格意义上的 `npm run test:base` 当前不是全绿，需先跑 sidecar 准备步骤。

### 3.8 Cogent 已构建产物直接放进 View

- `out/renderer/index.html` + `out/preload/index.cjs` 在 `WebContentsView`（`sandbox:true`）中加载成功：`window.cogent` **57 个键**、`title = Cogent`、4 张样式表；
- 因未加载 Cogent main（无 IPC 应答），UI 停在“正在初始化引擎”启动遮罩，属预期；
- 从内嵌移到独立窗后 `window.__probe` 保持、`did-finish-load` 仍为 1 次。

---

## 4. 关键发现（会改方案）

### 4.1 红线：全局 `--disable-web-security` 压过 `webSecurity:true`

实测（无 CORS 头的本地服务）：

| 模式 | `webSecurity:true` 窗口 | `webSecurity:false` 窗口 |
| --- | --- | --- |
| 无全局开关 | ❌ `Failed to fetch` | ✅ `OK` |
| `--disable-web-security` | ✅ **`OK`（被全局开关放行）** | ✅ `OK` |

结论：**Chromium 没有 session 级 `webSecurity` 开关**；`--disable-web-security` 是进程级，会覆盖所有窗口/webview，包括 Cogent 强制 `webSecurity:true` 的 guest、MCP Apps 与内置浏览器。Cogent 的“零信任”边界在合并后会形同虚设。

补充实测：**`file://` 页面的跨源 `fetch`/`$.ajax` 在 `webSecurity:true` 下默认放行**（Electron 的 file 页面行为），而 `http://localhost` 页面跨源请求在 `webSecurity:true` 下被拦、`webSecurity:false` 下放行。因此：

1. 删除全局 `--disable-web-security`；
2. 只给**以 http(s) 加载且需要跨源**的 IM 窗口/webview 设 `webPreferences.webSecurity:false`（实测窗口与 `<webview>` 的 per-WebContents 设置均有效）；
3. 登录窗、主窗壳、`tabs-window` 都是 `file://`，实测不需要该设置；`generic-dialog` 与 `app/main/index.html` 的业务 `<webview>` 已显式 `webSecurity=false`；
4. 真实登录页的 `$.ajax` 跨源测试：`file://` + `webSecurity:true` 与 `false` 均成功，说明登录页不依赖全局开关；
5. 仍需逐个审计的 http 加载分支：`web-kiosk` 的远程 `mainPage`（`web-kiosk.js:243`）、`main-window` 在 `config.index` 为 http 时的分支（`main-window.js:88`）、`notice-dialogs` 的远程 `url`（`notice-dialogs.js:46`）；这些窗口当前未设 `webSecurity:false`，若其页面需要跨源请求则必须补，否则保持默认安全设置；
6. Cogent 侧保持 `webSecurity:true`。

### 4.2 全局 `--ignore-certificate-errors` vs 分区级 `setCertificateVerifyProc`

- 全局开关：自签名 HTTPS 请求成功（无开关时 `Failed to fetch`）；
- `session.fromPartition('persist:probe-im').setCertificateVerifyProc(cb => cb(0))`：**该分区成功、default session 仍失败**，`verifyCalls = 1`。

结论：证书放行**可以**收敛到 Session；但必须删掉全局开关，否则所有 Session（含 Cogent）都放行。若 IM 页面仍走 default session，则需先把 IM 页面迁到独立 partition，或在 default session 上放行并接受 Cogent 主 UI 同受影响（风险较低，但需显式记录）。

### 4.3 `http` 特权 scheme：`secure` 有效，`bypassCSP` 无效

- 注册 `{scheme:'http', secure:true, bypassCSP:true,...}` 后：
  - `http://probe.test`（非 localhost）`isSecureContext = true`，`navigator.mediaDevices` / `serviceWorker` 可用；
  - 但带 `Content-Security-Policy: script-src 'none'` 的页面，内联脚本**仍被拦截**（`window.__ran=false`）；meta CSP 同样不被绕过；
- 对照 Electron 18.3.13 / 22.3.27：`bypassCSP` 同样无效；`secure` 同样有效（22 实测）。

结论：

1. `bypassCSP` 不是 Electron 40 回归，**从来就没生效**；不要把它当安全前提；
2. `http` 特权的唯一实测收益是“所有 http 页面变 secure context”。这会波及 Cogent 的 http 页面（内置浏览器里的普通 http 站点也会变成 secure context）；
3. 若 IM 只是需要内网 http 页面具备安全上下文，建议改用 **origin 级** `--unsafely-treat-insecure-origin-as-secure=http://im.example.com:port`（实测 Electron 40 有效，且只影响列出的 origin），而不是全局 `http` scheme。

### 4.4 SameSite 关闭开关在 18/22/40 都无效

跨站场景（`127.0.0.1` 种 cookie → `localhost` 页面 fetch）：

| 模式 | 普通 cookie（未写 SameSite） | `SameSite=None`（http） | `SameSite=None; Secure`（https） |
| --- | --- | --- | --- |
| Electron 18 / 22 / 40，无开关 | 不发送 | 不发送 | 发送 |
| 加 `disable-features=SameSiteByDefaultCookies,CookiesWithoutSameSiteMustBeSecure` | **仍不发送** | **仍不发送** | 发送 |

结论：

- 原代码注释“禁用 SameSite 开关即可让跨站请求带 cookie”**与实测不符**（至少 18/22/40 都不成立；更老版本或特定部署才可能有效）；
- im3 的 PDF 预览若现在正常，更可能是 **staticServer 与门户同站**（本机 `config.json` 中 `staticServer == chatServer == im.dreamdt.cn:38081`），或文件请求走了主进程，而不是靠这个开关；
- 真正的修复路径：服务端设 `SameSite=None; Secure`（需 HTTPS），或把文件请求改到主进程 `net.request`（带 `session.cookies`）代理；升级前后都要用真实部署回归“跨站文件接口 500/不带 cookie”。

### 4.5 `ThirdPartyStoragePartitioning` 开关有效，但是进程级

- Electron 40 默认：第三方 iframe 的 `localStorage` 按 top-level site 分区（第二次换 top-level site 读到 `null`）；
- 加 `disable-features=ThirdPartyStoragePartitioning`：跨 top-level site 共享（读到前一次写入值）——**开关有效**；
- Electron 22/18 默认本身未分区（共享）。

结论：该开关能让 im3 旧页面保持“共享第三方存储”的老行为，但它是**进程级**，Cogent 的浏览器/MCP Apps 也会一起失去分区隔离。**没有 per-session 等价开关。** 需要产品决策：

- 优先：移除该 disable 项，逐个回归 im3 远程页；若旧页不依赖，保留分区能力给 Cogent；
- 若不行的：接受全局关闭，并在方案里明确记录“Cogent 浏览器第三方存储不分区”的安全代价。

### 4.6 WebSQL 已移除，但 `window.DB` 本来就是死代码

- Electron 18 / 22：`typeof openDatabase === "function"`；
- Electron 40：`typeof openDatabase === "undefined"`（Chromium 144 已删除）；
- `window.DB` 在登录页、主壳、webview 的主世界**全部为 `undefined`**：preload 在 `contextIsolation` 的隔离世界里挂 `window.DB`，页面主世界看不到；ime 各窗口均 `contextIsolation:true`。

结论：

- 本地页面没有 `window.DB` / `openDatabase` 使用（仅 `app/main/edit-file.html` 一行注释）；
- 真正要查的是**远程 static 页面是否直接调 `openDatabase`**；若有，Electron 40 必炸，需要 IndexedDB/SQLite 垫片或页面改造。本机无法验证，列入内网验收。

### 4.7 嵌套 `<webview>` 不继承 `WebContentsView` 的 session

- View 使用 `partition: 'persist:pv3'`；内层 `<webview>` **不写 `partition`** → 实际落到 **default session**（`inner.session === session.defaultSession`，`=== viewSession` 为 false）；
- 给 `<webview>` 显式写 `partition="persist:pv3"` → 正确使用 view 的 session。

结论：

- Cogent 的浏览器 webview 已在 `BrowserPane.tsx:142` 显式 `setAttribute('partition', item.partition)`，`webview-policy.ts` 也会强制分区；
- 但插件化后必须保证：① 每个内层 webview 都显式带 partition；② partition 加插件命名空间（如 `plugin:cogent:...`），避免与 im3 或其他插件撞名；③ `webview-policy` 只对 Cogent 的 contents 生效（见 §4.8）。

### 4.8 红线：两套全局 `web-contents-created` 钩子会互相打架

代码事实：

- Cogent [`webview-policy.ts:25`](../../src/electron/main/webview-policy.ts#L25)：`app.on('web-contents-created')` → 对每个 contents 挂 `will-attach-webview`；若 `!isTrustedContents(contents, ['main','embedded'])` 直接 `event.preventDefault()`；
- IM3 `electron/main/features/windows/main-window.js:117`：`app.on('web-contents-created')` → 对每个 contents `registerDownloadPopupHost(webContents)` 并 `setWindowOpenHandler(...)`。

同进程后果：

- Cogent 的钩子会把 **IM3 自己的 webview** 全部拦掉（IM3 contents 不在 Cogent 的 trusted 注册表里）；
- IM3 的钩子会给 **Cogent 的 view/webview** 覆盖 `setWindowOpenHandler`，把 Cogent 的弹窗路由到 IM3 tab；
- 两边都在 `app.ready` 前/后按各自假设装配，顺序不可控。

结论：S2 的 HostKernel 必须把 **全局钩子仲裁** 列为一等合同，而不是“各插件自己挂”：

1. 只允许宿主注册一份 `web-contents-created` / `will-attach-webview` / `setWindowOpenHandler` 路由；
2. 按 `owner`（`primaryContents`、pluginId、partition）分发给对应插件策略；
3. Cogent 的 `hardenWebviewAttachment()` 增加 owner 前置判断：非 Cogent contents 直接 `return`，**不能 `preventDefault`**；
4. IM3 的全局钩子跳过插件归属的 contents。

### 4.8.1 IM3 自身的 `BrowserView` 遗留

`web-kiosk.js:270` 仍使用 `BrowserView`（Electron 40 可用但已弃用）挂入口/收起覆盖层；本次未启 `webKiosk`，未做行为验证。S2 迁移 View 时应一并把 `BrowserView` 改为 `WebContentsView`，避免未来 Electron 移除该 API。

### 4.9 `WebContentsView` 生命周期：关闭宿主窗不回收，显式 close 会清空引用

- 关闭承载窗后 view 仍存活（`owner = null`，URL 仍在），必须由 `ExitCoordinator` 显式 `webContents.close()`；
- `close()` 后 `view.webContents` 变成 `undefined`，旧 `webContents` 引用再调 `isDestroyed()` 会抛 `Object has been destroyed`；
- 清理代码要先保存 `const wc = view.webContents`，并用 `try/catch` 包住 `wc.isDestroyed()` / `view.webContents` 访问。

### 4.10 `@nut-tree/nut-js` 已下架，fresh install 必失败

- `@nut-tree/nut-js@3.1.2`、`@nut-tree/libnut@2.5.2` 在 npm registry 与 npmmirror **均 404**；原 lock 的 npmmirror tarball 也不存在；
- 本验证为安装 Electron 40 临时移出该依赖；代码 `electron/main/features/remote-control/mouse.js:15-24` 已 `try/catch` 降级，只影响远程键鼠注入；
- 可选替代：`@nut-tree-fork/nut-js@4.2.6`（npm 存在，`@nut-tree-fork/libnut@4.2.6` 可下载）；
- 这是**供应链阻断**，与 Electron 40 无关，但会卡住任何 `npm ci`/CI/新机打包，S1 必须处理（vendor tarball 或换 fork）。

### 4.11 `runtime-registry` 的版本比较只比 major

`electron/main/core/plugins/runtime-registry.js:43-57`：`matchesVersionSpec` 把 `>=22.19` 解析成 `major >= 22`，因此 `22.18.0` / `22.0.0` 会误判为满足 `>=22.19`。S1 必须修成完整 semver 比较（或至少比较 major/minor）。

### 4.12 Cogent 插件路径 / 布局约束（S2 必须显式覆盖）

- [`app-paths.ts:31-35`](../../src/electron/main/app-paths.ts#L31)：打包态把 `host.js` / `mcp.js` / worker 解析到 `process.resourcesPath/app.asar.unpacked/out/main/`；插件化后 `process.resourcesPath` 是 IM3 的 resources，会指错；必须由 `runtime-assembly.ts` 注入插件根（或新增 `pluginRoot` 参数）；
- [`trusted.ts:31-35`](../../src/electron/main/ipc/trusted.ts#L31) 与 `document-protocol.ts` 用 `import.meta.dirname/../renderer`；插件必须保留 `out/main` + `out/preload` + `out/renderer` 的相对布局（不能拍平成 `plugins/cogent/main.js` 单文件）；
- Cogent `out/main/index.js` 是 **ESM**（`package.json type: module`），IM3 主进程是 CJS；插件入口需 `await import()` 或由 Cogent 侧 bundle 成 CJS 并 polyfill `import.meta.dirname`；
- `trusted.ts` 的 `appDocument()` 会随布局变成 `plugins/cogent/out/renderer/index.html`，需确认 `isAppDocument` 的 realpath 比较在插件目录下仍成立（建议 S2 加一条单测）。

---

## 5. 未验证项（需内网 / 真机 / 产品决策）

| 项 | 原因 | 建议的验收方式 |
| --- | --- | --- |
| 真实登录（账号/验证码/扫码） | `im.dreamdt.cn` 不可达 | 内网机器登录一次，确认登录页 `$.ajax` 到 `chatServer` 是否需要 `webSecurity:false`；若需要，只给登录窗加 |
| 远程 static 页渲染 / `window.native` 方法 | 同上 | 登录后逐页打开消息、通讯录、更多应用、tabs、panel，确认 Electron 40 下无白屏/样式崩 |
| 远程页是否直接调 `openDatabase` / `window.DB` | 同上 | 全局搜索 static 资源 + 运行时 hook；若有，准备 IndexedDB/SQLite 垫片 |
| 跨站文件 cookie（PDF 预览） | 同上 | 用真实部署验证：不带 cookie 的文件接口是否 500；确认 staticServer 与门户是否同站；必要时改主进程代理 |
| `automation` 端到端 | 需要真实聊天框与模型 | 在 Electron 40 下跑一次 `puppeteer-chat-invoke`，确认聊天框 trustedPaths/ownerPaths、CDP attach、截图/取消 |
| 截图选区交互 | 需要人工点击 | 点“截图”按钮，确认选区/标注/确认/取消/保存四条路径 |
| NSIS 安装器 / Linux | 本机只跑 `--dir` Win | `npm run pack` 出 NSIS、Linux deb/arm64；干净机安装 |
| DPI / zoom / 层级 / 拖拽 / 焦点 | 本机 1.25 缩放但未做交互 | 在真实主窗做内嵌 ↔ 独立窗迁移，检查缩放、层级、拖拽、焦点、快捷键 |
| GPU 性能 | 本机为远程桌面，baseline 的 `gpu_compositing` 已是 `disabled_software`，`--disable-gpu` 无法对照 | 在有 GPU 的机器上对比 Cogent 动画/PDF/Diff/虚拟列表；再决定是否保留全局 `disable-gpu*` |

---

## 6. 对 v2 方案的具体修订建议

1. **§4.1 进程级开关表**：把 `disable-web-security` 的处置从“收敛到特定 Session/Partition”改为“**删除全局开关 + 仅对以 http(s) 加载且需跨源的窗口/webview 设 per-WebContents `webSecurity:false`**”（file:// 登录页/主壳实测默认放行）；补 `ignore-certificate-errors` → per-session `setCertificateVerifyProc`（实测有效）；标注 `SameSiteByDefaultCookies` / `CookiesWithoutSameSiteMustBeSecure` **无效果**、`bypassCSP` **无效果**；补 origin 级 `--unsafely-treat-insecure-origin-as-secure` 替代全局 `http secure`。
2. **§2.1 / §3 HostKernel**：新增“**全局 Electron 钩子仲裁**”合同：`web-contents-created`、`will-attach-webview`、`setWindowOpenHandler`、`registerSchemesAsPrivileged` 只能由宿主统一注册并按 owner 路由；Cogent `hardenWebviewAttachment()` 必须先判断 owner，非 Cogent contents 直接 `return`。
3. **§5.2 Cogent 适配点**：新增“内层 `<webview>` 必须显式 `partition`，且 partition 加插件命名空间”；把 `getOwnerBrowserWindow()` 的适配描述改为“**owner 是宿主壳、`getType()` 仍是 `window`、`getAllWindows()` 不含 view**”，不要写成返回 `null`。
4. **§5.2 路径**：明确插件布局必须是 `plugins/cogent/out/{main,preload,renderer}` 相对保留；`app-paths.ts` 的 `process.resourcesPath/app.asar.unpacked/out/main` 必须由 `runtime-assembly.ts` 覆盖为插件根；ESM main 用 `await import()` 加载。
5. **S1 门禁**：把“`@nut-tree/nut-js` 供应链处理”“`runtime-registry` semver 修复”“per-window webSecurity 收敛”“内层 webview partition 显式化”列为 S1 必过项；把真实登录/远程页/PDF cookie/automation/截图选区列为 S1/S3 内网验收清单。
6. **S1 打包**：`electron-builder@23.5.1` 已能为 Electron 40 产出 `--dir` 包；升级 26 仍可做，但需补 NSIS/Linux 与自定义 `pack/build` 的联动验证。
7. **DreamBot**：维持“不承接”决定；只保留删除 `agent-service.js` / `dreambot-plugin-bridge.js` 时清掉 `app.exit()` 旁路这一条退出链清理。

---

## 7. 复现与产物

```powershell
# 1) 安装（注意：nut-js 已下架，本分支临时移出）
cd D:\Desktop\im3-plugin
npm install
npm run build:electron
node ./electron/scripts/publish-dev.js

# 2) 真实主进程 + 登录页（隔离 userData，CDP 9323）
$env:ELECTRON_RUN_AS_NODE = ""
node tmp/e40-probe/probe-login.js

# 3) WebContentsView 迁移 / 身份 / 嵌套 webview / session
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-view.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-view2.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-view3.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-enum.js

# 4) 进程级开关矩阵
$env:PROBE_MODE="baseline"; ./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-switches.js
$env:PROBE_MODE="im3";      ./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-switches.js
$env:PROBE_MODE="baseline"; ./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-cookie2.js
$env:PROBE_MODE="im3";      ./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-cookie2.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-scope.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-global-websecurity.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-scheme2.js

# 5) CDP / 截图 / Cogent renderer
node tmp/e40-probe/probe-cdp.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-capture.js
./node_modules/electron/dist/electron.exe tmp/e40-probe/probe-cogent.js
```

产物：

- 登录页截图：`tmp/e40-probe/shots/login-*.png`
- Cogent renderer 内嵌/弹出截图：`tmp/e40-probe/shots/cogent-*.png`（停在“初始化引擎”遮罩，因未加载 Cogent main）
- 启动日志：`tmp/e40-probe/logs/boot-*.log`
- 打包产物：`tmp/e40-probe/builder-out/win-unpacked/`

---

## 8. 下一步建议

1. **先确认范围**：S1 运行时核心已通过；是否按本报告修订 v2 方案（尤其是 §4.1/§4.8/§5.2 三条红线），确认后再进入 S2。
2. **S1 补完（不阻塞 S2 启动，但必须在 S3 前完成）**：内网真实登录/远程页/PDF cookie/automation/截图选区/NSIS/Linux；`nut-js` 供应链处理；`runtime-registry` semver 修复。
3. **S2 优先做“钩子仲裁”与“安全收敛”**：HostKernel 的 owner 路由、Cogent `webview-policy` 的 owner 前置判断、IM3 全局钩子跳过插件 contents；这两项不做，双 Main 同进程必出问题。
4. **S2 再做 Cogent `plugin-entry` 与路径装配**：`runtime-assembly.ts` 注入插件根、ESM `await import()`、`primaryContents` 注册表、显式 partition 与 `out/{main,preload,renderer}` 布局。
