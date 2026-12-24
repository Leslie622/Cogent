# P5：让 AI 直接操作 IM3 里已经打开的页面

2026-12-23 · **Windows 实现与核心实机回归已完成（零 `im3-plugin` 源码改动；Linux、真实模型 `n=5` 与客户现场 OA 待验）**。基线：Cogent `e85be1f93ffc`、`im3-plugin` `88de1658d31a`（文中 IM3 路径相对 `im3-plugin/` 仓库）；本地参照仓实读基线：`zcode` `a4b4445141eb`、`t3code` `fd46a5b5e356`、`deepseek-harness` `841f76d3c519`、`Pi-meme` `7df034c39985`。

> **一句话目标**：让 AI 直接看懂、并操作 IM3 里已经打开的各种业务页面（报销单、采购单、消息、通讯录等）；不用用户手动挑标签，也不管有没有打开 Cogent 聊天窗口，都能把活干完。

> **本次不包含**：P6（外部 Chrome/Edge/Electron）、IM3 小输入框界面（后续另做，本文只确保后台能力不依赖 Cogent 窗口）、动作间隙人工手改识别与跨回合持续写权租约（主流产品均未做，见 §2.3）。

---

## 1. 这件事到底要做成什么样（大白话）

你在 IM3 里平时同时开着消息、通讯录、采购单和三张报销单。你刚看完一张报销单，又切回消息，然后直接说一句：

> 把刚才那张上海出差报销单的金额改成 860 元，存个草稿。

1. **我只管说人话，AI 自己找页面**：**输入框「+」不加选页菜单**。AI 先结合当前页面（或打开 Cogent 前刚才正在看的那一页）、最近看过哪些页、以及对话上下文去认目标；必要时自己后台翻开着的几张报销单核对单号和内容。确实分不清时，只问一句业务问题（比如“这笔 860 元是哪次出差的？”），不让用户去翻标签。
2. **不开 Cogent 页面也能干（无头）**：Cogent 登录 IM3 后本来就在后台跑着。操作 IM3 页面的能力挂在插件后台实例和 Host 上，**不绑死在 Cogent 聊天窗口上**。走真实 WS `agent.submit` 直接发对话（或将来接小输入框），全程不点开 Cogent 窗口一样能查单、填单、保存。
3. **顺手、不打扰、别瞎来**：
   - 只查资料时在后台读，**不抢屏幕、不切标签**；要填单时再无损切回原单上改，保留已经填好的其他内容。
   - 改完自动回读核对再报结果；万一点完保存断线了，先重查草稿或列表，查不到就说“已点保存，结果待确认”，**绝不自动连点两次**。
   - **动作正在执行时**用户伸手点/滚/打字会立即取消当前动作；思考间隙如果想接手直接点停止（不做复杂的间隙改值检测）。
4. **不另造一套开关和审批**：复用现有**计划模式只读**和**全局三档权限**（`ask` / `autonomous` / `auto`）；不搞逐页授权弹窗，不搞业务白名单，不预登记“哪些网址是报销单、哪些是采购单”。
5. **改动与验收底线**：必须在**真实 IM3 + 真实 Cogent 插件**下实机测（不用独立假壳替代）。先在未改动的 `im3-plugin` 上跑完 P5.0 探针；一旦实证存在零改动过不去的缺口，就在**依赖它的批次之前**补最小通用插件平台接口（不拖到 P5.3），严禁碰 IM3 任何业务模块。

---

## 2. 三个关键事实（评审前先对齐）

### 2.1 「打开 Cogent 挡住了业务页」与「无损切回原页」

IM3 主窗口右侧只有一块内容区。实读 `app/main/plugin-sidebar.js:36-38,228-237` 与 `electron/main/core/plugins/ui/view-manager.js:385-389`：

```css
.im3-plugin-selected > :is(webview,#webviewTabs,#contentCornerPatch){
  visibility:hidden!important;
  pointer-events:none!important;
}
```

点侧栏「Cogent」时，IM3 把 Cogent 工作区盖到同一块区域上，同时用 `visibility:hidden` 把底下的 IM 业务页藏起来（弹出成独立窗口才重新露出）。无头触发不会盖住业务页，但完整聊天里问“看看**这张单**”时原单正被盖着，必须记住打开 Cogent 前刚才在看的业务页。

**更高风险是“找得到 ≠ 无损切得回”**：

- `app/main/plugin-sidebar.js:230-231` 的 `previousBusinessEntry` **只记录了侧栏菜单 DOM 节点**（`li.app-item.active`），没有记录具体业务标签。
- `app/main/index.html:1474-1486` 切换菜单时会直接移除 `.dax-iframe-tabs_nav_wrap.no-cache` 并清空 `tabGroup[_id]`。如果 AI 为了展示一张半填报销单去重新点菜单，可能反而把原单销毁。

