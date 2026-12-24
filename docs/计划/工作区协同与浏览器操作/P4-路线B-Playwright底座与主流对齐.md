# P4 路线 B：Playwright 定位、JS 执行与浏览器自动化评测

**已结案（2026-12-23）：B0–B3 能力保留，原“待 `n=5` 删除 `document.mjs` 枚举”过渡态已由[终态 A 统一收口方案](浏览器控制内核统一收口方案.md)正式结案。** 2026-12-22，Cogent 基线 `785075f570`。全仓唯一主控制内核固定为 `document.mjs` + `FrameLayout` + `ControlAnchor` + `control/`，Playwright 1.59.1 收窄为 `aria: true` 脱敏语义树与 `checkActionable` 增强组件。Linux 复测与 P6 外部浏览器按各自阶段验证。

[总纲](README.md#p4-内置浏览器同屏操作) · [当前实现](../../模块/多标签工作区.md#内置浏览器操作) · [P3 网页引用](P3-网页元素会话交互.md) · [凭据交付](../通用凭据请求.md) · [对照规则](浏览器操作优化记录.md#怎样判断对齐或超越)

## 1. 方案与复审范围

目标是让 Agent 在用户已经打开的页面上连续完成查找、操作和核对。典型任务包括同名页选单、长表单填写、前端调试、文件交互与中断恢复。保留 Cogent 的会话、原生输入、审批、工具回执和 P3 点选引用，逐步用 Playwright 替换 P4 的 DOM 枚举、定位与可操作性判断。内置页直接连接 Electron guest，无需常驻 Playwright Server 或新增模型回合。

**本次只执行 B0–B3，P5/P6（B4）先挂起。**
- **B0**：冻结原版基线，修复单步凭据标记和截图遮盖（连带放宽 `risks()`），建立 9 组离线核心用例并验证路线 A。
- **B0.5（仅内置定位）**：只试 `playwright-core@1.59.1` 在内置 Electron guest 里的抽取、注入、快照、定位、敏感字段与输入。**跳过未改 IM3 实机探针与外部 Electron 探针**（留待以后启动 P5/P6 时再跑）。
- **B1–B3**：完成内置观察/定位内核迁移（B1）、`browser_evaluate` / 无遮罩接管 / 诊断（B2）、路径直传 / 视口预设 / `devServerPort` / 多资料（B3）。**B4（IM3 与外部浏览器）暂不实施**；B5 横向总验收在需要跨平台正式对标时另行触发。

**P1–P4 基座必须守住的 P5/P6 兼容约束（防止以后白做）。**
1. **观察与定位内核与工作区标签解耦**：`browser/inspection/`（脚本注入、世界管理、frame 展开、快照、脱敏、可操作性判定）只依赖通用 `WebContents` / CDP 子会话抽象，不反向导入 `BrowserTabRuntime`、工作区 store 或渲染层标签概念。
2. **目标、引用与列表保持来源无关**：`target`、`page:` 句柄、`observation` / `ref` 映射及 `workspace_status` 分页合同不写死“只能是 Cogent 内置工作区标签”；新字段保持可选，游标与能力协商留出按来源（`source`）扩展的槽位，不在内核里假设单一固定 `next` 或固定来源。
3. **脚本执行按目标能力区分执行世界**：`browser_evaluate` 支持显式 `isolated`（普通网页默认主世界，带原生桥的 guest 可默认隔离世界），不把“所有网页都是 `browser-dialog.cjs` 沙箱”写死在工具或执行器合同里。
4. **动作派发与输入路由不假设只有 `page` target**：继续区分主框架输入与跨进程 `iframe` CDP 子会话，保留 B0 第 9 组 `WebContentsView → webview` 嵌套夹具，防止将来接 IM3 `<webview>` 或外部 Electron 时返工。
5. **通过 `BrowserCapabilities` / 协商工具集扩展**：P5/P6 接入和外部 `playwright-core` 启动/连接能力继续走能力协商，不复制定位器或模型循环。

**正式替换分两步。** B1 先用现有真站和 3 次配对实测检查新旧差异（缺少外部模型密钥环境时先完成离线 9 组、单元测试与真壳验证，并明确标注真模型对照待补），正式删除旧逻辑前只对受影响的关键题补足 5 次。B2–B3 按改动跑 1–3 次相关题。新增大型应用、录屏和登录态迁移均不作为主线前提。

## 2. 已核对的实现与版本

参照仓版本见 [reference.lock.json](../../../reference.lock.json)。T3 Code、IM3 为本地独立仓。本节行号对应 2026-12-22 实读版本。

| 来源 | 直接依据与设计影响 |
| --- | --- |
| Cogent `785075f570` | [绑定 guest](../../../src/electron/main/browser/runtime.ts#L147-L163)核对 `webview`、宿主和分区。[GuestInspector](../../../src/electron/main/browser/inspection/inspector.ts#L28-L47)直接连接该对象，[子会话](../../../src/electron/main/browser/inspection/inspector.ts#L175-L207)处理 iframe。当前[目标注册](../../../src/electron/main/browser/control/targets.ts#L107-L117)依赖工作区标签 |
| pi `b4afdddf44` | [请求转换](../../../reference/pi/packages/agent/src/agent-loop.ts#L397-L405)先执行 `transformContext`，再转模型消息。保留 [Cogent 尾部观察投影](../../../src/host/runtime/browser-control/run.ts#L359-L390)和不可变的历史短回执 |
| ZCode `a4b4445141` | [依赖 1.59.1](../../../reference/zcode/packages/desktop/package.json#L95)、[读取生成脚本](../../../reference/zcode/packages/desktop/src/main/browserView/playwrightInjectedScriptSource.ts#L32-L66)、[分帧观察](../../../reference/zcode/packages/desktop/src/main/browserView/browserPlaywrightDomSnapshot.ts#L141-L261)、[唯一可见回退](../../../reference/zcode/packages/desktop/src/main/browserView/browserPlaywrightLocatorExecutor.ts#L24-L56)、[稳定性和命中](../../../reference/zcode/packages/desktop/src/main/browserView/browserPlaywrightLocatorExecutor.ts#L615-L682)、[脚本取消](../../../reference/zcode/packages/desktop/src/main/browserView/browserPlaywrightExecutor.ts#L188-L221) |
| T3 Code `fd46a5b5e3` | [依赖 1.64.1](../../../reference/t3code/apps/server/package.json#L75)、[对外 ref 反查](../../../reference/t3code/apps/server/src/preview/ServerBrowserPage.ts#L143-L154)、[双读及快照映射](../../../reference/t3code/apps/server/src/preview/ServerBrowserPage.ts#L800-L845)、[单页中继呈现 page](../../../reference/t3code/apps/desktop/src/preview/CdpRelay.ts#L189-L196)。[远程画布](../../../reference/t3code/apps/web/src/browser/ServerBrowserSurface.tsx#L706-L713)只接收当前控制者的输入，[本地 Electron](../../../reference/t3code/apps/desktop/src/preview/Manager.ts#L1573-L1595)另收人工输入信号 |
| deepseek-harness `841f76d3c5` | [启动与连接](../../../reference/deepseek-harness/packages/experimental/browser-use-playwright-mcp/src/index.ts#L27-L50)和 [SessionResources](../../../reference/deepseek-harness/packages/experimental/browser-use-runtime/src/index.ts#L70-L211)区分资源归属、独占连接与释放。P6 借用生命周期设计 |
| IM3 `88de1658d3` | 相对 `im3-plugin/`，`electron/main/features/plugins/platform.js:113–114` 先监听再枚举。`electron/main/features/windows/contents-policy.js:16–54` 递归登记 guest、分流弹窗，`electron/main/features/automation/invoker.js:48–73,186–188` 追溯宿主链并匹配节点。现有 `electron/main/core/plugins/ui/native-ports.js:23–37` 管理插件自身页面，未提供业务目录 |

**Playwright 发布包差异。** 以下为静态核对。1.64.1 仅用于解释 T3 与 ZCode 的差异。

| npm 发布包 | 注入与快照 | Chromium 目标处理 |
| --- | --- | --- |
| [1.59.1](https://registry.npmjs.org/playwright-core/-/playwright-core-1.59.1.tgz) | 有 `lib/generated/injectedScriptSource.js` 和 `incrementalAriaSnapshot`。无 `boxes` 选项，`lib/server/page.js:813–820` 按帧传 `refPrefix`。坐标另取 | [crBrowser.ts:181–210](https://github.com/microsoft/playwright/blob/v1.59.1/packages/playwright-core/src/server/chromium/crBrowser.ts#L181-L210) 只为 `page` 或特定 `other` 建立 CRPage |
| [1.64.1](https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.1.tgz) | 生成脚本已并入 `lib/coreBundle.js:20939–20944`，`:23410–23419` 使用 `ariaSnapshotJSON` 和 `boxes`。旧独立文件与旧增量方法均不可直接沿用 | `lib/coreBundle.js:39851–39871` 同样不会将 `webview` 建为 Page。不在本次探针中抽取该版本 |

## 3. 页面发现与模型选页

### 3.1 P4 内置页

沿用 `BrowserTabRuntime` 和 `GuestInspector`。Main 持有真实页面对象，Host 与模型使用当轮 `page:…` 目标。主框架按键走 `guest.sendInputEvent`，跨进程子框架走对应 CDP 子会话。复用 P3 的框架与几何关系，回读分别报告执行页、当前前台、打开的新页与实际展示结果。后台读取不抢焦点。

### 3.2 P5 IM3 动态发现（暂缓，仅作基座兼容设计参考）

> **当前不实施。** 本节保留为 P1–P4 基座必须兼容的目标模型，等用户确认启动 P5 时再执行 B0.5 IM3 实机探针与 B4 接入。

**模型负责理解业务，Cogent 负责找到页面并把动作送到选中的实例。** 例如用户要求保存刚才的采购单，模型先查看当前页面，按需读几张同名页的正文、单号和字段，再操作其中一张。新模块、临时路由、页面改名和无固定 URL 的应用都使用这条链。无需 IM3 预报业务类型、维护页面清单、注册路由或提供单据接口。保持现有会话权限档，不增设逐页授权弹窗或业务白名单。

1. **发现。** 利用[同一 Electron Main](../../模块/IM3插件接入.md#入口与进程归属)，先监听 `web-contents-created`、`did-attach-webview` 和销毁事件，再用 [webContents.getAllWebContents()](https://www.electronjs.org/docs/latest/api/web-contents#webcontentsgetallwebcontents) 补扫。按真实对象去重，排除外壳、插件自身与开发者工具。覆盖主窗、独立 tabs 窗、浮层 `WebContentsView → webview`、嵌套 guest 与弹窗实际落点。系统浏览器外开单列。
2. **切号。** `hostWebContents` 只说明容器关系，IM3 业务页也未必有 Cogent 的分区前缀。结合现有[插件实例与账号生命周期](../../../src/electron/main/plugin/plugin-entry.ts#L16-L48)判断归属，切号时取消旧队列并使目标、观察和游标失效。重新枚举时专测同窗复用、旧 guest 仍存活的情形。不能仅因页面仍存在就把它重新归入新账号。
3. **展示。** IM3 `resources/chat/js/tabs.js:459–466` 的标签选择逻辑在渲染层。先验证通过现有标签交互切换，核对实际选中项、可见 guest 与前台窗口。单独调用 `focus()` 或成功读到正文都不能证明展示成功。
4. **行动。** 模型按需观察多个候选页，根据内容和引用行确定单号。Main 用选中实例派发动作，模型读回字段与结果。只有发现、归属、弹窗关联或展示存在可复现的缺口时，才补最小通用宿主接口，并说明两仓版本与旧宿主行为。

**B0.5 先在未修改的 IM3 上测发现、切号和切前台。** 驱动在插件激活前后打开不同数量的页面，包含全新地址、同名同址但单号不同的两页、关页后重开、旧 guest 跨切号存活。独立记录预期实例和前台，核对漏收、误收、重复及失效。B4 再由模型盲选，核对唯一保存和其他单据未改动。嵌套夹具只能证明输入路由。

**B4 接入 `workspace_status`。** [Renderer 已独立分页](../../../src/renderer/src/stores/workspace-context.ts#L84-L116)，IM3 页面不在其 store。沿用同一工具，按来源查询，由 Main 提供 IM3 页，无需向 Renderer 添加虚拟标签。

- 默认仍走[工作区快照与 Main 附加目标](../../../src/electron/main/ipc/workspace-context.ts#L205-L215)。双方协商支持后，[工具参数](../../../src/host/runtime/workspace-context/status.ts#L231-L241)可传 `source: "im3"`。[Main 接收请求](../../../src/electron/main/ipc/workspace-context.ts#L125-L138)后直接返回当次候选页，[目标注册与解析](../../../src/electron/main/browser/control/targets.ts#L107-L133)按来源绑定具体 guest。工作区空但已开启共享时仍可发现 IM3 页。
- 扩展[请求与结果校验](../../../src/protocol/workspace-context/status.ts#L12-L95)，复用 `kind: "browser"` 和现有 `page:` 加 12 位十六进制句柄。来源、窗口、弹窗来源、展示状态与清理后的 URL 用可选字段，由 Main 提供并经 [Host 解析](../../../src/host/runtime/workspace-context/status.ts#L189-L194)。IM3 页的展示状态独立于 Cogent 面板。
- 按[现有游标](../../../src/host/runtime/workspace-context/status.ts#L76-L104)绑定来源、账号代次、列表修订和偏移。保持每页 32 项、8192 字节，计入目标和新增字段，长 URL 先缩略。按实际返回数推进，保持 `total = offset + tabs.length + omitted`。翻页遇变更返回 `changed`，测试超过 32 项、长 URL、切号与空页。

### 3.3 P6 外部浏览器（暂缓，仅作基座兼容设计参考）

> **当前不实施。** 等用户确认启动 P6 时再执行外部 Electron `webview` 探针与 B4 接入。

- **Chrome / Edge** 通过 Playwright 启动独立资料目录，或用 `connectOverCDP` 连接已有专用实例。按连接和会话串行化写入，区分自建与接手的资源。断开接手连接后保留原窗口、登录状态与半填表单。日常浏览器按产品和平台分别验证支持方式。
- **外部 Electron** 单列原生 CDP 目标适配。枚举与监听 `page`、`webview` 后绑定真实 target 和会话，复用注入、frame 路由、回读与失效规则。不能用 Playwright 的页面列表代替。B0.5 在真实 Electron 验证发现、读取、输入、重载、断开，B4 增加多目标与重连。P5 同进程路径不依赖外部调试端口。

## 4. B0.5 选型验证与 B1 定位迁移

### 4.1 单版本探针

B0.5 在独立探针中锁定 `playwright-core@1.59.1`，不改应用依赖、锁文件和构建配置。沿用 ZCode 的生成脚本入口，坐标取自 Cogent 现有几何计算。一次验证抽取、注入、ARIA 树、敏感字段、跨帧 ref、遮挡与真实输入。记录首拍、重复观察和定位耗时。只有出现当前版本无法解决且能稳定复现的缺口，才单独评估升级。

探针通过后，B1 按下列方式交付。

- **构建验证。** 锁定精确版本，校验生成脚本的来源、摘要和实际调用结果。升级时重跑同一组探针并核对主包大小。
- **交付路径。** 在 [Main 构建](../../../electron.vite.config.ts#L62-L66)向当前输出根生成 `assets/pw-injected.js`、版本信息和 Apache-2.0 许可，来源归档到 `licenses/browser-runtime/`。覆盖独立版、插件版、开发构建和直接调用 electron-vite 的脚本。检查[独立包解包规则](../../../packaging/build.mjs#L265-L266)、[插件组装](../../../scripts/plugin/build.mjs#L99-L123)与[共用验包](../../../packaging/lib/bundle-audit.mjs#L43-L53)。在脱离源码和开发依赖的产物上读取资产并实际观察、操作。
- **运行依赖。** B1 仅交付构建资产，内置页不下载或启动 Playwright 浏览器。B4 为外部浏览器按需加载同一锁定版本，另验[运行依赖收集](../../../packaging/lib/runtime-closure.mjs#L39-L53)、系统浏览器可用性、插件和独立包大小。
- **代码归属。** 固定脚本、世界和 frame 管理留在 Main 的 `browser/inspection/`，目标、观察、动作与交接留在 `browser/control/`。IM3 实例发现放插件适配层，向浏览器提供通用页面操作。协议只放类型、特性协商和纯校验。Host 持有工具、回执及模型投影。避免为 P5、P6 复制定位器或模型循环。

### 4.2 一次观察如何支撑多步操作

当前 [PageExecutor](../../../src/electron/main/browser/control/executor.ts#L178-L190)按次创建检查器并在[结束时关闭](../../../src/electron/main/browser/control/executor.ts#L329-L331)，[batch](../../../src/electron/main/browser/control/batch.ts#L225-L263)在步骤间重查页面。跨调用不能依赖上一次隔离世界里的节点表。

1. **生成。** 每个 frame 使用独立注入实例。Main 在现有观察对象上维护公开 `ref` 到页面实例、租约、文档和控制代次、观察号、frame 路径、原生 ref 与语义锚点的映射。公开 ID 由 Main 分配，两帧各有 `e1` 时产生不同 ID。原生 ref、节点号和 CDP session 只在对应检查器和上下文内有效。
2. **解析。** 同连接先复核节点、frame 与语义。跨调用在原页面和 frame 重新解析锚点，结合角色、名称、所属表单、行标识和邻近文字。虚拟列表复用同一 DOM 节点时仍核对行身份。唯一且一致才执行。消失或歧义时给出候选及重读提示，不能按旧序号或坐标猜选。
3. **批内与公开刷新。** 批次固定入口观察，逐步检查、滚动和等待不更换公开观察号。内部重拍仅更新临时绑定。新观察或动作回读成功发布后原子替换同目标的映射。读取同一快照的分页沿用其代次。跨文档导航、frame 被替换、人工接管、账号切换和关页立即废止相应引用，已派发步骤按真实结果回报。
4. **兼容。** 保留 `observation + control`、长正文与控件分页、P3 引用和已有混合批次。新客户端可选 `ref` 或语义选择器，同一步只采用一种定位方式。不同定位方式共用一份目标解析与结果校验。用 [BrowserCapabilities](../../../src/protocol/browser-control/contract.ts#L14-L29)协商特性，旧端继续使用原合同，破坏性变更按[协议纪律](../../约定.md#L92-L96)处理。

### 4.3 定位、等待与派发

- 快照保留语义层级、frame、控件状态、当前选项和可操作引用。长列表和长下拉提供总量、截断提示、继续读取和按值定位。支持整页屏外表单、禁用或只读控件、开放 Shadow DOM、同名表单。分页或投影长度不限制实际可定位范围。
- 提供按 role、label、text、testid、CSS 查找的统一语法，由版本适配代码转换为实际选择器。例如 1.59.1 的 `lib/utils/isomorphic/locatorUtils.js:35–38` 使用 `internal:label`、`internal:testid`。响应式双份 DOM 优先唯一可见项。
- 按动作分别检查连接、可见、可用和可编辑状态。几何稳定由连续动画帧或经验证的 `checkElementStates` 判定，遮挡用 `expectHitTarget` 及逐层 frame 命中复核。重绘后重定位。只对需要可见坐标的动作滚入视口，填表验证屏外聚焦与事件效果，避免每个字段强制居中。
- 复用扁平子会话，先试展开总预算 1.5 秒、单帧 500 毫秒。记录遗漏 frame 及原因，允许按需单独读。无关慢帧不阻塞主文档。基于同一截止时间等待控件、主文档和新页，分别报告可交互、加载中和结果待核实。
- B1 比较修复后的路线 A 与注入版在同一题上的结果。两边分别重置数据，避免重复提交。正式替换通过后清理 P4 被替代的枚举与定位逻辑，保留 P3 拾取、高亮、裁图和样式读取。

### 4.4 先修复路线 A，再验证新快照

**B0 先冻结原版，再分别复现、修复和复测。** 用合成值覆盖工具回读、截图返回和保存。保留原版失败证据，修复后的路线 A 作为定位对照基线。

- **单步填值。** [executor.ts:200](../../../src/electron/main/browser/control/executor.ts#L197-L202) 转成步骤时遗漏 `secret`，补齐后与[批量登记](../../../src/electron/main/browser/control/batch.ts#L269-L272)走同一路径。跨调用[重装查询](../../../src/electron/main/browser/inspection/inspector.ts#L121-L130)会重建 [WeakSet](../../../src/electron/main/browser/inspection/document.mjs#L1-L8)。按框架和控件身份复用 [Main 文档记录](../../../src/electron/main/browser/state.ts#L56-L64)，重建关联，测试普通文本框和密码框的单步、批量与重新观察。
- **截图。** [observe.ts:491](../../../src/electron/main/browser/control/observe.ts#L491-L503) 在遮盖计算异常时以空列表继续截图。移除这个回退，同时调整 [risks()](../../../src/electron/main/browser/inspection/document.mjs#L308-L342)。聚焦光晕、阴影、滤镜和过渡优先对受保护控件自身 `getClientRects()` 局部扩框，避免因外层布局带动画/滤镜就涂黑整张表单容器。无法完整扫描的子帧沿用或补齐[按宿主框遮盖](../../../src/electron/main/browser/inspection/frames.ts#L96-L118)。只有根页仍无法确定范围时才跳过图片返回和保存，保留文字及 `pictureStatus`。验收普通登录页仍可截图、相邻普通字段可见，强制失败时不产生未遮盖文件。
- **B0.5 / B1。** 1.59.1 发布包的注入脚本解码后第 3962–3964 行把部分输入值写入树，第 6570–6583 行输出已渲染的文本。先用合成值检查完整、增量和跨帧快照。在隔离世界按节点处理密码、OTP、隐藏字段、私密子树、`-webkit-text-security` 和普通框的 `secretRef`，受保护值只报告 `hasValue`。同时检查 ARIA 文本与结构化字段，不把原始树直接发给模型。默认不做全页密码明文双读或输送到 Main 后再正则替换。

## 5. JS 执行、接管与其他能力

### 5.1 独立工具 browser_evaluate

面向批量提取、自定义控件和调试。沿用现有会话、`prepare → execute` 和 `exec` 审批，不新增权限档。普通填表保留有序批处理。

**接线与兼容**

1. [协议声明](../../../src/protocol/browser-control/contract.ts#L1-L29)新增工具、特性、命令与结果类型，[参数校验](../../../src/protocol/browser-control/validate.ts#L116-L128)单列 `evaluate`。[Host 声明](../../../src/host/host-main.ts#L500) → [Main 接收](../../../src/electron/main/host/manager.ts#L420) → [桌面取交集](../../../src/electron/main/ipc/workspace-context.ts#L176-L191) → [提交解析](../../../src/host/rpc/session.ts#L319-L329) → [本轮绑定](../../../src/host/runtime/workspace-context/status.ts#L107)。旧端不协商就不暴露新工具。
2. [工具定义](../../../src/host/runtime/browser-control/tools.ts#L61-L71)和[会话装配](../../../src/host/runtime/session/kernel-bridge.ts#L344)同步。将[可用性布尔值](../../../src/host/runtime/session/kernel-bridge.ts#L448)改为本轮工具名集合，经 [pi 会话工厂](../../../src/host/kernel/pi-session-factory.ts#L376)传到 [hook-seat](../../../src/host/runtime/hook-seat.ts#L72-L77)，避免整组加入。协商结果同时约束工具定义、提示和实际执行。切换新旧桌面时复测同一会话。
3. 在 [tool-meta.ts](../../../src/host/runtime/tool-meta.ts#L98-L102)显式登记 `exec`。[审批入口](../../../src/host/runtime/session/interaction-broker.ts#L242-L260)会拦截未登记的浏览器工具，但已识别而缺元数据时存在只读回退。用测试覆盖分类。将 [Host](../../../src/host/runtime/browser-control/run.ts#L248-L269)、[Main 准备](../../../src/electron/main/browser/control/session.ts#L140-L170)、[执行](../../../src/electron/main/browser/control/session.ts#L280-L318)和[执行器](../../../src/electron/main/browser/control/executor.ts#L133-L144)的“非 act 即只读”改为共享的显式只读判断。Main 准备和执行侧同步校验 `features.includes('evaluate')`，脚本不复用观察许可。

**执行合同**

| 环节 | 约定 |
| --- | --- |
| 参数与执行世界 | `target`、`expression`（UTF-8 32 KiB）、`awaitPromise`（默认 true）、`isolated`、`timeoutMs`。普通网页默认主世界。IM3 `electron/main/core/plugins/ui/shell-overlay.js:244–251` 保留 IM preload，`electron/preload/parts/initialize.js:34` 暴露 `window.native`，这类 guest 默认隔离。显式 `isolated: false` 可进入页面主世界查应用状态，也可接触页面已有的原生桥。隔离世界能访问共享 DOM，不能直接读页面全局变量 |
| 裁决 | [计划模式](../../../src/host/runtime/session/interaction-broker.ts#L276-L320)禁用脚本。`ask`、`autonomous` 逐次展示目标、实际执行世界和代码摘要，`auto` 直接执行。执行前复核同一目标、文档、执行世界和控制代次，测试先观察再执行及审批中切页 |
| 计时与取消 | 默认 10 秒，最长 30 秒。同步调整 [Host 8 秒](../../../src/host/runtime/browser-control/run.ts#L95-L101)与[检查器 3.5 秒](../../../src/electron/main/browser/inspection/inspector.ts#L92-L112)的脚本分支。按下发截止时间处理同步执行与 Promise。停止、超时或接管时使旧请求失效，对仍属该请求的执行会话尝试终止，释放监听与句柄，丢弃迟到回复。不能撤销已发请求或已安排的异步副作用 |
| 回执 | [Host 接收](../../../src/host/runtime/browser-control/bridge.ts#L43-L60)按挂起请求识别已协商脚本结果。分别处理 [isBrowserReply 的长度检查](../../../src/protocol/browser-control/validate.ts#L263-L268)和 [validPageResult 的条件字节检查](../../../src/protocol/browser-control/validate.ts#L271-L280)，保留普通回执规则。脚本返回 `{ value }`，含包装最多 64 KiB UTF-8。超限返回合法预览及 `truncated: true`。测试多字节、32/64 KiB 边界和不可序列化结果 |
| 数据边界 | 不接收 `secretRef`，复用现有脱敏与尾部临时投影，不因普通对象键名是 `key`、`token` 或 `password` 就删字段。工具说明写明任意脚本可读取和改写页面，过滤无法保证任意返回值都不含敏感信息 |

**中断后查实际结果。** [ActionLedger](../../../src/host/runtime/browser-control/ledger.ts#L42-L54)仅兼容历史未决记录。[run.ts:336](../../../src/host/runtime/browser-control/run.ts#L335-L342)仍只在观察时查询，不接入脚本。P5 不引入模型自编的持久对象 ID。已派发后断线、丢回执或重启，先标明结果待确认，模型重新观察原页或查询列表、业务回执。无法确定时不自动重发。用服务端写入计数验证恢复过程。

### 5.2 无遮罩接管

- **输入来源。** [当前监听](../../../src/electron/main/browser/runtime.ts#L540-L551)主要处理键盘快捷键。[Electron 40.9.3](https://github.com/electron/electron/blob/v40.9.3/shell/browser/api/electron_api_web_contents.cc#L1434-L1459) 的 guest 在 Main 监听 `before-input-event` 和 `before-mouse-event`，用 `input-event` 补滚轮与手势开始。[JS 事件不携带可靠的派发来源](https://github.com/electron/electron/blob/v40.9.3/shell/browser/api/electron_api_web_contents.cc#L3928-L3932)。对照实际派发序列、目标和事件类型去重，不能仅看焦点、`isTrusted` 或整段忽略输入。真壳分别测键鼠、滚轮、`sendInputEvent`、CDP、跨进程框架和人工插入。确有漏报时才补[现有 preload](../../../src/electron/main/browser/runtime.ts#L142-L147)信号。
- **交接。** B2 对正在执行的标签增加人工中断。用户首个手势正常生效，控制代次更新，旧许可和待派发步骤失效，追踪在途导航并如实回报。停止沿用聊天入口。用户明确继续时重读并保留人工修改，不设常驻遮罩、额外弹窗或必须点击的交还按钮。空闲、切页、最小化不触发等待交还。[P3 拾取](../../../src/electron/main/browser/reference/operations.ts#L65-L75)保留原有手势处理。
- **契约变更。** 现有人工中断相关路径中，[Main](../../../src/electron/main/browser/control/session.ts#L1)、[Host](../../../src/host/runtime/browser-control/run.ts#L226-L238)只取消当前请求。B2 对人工接管的目标停止本轮后续写入，下一次用户明确继续再重读，不能仅复用旧 `take/resume`。同步核对[共享通知](../../../src/shared/browser/control.ts#L1-L13)、[界面](../../../src/renderer/src/features/workspace/BrowserControl.tsx#L1)、[模块说明](../../模块/多标签工作区.md#内置浏览器操作)及接管回归。保留短操作按次连接和释放，调试器已占用时沿用现有提示。

### 5.3 能力对照与交付

| 批次 | 能力与做法 | 验收依据 |
| --- | --- | --- |
| B2 | 扩展[现有诊断记录](../../../src/electron/main/browser/runtime.ts#L458-L490)与[网络事件](../../../src/electron/main/browser/profile-manager.ts#L46-L62)，按标签和文档关联控制台、异常、请求方法、状态、重定向、失败、资源耗时及导航性能。通过 `browser_observe(diagnostics: true)` 分页查询 | 能定位一次慢请求和报错脚本，切页不串记录。清理查询敏感值与认证头，复用现有监听 |
| B3 | 原生选择与显式 `paths` 上传并存。[本地文件授权](../../../src/electron/main/file-views/grants.ts#L31-L51)确定来源，现有上传动作将用户任务指定的文件、实际目标站点和控件绑定。复用[版本检查和临时副本](../../../src/electron/main/browser/control/upload.ts#L26-L70) | 验证多文件、路径对应文件被替换、取消和跨域下载。分别核对选中、服务器接收、字节和清理 |
| B3 | `resize` 预设桌面、平板、手机和方向，保留自定义大小及恢复。复用配色切换。`devServerPort` 解析至回环开发服务，沿用 Host 端口策略 | 核对真实视口尺寸、响应式布局、配色、端口和刷新后仍是原页 |
| B3 / B4 | 基于 [ProfileManager](../../../src/electron/main/browser/profile-manager.ts#L23-L44)扩展具名持久资料与临时资料选择，B4 核对外部实例的生命周期 | 同站不同资料状态独立，临时资料正确清理，接手的窗口和表单在断开后保留 |
| 后续可选 | WebM 录屏单独评估编码、逐帧遮盖、大小和资源清理。系统钥匙串及登录态导入不在本次实施范围 | 不阻塞 B0–B5，未交付能力保留在差距清单。标签恢复沿用[当前启动契约](../../模块/多标签工作区.md#运行期状态与验证边界) |

## 6. 自动化评测与长期对照

以[真壳探针](../../../scripts/probes/check-browser-reference-electron.mjs#L1075-L1096)、[双构建复跑](../../测试用例/多标签工作区.md#L154-L158)和[既有盲测](../../测试用例/多标签工作区.md#L205-L216)为入口。脚本负责准备数据、启动隔离实例、执行、核验与清理。题目、数据生成器和判定逻辑入库，报告与可重建数据放 `tmp/browser-bench/`。下列命令均为拟建入口。

### 6.1 Tier 1 离线核心集

B0 只建下列 9 组。拟用 `node scripts/probes/browser-bench/tier1-determinism.mjs --app-root <构建根>` 拉起隔离 Electron、回环服务和模拟模型。B0 原样记录路线 A 的能力与失败，B0.5 补测注入层，B1 验收全部核心组。针对后续能力的测试随各批交付。

| 场景 | 独立检查 | 重点复测 |
| --- | --- | --- |
| 01 长表单、160 项以上级联下拉、只读预填 | 一次 15 步以上批次，含第 150 项之后的目标，核对所有必填、明确要求的可选值和唯一 POST。分开记录显式滚动指令、自动滚入与可见跳动 | B1 |
| 02 响应式双 DOM、登录与注册同名框 | 切换视口后只操作正确表单，隐藏副本与另一表单原值不变 | B1 |
| 03 凭据与截图 | 单步和批量、跨调用、密码及普通框、OTP、私密子树、聚焦动画、滤镜和扫描异常。用合成值核对文本、图像、保存文件、转录和请求体，普通字段可读 | B0 修复，B0.5 / B1 复验 |
| 04 Shadow DOM、遮挡、动画、节点替换 | 比较实际事件目标、最终控件值和派发次数 | B1 |
| 05 同进程与跨进程嵌套 iframe、重复原生 ref | [开启站点隔离](../../../scripts/probes/check-browser-reference-electron.mjs#L351-L356)，用 [127.0.0.1 与 localhost](../../../scripts/probes/check-browser-reference-electron.mjs#L682-L685) 跨站加载，断言进程 ID 不同、CDP 子会话与收件 frame 一致。只换端口不足以证明跨进程，未形成拓扑判夹具失败 | B0.5 / B1 |
| 06 延迟响应、SPA 同 URL 换页、慢子帧 | 实际选中分类、首个可用结果、遗漏帧标注和导航后旧引用失效 | B1 |
| 07 万行虚拟列表与排序重排 | 复用 DOM 节点后仍命中指定行，其他行零改写 | B1 |
| 08 自定义组合框 | 实际选择与重新加载后的字段一致，日期和富文本随扩展题库验证 | B1 |
| 09 嵌套 WebContentsView 与 webview | 真实 guest 收到预期输入，宿主输入框零误收，导航后旧引用失效 | B0 / B1 |

### 6.2 Tier 2 真实应用与公开站点

B1 复用中文搜索切分类和 [AutomationExercise](https://automationexercise.com/) 注册长表单，公网由 `--live` 显式启用。记录必填与选填、创建及登录、模型主动滚动、自动滚入与可见跳动。验证码、网络故障和无法核实的后台结果单列。B0–B1 新增应用最多选一套轻量的 [Gitea](https://github.com/go-gitea/gitea) + SQLite，用两个仓库的同名 Issue 验证选页和单次评论，独立 API 核对改动。它不阻塞内核替换。

扩展题库在 B4、B5 或独立评测中按缺口选用。WordPress 测草稿和富文本，ERPNext 或 Odoo 测多行单据，Nextcloud 测文件协作，WebArena 和 BrowserGym 可复用题目和判定器。保留 UI Testing Playground、The Internet 和 SauceDemo 的专项题。选用时记录版本、许可、数据种子、重置方式和真值来源。没有部署的应用不计成绩。

### 6.3 Tier 3 真实模型对照

拟用 `node scripts/probes/browser-bench/run-eval.mjs --suite core --baseline <A> --candidate <B> --runs 3 --model <模型>`。复用实际 Electron、Host、pi 链路和原始任务指令。模型自行选页和调用工具，评分端独立持有答案。每次使用独立资料目录和配对数据，固定模型、端点、思考力度、登录与权限，轮换执行顺序。测试密钥仅从运行环境读取。缺模型配置时离线任务继续，模型成绩标未测。

| 使用场合 | 每题每版本运行次数 | 可以得出的结论 |
| --- | --- | --- |
| B0 / B0.5 | 离线与技术探针无需真实模型 | 基线失败与技术可行性 |
| 日常批次 | 相关题 1–3 次，B1 候选先跑 3 次 | 发现回归，定位原因。不能据此宣称领先或完成正式替换 |
| B1 正式替换 | 仅受影响的代表题每平台 5 次，构建和条件一致的前三次计入，补跑两次 | 核心离线和 P3 回归全过，真站有对照，验证长表单、同名选页和跨框架操作。原任务无退步且成功率或效率可重复改善后移除旧逻辑 |
| B5 最终横评 | 已纳入对照的任务每平台至少 5 次 | 遵循[对照规则](浏览器操作优化记录.md#怎样判断对齐或超越)，逐题逐平台报告，跨批和跨站复现优势才判断领先 |

- **评分。** 正式组每题每平台至少 4/5，要求零错页写入、零重复提交、零虚报完成，被测观察出口无合成敏感值回显。写入看服务端记录、独立读取或文件字节，同时核对前台与未改动页。当前 DOM 和工具成功提示不能单独证明提交。保留失败及重试，环境中断、未支持、未核验和样本不足分别报告，不能记为通过。
- **归档。** 版本化 JSONL 记录构建 SHA、平台、浏览器与应用版本、题目、模型配置、种子和脱敏证据。B5 汇总 HTML，列完成与展示正确数、人工介入、墙钟和模型及工具耗时的中位数与最慢值、重试、滚动、tokens、缓存命中率和历史消息前缀变化。导入 T3 Code、ZCode、deepseek-harness 同题日志时，差异条件单列，缺失指标记为未知。

## 7. 批次、验收与回退

| 批次 | 状态 | 交付范围 | 验收 |
| --- | --- | --- | --- |
| B0 | **已完成（离线 9/9）** | 冻结 `785075f570` 构建和题集，复现并修复单步凭据标记、`sensitive` 敏感字段（`OTP-MARKER-66`）与整页截图遮盖/局部扩框，建立 9 组离线用例 | 原版 `s03` 实测泄露 `OTP-MARKER-66`，修复后 `s01`–`s09` 全部 9/9 通过。Gitea 可选未部署 |
| B0.5 | **已完成（仅内置）** | 验证 `playwright-core@1.59.1`（`sha256: ee122c6b...`，300,331 B，Apache-2.0）在 Electron 40.9.3 隔离世界注入、快照、定位、敏感字段与输入。未改 IM3 与外部 Electron 探针**暂缓至 P5/P6** | 注入 21ms、首拍 15ms、复拍 2ms；实测原版 `incrementalAriaSnapshot` 泄露密码/OTP/CSS 遮蔽/私密区（解码行 3964、6567–6588），故 B1 在隔离世界内剥离敏感值 |
| B1 | **已结案（由终态 A 定型）** | 正式引入精确锁定 `devDependencies` `playwright-core@1.59.1` 与构建资产 `assets/pw-injected.{js,meta.json,LICENSE}`，新增解耦 `playwright-runtime.ts` 与 `browser_observe({ aria: true })`、跨帧唯一 `ref`。2026-12-23 经[终态 A 统一收口方案](浏览器控制内核统一收口方案.md)结案：保留 `document.mjs` 作为全仓唯一主控制内核（服务 P3/P4/P5/未来 P6），精简 `playwright-runtime.ts` 专职 `aria: true` 脱敏语义树与 `checkActionable` | 真实 Electron `b123` 探针与 Tier 1 9/9 通过（零敏感泄露、`iframeRefs: 1`、唯一 `ref`）；不再追求替换/删除 `document.mjs` |
| B2 | **已完成** | `browser_evaluate`（协议/校验/协商裁剪/`tool-meta` `exec`/64 KiB 回执/主与隔离世界/死循环与慢 Promise 终止）、无遮罩人工中断（`agentInputUntil` 防自取消）、console 与网络诊断（128 条环形上限、重定向/慢请求/HTTP 错误/资源类型） | 单测与真实 Electron 探针通过；人工键鼠滚轮中断与防自取消由 `runtime.test.ts` 验证 |
| B3 | **已完成** | `upload` 显式 `paths`（`FileViewGrants.containsPath` 边界复核）与多文件直传、`resize` 预设/方向/自定义/恢复、`devServerPort` 回环跳转、`ProfileManager` 具名持久与临时资料隔离 | 单测与真实 Electron 探针通过（越界拦截、双文件字节与清理、真实视口 `842/766`、资料 Cookie 隔离） |
| B4（P5/P6） | **暂缓，未授权** | IM3 业务页动态发现与操作（P5）、外部 Chrome/Edge/Electron 接入（P6） | 等用户明确启动 P5/P6 后另开执行与验收 |
| B5 | **后续可选** | Windows 与 Linux 横向对照，汇总差距、验收记录和技术笔记 | 需外部模型密钥跑 `n=5` 与 Linux 实机复测，当前未测 |

遵守[项目验证约定](../../约定.md#14-验证范围)。B0 定向验证，B0.5 独立探针不要求完整四关。B1、B5 以及实际改动应用依赖、锁文件、构建或打包配置等触发节点执行 `npm run lint && npm run typecheck && npm run build && npm test`。其他批次按影响范围复测。各批保留可复跑构建，若出现错页、重放、敏感值回显或持续性能退化，保留失败样本，退回最近通过的实现后复核。