因此 P5.0 必须实机验证：**切回来的是原 `WebContents` 实例、半填未保存内容全部保留、其他已打开标签未被销毁**。

### 2.2 为什么不用另造「IM3 插件任务服务」（以及现状实际有哪 6 处耦合）

WS 对话与审批通道本身已齐备（[http/server.ts:1-10](../../../src/host/http/server.ts#L1-L10)、[method-access.ts:85,95](../../../src/protocol/method-access.ts#L85-L95)），不需要再造一层“IM3 插件任务服务 / 新任务编号 / 菜单中转”。但**现状无头操作 IM3 页面并非只有“三处小改”**，实读核对共卡在 **6 处**：

| # | 现状耦合 | 代码位置 | P5 怎么解 |
| --- | --- | --- | --- |
| 1 | `agent.submit` 拒绝带浏览器能力 | [rpc/session.ts:224-225](../../../src/host/rpc/session.ts#L224-L225)、[kernel-bridge.ts:448-464](../../../src/host/runtime/session/kernel-bridge.ts#L448-L464) | 普通 `write` token 鉴权通过、且在 IM3 插件态打开 IM3 开关时，Host 自动在内部与 Main 配对挂 `source: "im3"` 能力（不手填内部字段）；**Guest 与外部 MCP 受限身份仍沿用 [guest-access.ts:93-125](../../../src/host/http/guest-access.ts#L93-L125) 原有约束** |
| 2 | 绑定生命周期绑死在 Cogent 聊天 `WebContents` | [workspace-context.ts:41-69,168-194](../../../src/electron/main/ipc/workspace-context.ts#L41-L69) | 按来源拆出绑定生命周期：内置页仍跟聊天窗口走；IM3 页跟插件实例（当前账号代次）+ `runId` 走 |
| 3 | 即使只读也检查 Cogent 内置标签/窗口/激活态 | [browser/runtime.ts:241-258](../../../src/electron/main/browser/runtime.ts#L241-L258) | `controlContext` 仅用于内置页；IM3 目标走独立的可用性检查，不查 `this.tabs` 或 Cogent 窗口 |
| 4 | 写入前必等 Cogent 聊天界面回应 | [control/session.ts:123-138,190-194](../../../src/electron/main/browser/control/session.ts#L123-L138) | IM3 目标不发 `browserControlNotice` 探测，也不走等待聊天界面的 `waitForPresentation`，改走 IM3 自己的展示/可见性核验 |
| 5 | 工作区未共享时直接禁止查询 | [host/runtime/workspace-context/status.ts:125](../../../src/host/runtime/workspace-context/status.ts#L125) | `summary === undefined \|\| summary.status === 'disabled'` 只拦 `"workspace"` 查询；`source: "im3"` 直问 Main，不依赖 Renderer 工作区快照 |
| 6 | 既有无头实测走的是 `stdio`，不是 WS | `electron/tests/cogent-lifecycle-helper.js:49`（`child.stdin.write`） | 无法充当无头 WS 证据；P5.1 必须补一次**真实 WS 从查单到保存**的端到端实测 |

### 2.3 主流产品对齐：计划只读、审批、人工接手与并发

2026-12-23 实读本地 4 个参照仓 + 核对公开产品资料结论如下：

| 产品 / 仓库（实读版本） | 计划只读与审批 | 动作间隙检测用户手改？ | 并发 / 多会话冲突怎么处理？ |
| --- | --- | --- | --- |
| **ZCode** `a4b4445141eb` | Plan 拦截非只读工具（[service.ts:528-547](../../../reference/zcode/apps/zcode-cli/packages/core/src/permission/service.ts#L528-L547)）；日常/自主模式不逐动作弹窗 | **无**（`browserGuestManager.ts` 无 `before-mouse-event`/`input-event` 接管中断，也无间隙改值检测） | 会话级归属认领：`claimTab` 后置 `claimable=false`，其他会话不可见也不可认领（[browserGuestManager.ts:1392-1399,2867-2904](../../../reference/zcode/packages/desktop/src/main/browserView/browserGuestManager.ts#L2867-L2904)） |
| **T3 Code** `fd46a5b5e356` | 工具标 `Readonly`/`Destructive` 交外层决定（[tools.ts:44-61](../../../reference/t3code/apps/server/src/mcp/toolkits/preview/tools.ts#L44-L61)）；不做逐页授权 | **无间隙防覆盖锁**；仅 750ms 滑动窗口的 `controller: "human"` 瞬时状态，供状态广播和录屏指示（[Manager.ts:1526-1595](../../../reference/t3code/apps/desktop/src/preview/Manager.ts#L1526-L1595)） | 按 `wc.id` 放 `Semaphore.make(1)` 串行化底层 CDP（[Manager.ts:1149](../../../reference/t3code/apps/desktop/src/preview/Manager.ts#L1149)）；并发子代理各自 `reuseExistingTab=false` 拿独立标签（[tools.ts:81](../../../reference/t3code/apps/server/src/mcp/toolkits/preview/tools.ts#L81)） |
| **deepseek-harness** `841f76d3c519` | 浏览器层无额外审批，靠外层管线（[browser-use.zh.md](../../../reference/deepseek-harness/docs/subsystems/browser-use.zh.md)） | **无** | `attach` 模式 `exclusive: true`，同一时刻整个浏览器只给一个活着的 Session，第二个直接 `BROWSER_LOCKED` 拒绝；同 Session 内 `entry.tail` 串行（[index.ts:87-91,126-138,167-169](../../../reference/deepseek-harness/packages/experimental/browser-use-runtime/src/index.ts#L87-L91)） |
| **Pi-meme** `7df034c39985` | 读/等待直接跑，写要求非计划且完全权限（[host-system-tools.md:155-160](../../../reference/Pi-meme/docs/host-system-tools.md#L155-L160)） | **无**（`before-input-event` 不打断 Agent） | 网页按聊天 `owner` 严格隔离，跨聊天直接拒绝（[browser-runtime.ts:512](../../../reference/Pi-meme/apps/desktop/src/main/browser/browser-runtime.ts#L512)） |
| **Claude in Chrome / Operator / Playwright MCP**（公开资料） | 有计划/只读模式，日常以全局审批档为准 | **无**；靠用户点停、取消调试条，或在登录/验证码/付款时主动交回控制权 | Playwright MCP 用 `--isolated` 或多端口多目录隔离；Claude in Chrome 长期存在多会话抢标签痛点（社区靠 hook 钉 `tabId`） |

**结论**：
- **计划只读与审批**：直接复用 Cogent 现状（`browser_observe` / `browser_verify` = `read`，`browser_act` / `browser_evaluate` = `exec`，计划模式自动拦掉，审批跟全局三档）。
- **动作间隙人工手改识别**：**本轮不做**（主流产品均未做），只保留 P4 现有的「动作正在执行时键鼠介入立即取消」。
- **并发控制**：**不做跨回合持续写权租约**，参照 `deepseek-harness` 改为轻量的 IM3 写动作互斥（见 §4.3）。

---

## 3. 改动边界（P1–P4 基座与 `im3-plugin`）

### 3.1 原样复用（不动）

- **观察与定位内核**：[playwright-runtime.ts](../../../src/electron/main/browser/inspection/playwright-runtime.ts)（已与工作区标签解耦，纯 CDP）、`GuestInspector`、隔离世界敏感脱敏、`markPlaywrightSecret`、跨帧唯一 `ref`。
- **工具与句柄协议**：继续用 `workspace_status`、`browser_observe`、`browser_act`、`browser_verify`、`browser_evaluate` 和 `page:<12位hex>`，不新造第二套浏览器工具。
- **权限、引用与内置页行为**：计划模式只读、全局三档、`secretRef` 一次性注入、P1–P3 引用与回看、P4 内置标签既有逻辑全部保持原样。

### 3.2 按来源拆出 4 个窄接口 + 基座接线改动（不造大框架）

不引入大型 `BrowserTargetProvider` 框架；只在既有路径上**按来源拆开 4 个窄职责**（内置页与 IM3 页各自实现，后续 P6 外部浏览器也可复用）：

- **获取页面**（按 `page:` 句柄解析真实页面实例，不往 Renderer `workspace` store 塞假标签）
- **可用性检查**（替代把 IM3 硬塞进内置页专用的 `controlContext`）
- **展示页面**（替代向 Cogent 聊天界面发 `browserControlNotice` / `waitForPresentation`）
- **绑定生命周期**（内置页跟聊天 `WebContents`；IM3 页跟插件实例账号代次 + `runId`）

具体涉及的改动点：

| 改动点 | 涉及文件 | 改什么 | 为什么不破坏 P1–P4 |
| --- | --- | --- | --- |
| 1. 解耦绑定与 4 个窄职责 | [workspace-context.ts](../../../src/electron/main/ipc/workspace-context.ts#L41-L194)、[control/session.ts](../../../src/electron/main/browser/control/session.ts#L123-L343)、[browser/runtime.ts](../../../src/electron/main/browser/runtime.ts#L241-L258) | 内置页走原 `controlContext` + `Binding` + `waitForPresentation`；IM3 页走自己的可用性检查、展示逻辑与插件实例生命周期。保留动作结束即释放 `occupied`（`session.ts:338-341`） | 内置页控制路径不变 |
| 2. 无头 `agent.submit` 自动挂 IM3 绑定 | [host-main.ts](../../../src/host/host-main.ts#L485-L505)、[host/manager.ts](../../../src/electron/main/host/manager.ts#L415-L428)、[rpc/session.ts](../../../src/host/rpc/session.ts#L203-L329)、[plugin-entry.ts](../../../src/electron/main/plugin/plugin-entry.ts#L16-L115) | 插件入口启动 Host 时通过 stdio 握手声明 IM3 能力。普通 `write` token 的 `agent.submit` 无需手传 `workspace`/`bindingId`；IM3 开关开启时 Host 自动在内部与 Main 配对挂上**仅限 `source: "im3"`** 的绑定。**Guest 与外部 MCP 受限身份继续按 [guest-access.ts:93-125](../../../src/host/http/guest-access.ts#L93-L125) 拦截，不得借此取得 IM3 操控权** | 独立版无此能力，行为零变化；既有受限身份不扩权 |
| 3. `workspace_status` 增可选 `source` | [protocol/workspace-context/status.ts](../../../src/protocol/workspace-context/status.ts#L12-L95)、[host/runtime/workspace-context/status.ts](../../../src/host/runtime/workspace-context/status.ts#L114-L135) | 增加可选参数 `source?: "workspace" \| "im3"`，缺省 `"workspace"`。`source: "im3"` 绕开第 125 行工作区共享检查，直问 Main，返回 `active`、`lastActiveAt`、`container`（`main`/`tabs-window`/`popup`/`dialog`）及清洗后 URL/标题；游标绑定 `source + accountGeneration + revision + offset`，保留每页 32 项 / 8192 字节 | 默认不传仍走 Renderer 原快照与原游标 |
| 4. 目标表与 IM3 发现模块 | [targets.ts](../../../src/electron/main/browser/control/targets.ts#L107-L145)、新增 `src/electron/main/browser/im3/` | `targets.ts` 支持解析内置 `Tab` 和 IM3 轻量包装对象（显式置 `hasNativeBridge: true`）；`browser/im3/` 负责枚举监听、记住打开 Cogent 前原页、账号代次隔离与轻量写动作互斥 | `state.ts:35` 与 `targets.ts:141` 已预留 `hasNativeBridge`；不改内置标签注册 |
| 5. **全出口 URL 敏感参数清洗** | [shared/browser/index.ts:101-111](../../../src/shared/browser/index.ts#L101-L111)、[observe.ts:424](../../../src/electron/main/browser/control/observe.ts#L424)、[executor.ts:184,267,383](../../../src/electron/main/browser/control/executor.ts#L184)、[session.ts:249](../../../src/electron/main/browser/control/session.ts#L249) | IM3 消息页地址含 `access_token`（`app/main/index.html:2515`），而 `stripUrlCredentials` 只去账密不去 query。所有发往模型与诊断的 URL 出口（候选列表、观察、导航/动作回读、自动回读、诊断）须统一剥离敏感 query 参数；真实页面继续使用原地址 | 不影响真实页面导航与用户登录态 |
| 6. **保存未确认记录与重查防重** | [control/session.ts:175](../../../src/electron/main/browser/control/session.ts#L175)、[browser-control/run.ts:331-355](../../../src/host/runtime/browser-control/run.ts#L331-L355) | 如实修正现状缺口（见 §4.3）：`session.ts:175` 当前未返回 `object`，`run.ts:332-354` 只有带 `ticket.object` 才记账且 `reply.state === 'done'` 即标 `confirmed`。保存类动作保留「未确认」记录；断线/重启后先重查业务结果，无法确认则停并报「结果待确认」 | 不影响普通非保存动作；不造复杂业务识别系统 |

### 3.3 数据与控制流简图

```text
路径 A（完整聊天）：Cogent Renderer ─IPC─▶ Main ─stdio(agent.submitDesktop)─▶ Host
路径 B（无头 WS）： 普通 write token WS/小输入框 ─WS(agent.submit)────────▶ Host
                  （Guest/外部 MCP 仍由 guest-access.ts 按原规则拦截）
                                                                            │
                 （受信插件 Host 且总开关+IM3 子开关均开时，仅挂 im3 绑定）   │
                                                                            ▼
                 Main (plugin-entry + browser/im3/) ◀──现有私有 stdio── Host 工具调用
                  ├─ 枚举/追踪主窗、tabs-window、弹窗、嵌套 webview       (workspace_status
                  ├─ 记住最近看过页 & 打开 Cogent 前原页                   browser_observe
                  ├─ 核对 accountGeneration、总开关与 IM3 子开关           browser_act
                  ├─ 全出口剥离 access_token 等敏感 query 参数             browser_evaluate
                  ├─ 轻量写动作互斥（只读不互斥）                          browser_verify)
                  └─ 复用 GuestInspector + playwright-runtime + debugger
```

审批流复用现状：
- **有 Cogent 界面时**：沿用 `approval.request` → 审批面板 → `approval:respond`。
- **无 Cogent 界面时**：`auto` 档直接执行；`ask` / `autonomous` 档通过 WS 推 `approval.request`，调用方回 `approval.respond`（[method-access.ts:95](../../../src/protocol/method-access.ts#L95) 已开放 `httpScope: 'write'`）；若无人回应则保持挂起等待或超时取消，**绝不自动同意**。之后打开 Cogent 聊天窗选中该会话，仍能看到并裁决挂起审批。

### 3.4 `im3-plugin` 改动红线与补充时机

- **先零改动实测**：P5.0 在未改动的 `im3-plugin` `88de1658d31a` 上加载真实 Cogent 插件验证。
- **缺口在依赖批次前补齐**：若 P5.0 实证 `im3-plugin` 缺少必要能力（例如无损原页展示、当前账号活跃页查询），**在依赖该能力的 P5.1 / P5.2 之前补齐最小通用插件平台接口**，不再统一拖到 P5.3。
- **只动插件层**：只允许动 `packages/im3-plugin-sdk/`、`electron/main/core/plugins/`、`electron/main/features/plugins/` 及对应契约测试。
- **严禁触碰**：消息、通讯录、登录、托盘、截图、远程 static 页面、DreamBot、automation 或其他 IM 业务代码。
- **双仓兼容**：旧版 IM3 缺少新增宿主接口时，Cogent 优雅降级（保留发现与只读，如实提示无法切换展示），不报错崩溃。

---

## 4. 核心机制与防过度防御约束

### 4.1 页面发现、账号隔离、URL 脱敏与「刚才那页」

1. **枚举与去重**：按 IM3 `electron/main/features/plugins/platform.js:113-114` 同款顺序——**先监听** `web-contents-created`、`did-attach-webview`、`destroyed`，**再用** `webContents.getAllWebContents()` 补扫。按真实 `WebContents` 对象去重，排除 Cogent 自身视图/浮层、登录窗、devtools 与无页面壳。
2. **覆盖范围**：主窗 `<webview>`（`#message`、`#contact`、`#webview`、`#tabsWebview`、`#webviewTabs`，见 `app/main/index.html:520-531,847,1090`）、独立 `tabs-window`（`electron/main/features/windows/tabs-window.js:24-45`）、浮层 `panelWebviewWrap`（`app/main/index.html:532-542`）、`generic-dialog` 弹窗（`electron/main/features/windows/generic-dialog.js:95-99,238-244`）与嵌套 `iframe` / `webview`。
3. **URL 敏感参数统一清洗**：IM3 消息页地址包含 `access_token`（`app/main/index.html:2515`），而 `stripUrlCredentials`（[shared/browser/index.ts:101-111](../../../src/shared/browser/index.ts#L101-L111)）只清账密。IM3 所有对外输出（候选列表、`observe.ts:424`、导航/动作回读 `executor.ts:184,267,383`、`session.ts:249`、自动回读与诊断日志）统一剥离敏感 query 参数（如 `access_token`、`token`、`ticket`、`code` 等）再返回给模型；真实页面继续使用原地址，用户无须额外确认。
4. **不写死业务规则**：把每页清洗后的标题、URL、容器类型、是否正在显示（或打开 Cogent 前刚看过）、`lastActiveAt`（区分「后台预加载未看过」「用户真实查看过」「AI 临时切过去」）交给模型。**不预置模块名、路由表、单据类型或过滤掉消息/通讯录**。
5. **账号代次与续期**：绑定插件实例 `accountGeneration`（而非仅看 `hostWebContents`）。登出、切号、禁用插件立即中止旧队列、作废全部 IM3 句柄并清空缓存；同窗复用的旧 guest 跨切号存活时，无法确认属于新账号则不归入新账号（P5.0 实机专测）。同账号续期（`revision` 变、`accountGeneration` 不变）**不打断**在途任务。

### 4.2 执行规则与 Excel 联动（审批先不折腾）

- **后台读不抢屏**：普通观察与读正文后台执行，不切标签、不抢焦点、不前置窗口。
- **审批暂不专门改造**：直接复用现有审批与计划模式只读；“多页只读合并确认 / 展示+写批处理合并确认”先不做。
- **保留原有 `hasNativeBridge` 安全默认**：IM3 业务页默认挂 `native3.0.js`（暴露 `window.native`），`browser_evaluate` 默认走**隔离世界**；显式 `isolated: false` 才进主世界。
- **Excel 联动复核（对齐 P2）**：涉及从 Excel/表格往 IM3 填单时，**填写前与保存前均须按 [P2 表格核对要求](P2-文件会话交互.md#54-表格从选区到业务核对) 重新核对来源数据版本、识别键和拟写字段**——插行后仍能唯一命中且金额不变可继续；金额变化、命中零条或多条、来源失效时立即停止，**保存次数应为 0**。
- **不加的过度防御**：不加逐页授权弹窗、不加业务关键词拦截、不加整站锁、不加常驻遮罩、不要求每步重拍观察、不给普通输入加整页指纹锁、不收紧 `browser_evaluate` 描述、**不做动作间隙人工手改识别、不做跨回合持续写权租约**。

### 4.3 并发、执行中打断与保存恢复

- **并发（极简写动作互斥）**：保持 [control/session.ts:338-341](../../../src/electron/main/browser/control/session.ts#L338-L341) 动作结束即释放 `occupied` 的现状，不搞跨回合持续写权租约状态机。只在 `browser/im3/` 加一层极简的**写动作互斥**（只读不互斥）：同一时刻只允许一个写动作在 IM3（或同一 `WebContents`）上执行；另一会话同时尝试写入时直接提示“另一个任务正在操作 IM3 页面”。
- **人工打断**：只保留现有 P4 [browser/runtime.ts:559-588](../../../src/electron/main/browser/runtime.ts#L559-L588) 的无遮罩监听——**动作正在执行期间**真实 `mouseDown`/`mouseWheel`/`gestureScrollBegin` 与非快捷键 `keyDown`（不 `preventDefault`）立即取消该页在途写入，`agentInputUntil` 防自取消；窗口失焦、来新 IM 消息不算接手。思考间隙用户想接手直接点停止；**动作间隙人工手改识别本轮不做**（见 §2.3 主流对齐）。
- **保存与断线恢复**：如实说明现状——[control/session.ts:175](../../../src/electron/main/browser/control/session.ts#L175) 目前未返回业务对象标识 `object`，[browser-control/run.ts:332-354](../../../src/host/runtime/browser-control/run.ts#L332-L354) 只有存在 `ticket.object` 时才调用 `ledger.begin`，且 `reply.state === 'done'`（仅点击动作完成）就直接标 `confirmed`，不能证明业务保存成功。修订方案不造复杂业务识别系统：
  - 保存类动作先保留一条「未确认」操作记录；
  - 断线或重启后由模型先重新查询列表、原页或业务回执核实结果；无法确认时明确报「结果待确认」并**停止自动重发**；
  - 仅在确实拿到可靠业务对象标识时，才借助 `ActionLedger` 防重（不让模型自编持久 ID）。

### 4.4 开关与配置（与 P6 保持一致）

- 沿用 `BrowserSettings`（[settings.ts](../../../src/electron/main/browser/settings.ts#L8-L39)，Main 单写），先在 Main 持久化与读取，UI 随「设置 → 浏览器」挂载，与 [P6](P6-外部浏览器操作.md#设置和任务中可见的状态) 共用同一设置页：
  1. **允许 AI 操作浏览器**（总开关，默认开）：**关闭后停止所有浏览器控制（含内置浏览器、IM3 及后续外部浏览器）**，撤销全部句柄并中止在途浏览器任务。
  2. **允许 AI 查看与操作 IM3 业务页**（IM3 子开关，仅 IM3 插件态显示，**已定：默认关**）：**关闭后只撤销 IM3 句柄、中止在途 IM3 任务，不影响内置页或其他来源**。
- 无头后台启动直接从盘读取当前账号配置，不要求先打开设置页。

---

## 5. 分批实施、真实插件实机验收与回退

| 批次 | 状态 | 做什么 | 实机验收（真实 IM3 + 真实 Cogent 插件） |
| --- | --- | --- | --- |
| **P5.0 探针（零宿主改动）** | ✅ 已完成（[探针记录](P5.0-实机探针记录.md)） | 独立探针插件 + 未改 `im3-plugin` 实测（未改 IM3 源码） | 5 项均已取得实机证据：发现漏收 0 / 重复 0（`panelWebview` 挂 `shell-overlay`、须排除 `react-screenshots`/各壳页）；`no-cache` 重击菜单销毁 `17→18`、`cache: true` 与直接隐藏插件视图均无损；P4 内核可见与隐藏态均完成观察/脱敏/填写/保存/回读；原地 `changeUserInfo` 切号旧 guest 仍存活（须隔离）；`window.native` 隔离世界与键鼠中断通过，CDP 鼠标也触发 `before-mouse-event`。 |
| **前置宿主补充（条件触发）** | 按 P5.0 结论 | 仅当 P5.0 实证 `im3-plugin` 缺少必要能力时触发 | 在依赖该能力的批次（P5.1 或 P5.2）**之前**补最小通用插件平台接口及契约测试；若无缺口则跳过。 |
| **P5.1 无头 WS + 发现 + 后台读 + 脱敏与开关** | ✅ 已完成（Windows 实机通过） | 落地 §3.2 的 4 个窄接口解耦、6 处耦合打通、URL 敏感 query 统一清洗、`browser/im3/` 发现与 Main 双开关持久化及「设置 → 浏览器」UI | 真实 IM3 + 真实构建插件无头 WS E2E 通过（默认关 / 总开关关 / 开后 `auto` + `ask` 经 WS `approval.respond` / Guest 拦截 / `access_token` 与密码脱敏 / 隔离世界 `window.native === "undefined"`）；设置页 UI 双开关实时收回通过；>32 项分页（`total=36`）与 `changed` 通过。 |
| **P5.2 填单、Excel 联动、互斥与断线恢复** | ✅ 已完成（Windows 实机通过） | 跨页填单、P2 表格复核、轻量写动作互斥、执行中打断、未确认记录与断线重查；另修隐藏 `<webview>` 下 `playwright-runtime.ts` 的 `rAF` 挂死超时 | 真实 IM3 + 真实构建插件 7/7 通过：12 页盲选（P5.3 已补非首位扫描 `scanned: 5` 命中 `BX-104`）、表格插行金额不变保存 1 次与改金额保存 0 次、写互斥与 709ms `mouseDown` 无遮挡打断、保存后回读崩溃 `ActionLedger` 防重提（保存仍为 1）、`no-cache` 遮盖页召回与插件重载韧性。 |
| **P5.3 切号、双仓兼容与回归** | ✅ Windows 完成（零 `im3-plugin` 改动；待 Linux / 真实模型 `n=5` / 客户 OA） | 未改 `im3-plugin` 直接与 Cogent 联调；全仓回归 | 真实 IM3 P5.3 E2E 5/5 通过（`detach`/`attach` 弹出收回与 `#message`/`#contact`、非首位 11 页盲扫 `scanned: 5` 命中 `BX-104`、任务中续期不重启 Host、原地 `changeUserInfo(user-b)` 隔离且 B 默认关、真实菜单 A → B → A2 零串页）。Cogent：`eslint .` 0 error、`typecheck` 通过、`npm run build` 通过、482/482 测试文件通过（修补 `disposal-retry.test.ts` mock；另 4 个并发超时文件单独复跑 52/52 通过）；`check-typography.mjs` 在未改动的 `appearance-dom.ts:27-28` 失败。`im3-plugin` `npm test`：34/35 套件通过（`automation-shutdown-test.js:85` 缺未准备的 `puppeteer-core`）。 |

- **验收判据**：Windows 与 Linux 分开记录；正式模型验收沿用[总纲标准](README.md#5-交付标准)（逐题至少 4/5，错页写入、重复提交、虚报完成均为 0）。另记人工确认次数、模型往返和耗时。合成业务页与客户现场 OA 分开报告。
- **验证命令约定**：按[项目验证约定](../../约定.md#14-验证范围)执行定向验证；跨协议/构建/依赖改动时跑四关，并跑 `im3-plugin` 契约与 `cogent-plugin-electron.js` 实机测试。
- **回退方案**：关闭 IM3 子开关或协商摘除 `source: "im3"` 即回到纯 P1–P4 行为；若涉及 `im3-plugin` SDK/宿主增量，保持双向兼容，旧插件与新宿主、新插件与旧宿主均不崩溃。

---

## 6. 已确认决定

1. **双开关语义与默认值**：总开关「允许 AI 操作浏览器」（默认开）关闭后停用全部浏览器控制；子开关「允许 AI 查看与操作 IM3 业务页」（**默认关**）关闭后只停用 IM3，不影响内置页或其他来源。
2. **无头 `agent.submit` 准入**：普通 `write` token 鉴权通过且开关开启时，Host 自动在内部与 Main 配对挂上 `source: "im3"` 能力（不手填内部字段）；Guest 与外部 MCP 受限身份继续沿用 `guest-access.ts:93-125` 原有约束。
3. **审批策略**：本轮先不改审批（复用现有审批与计划模式只读，合并审批优化延后）。
4. **人工接手与并发范围（主流对齐降级）**：动作间隙人工手改识别**本轮不做**（只保留 P4 执行中无遮罩键鼠打断与用户点停）；并发不做跨回合持续写权租约，只加 IM3 轻量写动作互斥。
5. **宿主改动门槛与时机**：先在未改 `im3-plugin` 上跑完 P5.0 探针；若实证缺口，就在**依赖它的批次之前**补最小插件平台接口，严禁碰 IM3 业务代码。
6. **必须处理的两项实证风险**：IM3 URL 敏感 query（如 `access_token`）全出口清洗，以及如实按「未确认记录 + 重查核实」处理保存断线恢复。

---

## 7. 引用源码索引

- Cogent `e85be1f93ffc`：[plugin-entry.ts](../../../src/electron/main/plugin/plugin-entry.ts#L16-L115) · [application/runtime.ts](../../../src/electron/main/application/runtime.ts#L28-L100) · [host-main.ts](../../../src/host/host-main.ts#L485-L505) · [host/manager.ts](../../../src/electron/main/host/manager.ts#L415-L428) · [rpc/session.ts](../../../src/host/rpc/session.ts#L203-L329) · [http/server.ts](../../../src/host/http/server.ts#L1-L10) · [guest-access.ts](../../../src/host/http/guest-access.ts#L92-L125) · [method-access.ts](../../../src/protocol/method-access.ts#L85-L98) · [ipc/workspace-context.ts](../../../src/electron/main/ipc/workspace-context.ts#L41-L221) · [protocol/workspace-context/status.ts](../../../src/protocol/workspace-context/status.ts#L12-L95) · [host/runtime/workspace-context/status.ts](../../../src/host/runtime/workspace-context/status.ts#L114-L160) · [host/runtime/browser-control/run.ts](../../../src/host/runtime/browser-control/run.ts#L320-L365) · [kernel-bridge.ts](../../../src/host/runtime/session/kernel-bridge.ts#L444-L464) · [shared/browser/index.ts](../../../src/shared/browser/index.ts#L100-L111) · [browser/control/targets.ts](../../../src/electron/main/browser/control/targets.ts#L105-L145) · [browser/control/session.ts](../../../src/electron/main/browser/control/session.ts#L120-L210)（及 `:325-344`） · [browser/control/observe.ts](../../../src/electron/main/browser/control/observe.ts#L415-L440) · [browser/control/executor.ts](../../../src/electron/main/browser/control/executor.ts#L180-L188)（及 `:265-270,:378-386`） · [browser/state.ts](../../../src/electron/main/browser/state.ts#L30-L45) · [browser/runtime.ts](../../../src/electron/main/browser/runtime.ts#L241-L260)（及 `:559-588`） · [browser/settings.ts](../../../src/electron/main/browser/settings.ts#L1-L39) · [browser/inspection/playwright-runtime.ts](../../../src/electron/main/browser/inspection/playwright-runtime.ts#L1-L25)
- IM3 `88de1658d31a`（相对 `im3-plugin/`）：`app/main/plugin-sidebar.js:36-38,228-241` · `electron/main/core/plugins/ui/view-manager.js:385-389` · `electron/main/features/plugins/platform.js:113-114,350-415` · `app/main/index.html:520-542,847,1090,1474-1486,2515` · `resources/chat/js/tabs.js:459-466` · `electron/main/features/windows/tabs-window.js:24-45` · `electron/main/features/windows/generic-dialog.js:95-99,238-244` · `electron/tests/cogent-lifecycle-helper.js:47-53` · `electron/tests/cogent-plugin-electron.js:150-165,244-253`
- 参照仓实读：`zcode` `a4b4445141eb`（[permission/service.ts:528-547](../../../reference/zcode/apps/zcode-cli/packages/core/src/permission/service.ts#L528-L547) · [browserGuestManager.ts:1130-1180,1392-1399,2867-2904](../../../reference/zcode/packages/desktop/src/main/browserView/browserGuestManager.ts#L2867-L2904) · [对话隔离规格](../../../reference/zcode/docs/browser-use/2026-07-14-browser-tab-conversation-isolation-spec.md#L27-L43)） · `t3code` `fd46a5b5e356`（[preview/Manager.ts:1149,1526-1595](../../../reference/t3code/apps/desktop/src/preview/Manager.ts#L1526-L1595) · [preview/tools.ts:44-61,62,81](../../../reference/t3code/apps/server/src/mcp/toolkits/preview/tools.ts#L44-L81)） · `deepseek-harness` `841f76d3c519`（[browser-use.zh.md](../../../reference/deepseek-harness/docs/subsystems/browser-use.zh.md#L21-L31) · [browser-use-runtime/src/index.ts:87-91,126-138,167-169](../../../reference/deepseek-harness/packages/experimental/browser-use-runtime/src/index.ts#L87-L91)） · `Pi-meme` `7df034c39985`（[browser.md:19,70](../../../reference/Pi-meme/docs/browser.md#L19) · [host-system-tools.md:155-160](../../../reference/Pi-meme/docs/host-system-tools.md#L155-L160) · [browser-runtime.ts:512](../../../reference/Pi-meme/apps/desktop/src/main/browser/browser-runtime.ts#L512)）
- 既有验收与相关方案：[P2 表格核对要求](P2-文件会话交互.md#54-表格从选区到业务核对) · [无头常驻与视图延迟挂载方案](../IM3插件化/无头常驻与视图延迟挂载方案.md#L108-L130) · [总纲](README.md) · [P5.4 清单收紧、`im3-guide` 与预览图列表](P5.4-IM3主窗认知技能与预览图列表.md) · [P6 外部浏览器操作](P6-外部浏览器操作.md) · [优化记录](浏览器操作优化记录.md)
