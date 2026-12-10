# 对话内 HTML 可视化实施方案

> 日期：2026-12-10。状态：**用户已放行，实施中**（分支 `feat/html-render`，尚未完成）；同日按[审批意见](对话内HTML可视化实现-审批意见.md)并入七项条件，用户裁决与放行见 §11。
> 用户指定本次直接实读 T3 Code；对照范围为 T3 与 Cogent，不扩展到其他参照仓。
> 本文负责目标、方案、边界与验收；当前实现以[消息呈现](../模块/消息呈现.md)、[工具系统](../模块/工具系统.md)、[MCP Apps](../模块/MCPApps.md)为准。

## 1. 目标与首发范围

模型可以在正常对话中生成图表、流程说明、交互模拟器、数据报告和界面草图，经截图检查后直接显示。
用户无需启动服务器、复制代码或打开文件标签；页面融入正文列，能操作控件、切换明暗主题、放大查看，重启后仍能打开已发布版本。

采用 `html_preview` 与 `html_render` 两个宿主工具，沿用 pi 的公开工具扩展接口，不修改 pi 内核，不新增浏览器下载或依赖远程渲染服务。
这是跨 Host、Main、协议和 renderer 的完整功能，不以“已有 iframe”或代码量估计完成比例。

| 首发纳入 | 具体行为 |
| --- | --- |
| 生成与检查 | HTML 字符串或本地 HTML 文件；PNG 截图、尺寸、控制台、缺失资源与截图覆盖范围反馈 |
| 对话内展示 | 发布成功即显示独立可视化块，位于普通过程折叠之外；没有最终文字也有展示位置 |
| 页面能力 | 内联 CSS/JS、SVG、Canvas、表单控件、本地计算和交互；本地图片按权限读取后嵌入；随包钉版本图表库在发布时内联（§6.1） |
| 阅读体验 | 当前主题与用户字体、内容自适应高度、交互滚动协调、全屏、缩放、图片放大 |
| 保存与恢复 | 当次 HTML 和图片快照、历史回读、缺失/损坏反馈、查看成品源码、复制源码与另存 HTML |
| 主会话与子会话 | 同一工具实现与呈现链；子会话成果展示在自己的过程页，父会话不自动重复发布 |
| 生命周期 | 最终工具确认、转录提交、取消、超时、退出、删会话、查看租约和引用回收 |
| 平台 | Windows 与 Linux 的 Electron 产品路径；macOS 仅沿项目既有实验性开发边界 |

以下边界有明确依赖或成本，不随首发扩大：

| 不纳入 | 原因与已有替代 |
| --- | --- |
| 任意外部 CDN、远端图片、联网请求 | 首发要求离线可重现：隐藏预览器在网络层拒绝全部外部访问，对话内展示按 MCP Apps 同级隔离（§7.2）；开放联网需额外资源冻结、网络与授权合同。所需脚本以内联版本或随包图表库提供 |
| 任意相邻 CSS/JS 文件、npm/React 工程自动打包 | 这是工程构建与依赖闭包能力；现有普通 HTML 文件网页预览继续承担多文件项目查看。本工具消费可直接执行的自包含 HTML |
| 页面调用 Agent 工具、读取任意文件或写应用状态 | 需要工具授权与审计，不属于本地可视化交互；已有 MCP Apps 承担服务交互面板 |
| 页面运行状态跨实例/重启保存 | 保存的是初始页面字节；滑杆、表单与 Canvas 的当前状态不是快照内容，需要另定义状态版本和恢复协议 |
| 页面自动更新旧消息、自动弹出工作区标签 | 发布是追加一份快照，保持历史身份；修改后由模型再次发布，用户另存文件不自动变成 `report_outputs` 声明 |
| 无桌面壳的远端浏览器执行器 | 首发复用 Electron；无壳 Host 不声明这两个工具，不让调用永远等待不存在的 Main |

## 2. T3 固定版本实读与采纳

来源为 [pingdotgg/t3code](https://github.com/pingdotgg/t3code)，固定提交
[`33035c322f37549c4f52072fb6ba5a638b3c6549`](https://github.com/pingdotgg/t3code/tree/33035c322f37549c4f52072fb6ba5a638b3c6549)。
以下为 2026-12-10 源码实读，不是上游运行测试或对其他产品的推断。仓库为 MIT；实际移植代码时保留版权、许可并补项目归因清单。

| 主题 | 固定版本出处与事实 | Cogent 采纳或调整 |
| --- | --- | --- |
| 工具合同 | [`tools.ts:19–114`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/mcp/toolkits/html/tools.ts#L19)：内联 HTML 上限 512000 字符；两个工具接受 `html`/`path` | 保留双工具与小结果合同；文件输入按 Cogent cwd 与授权解析。T3 的 `height` 必填（`tools.ts:88–90`）、`path` 限绝对路径（`:23–25`）、远端 URL 原样加载（`:28`）；Cogent 改为可选、允许相对路径并禁 CDN，属本地调整 |
| 调用者权限 | [`handlers.ts:30–97`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/mcp/toolkits/html/handlers.ts#L30)：输入必须二选一；只有 full-access 可以传路径和本地图片 | 不照搬 T3 权限档名称；逐个文件复用 Cogent 来源授权和私有域检查 |
| 快照与本地图片 | [`HtmlRender.ts:393–490`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L393)、[`577–699`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L577)：图片按字节检查、内嵌；HTML 附件落盘后回引用；图片 10 MiB、页面 25 MiB（`:46–47`）；文件须以 doctype 或 `<html` 开头、拒绝硬链接（`:50、595、618`） | 保存自包含快照；不让图片扩展名、HTML 中的路径文字或工具自报会话身份成为授权。文档开头检查采纳，硬链接检查不采纳，理由见 §6.1 |
| 预览闭环 | [`HtmlRender.ts:701–753`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L701)、[`headlessChrome.ts:572–608`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/headlessChrome.ts#L572)：PNG、高度、缺图和控制台；最多截图 4000px、20 秒。T3 不分段截图（`headlessChrome.ts:590`），`deviceScaleFactor` 为 1（`:482`） | 使用 Electron 隐藏窗口；分段截图、DPR 与截断反馈是 Cogent 的扩展，须自证；不把加载成功称为视觉验收通过 |
| 预览并非发布闸门 | [`handlers.ts:83–97`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/mcp/toolkits/html/handlers.ts#L83)、[`编排提示:27–30`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/provider-core/src/server/orchestrationInstructions.ts#L27)：提示模型先预览，publish 不核预览回执 | 同样用工具说明/提示词引导；不新增“视觉审核通过”标记或强制回执系统 |
| 多宽与实时高度 | [`htmlRender.ts:10–119`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/shared/src/htmlRender.ts#L10)、[`HtmlRender.ts:545–575`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L545)：九宽预测尽力测量、6 秒失败仍发布，实时高度优先，上限 20000px；测量在 `publish` 内同步等待（`HtmlRender.ts:669`），每宽重新加载一页、并发 3（`headlessChrome.ts:611–638`） | 同 T3 在 `html_render` 调用内测量，`heights` 随引用一次提交，预算见 §7.4；采用真实高度与预测初值，测量失败不可冒充发布失败 |
| 主题与桥 | [`htmlRender.ts:447–575`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/shared/src/htmlRender.ts#L447)：主题变量、基础样式、ResizeObserver、链接/图片/有限快捷键消息；bootstrap 经扫描注入不可信 HTML（`htmlRender.ts:516–576`） | 采用有限消息桥与同款扫描注入（§4）；不复制宿主整份样式，不声称基础样式能压过任意页面 CSS |
| 图表库 | [`tools.ts:27–28`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/mcp/toolkits/html/tools.ts#L27)：工具说明只要求页面自包含，「Remote URLs load as-is」，不点名任何图表库；[`htmlRender.ts:159–174`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/shared/src/htmlRender.ts#L159)、[`253–276`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/shared/src/htmlRender.ts#L253)：主题提供 `--chart-1`…`--chart-6` 六个色变量，布局说明要求「Give charts fixed pixel heights」。T3 不带图表库：`echarts`、`chart.js`、`plotly` 不在依赖清单与锁文件里，`d3@7.9.2` 只是 `mermaid@12.4.1` 与 `dagre-d3-es@7.0.14` 的间接依赖，自有 TS/TSX 源码不直接 import。自包含页面里的图表由模型自己写；引远端库则原样加载：预览可访问公网 CDN、只封私网地址，展示端响应 CSP 不含 `default-src`（[`http.ts:94`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/http.ts#L94)），没有版本钉定、完整性校验或字节冻结。[用户文档](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/docs/user/html-renders.md#L11)另载明 Clash/Mihomo fake-IP 下 CDN 加载会失败，须内联资源或改 DNS | Cogent 首发要求离线可重现，预览与展示都拒绝外联，不采纳「远端 URL 原样加载」；图表库随包钉版本并在发布时内联进快照（§6.1），是有意的本地调整 |
| 独立时间线行 | [`session-logic.ts:730–744`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/web/src/session-logic.ts#L730)、[`HtmlRenderFrame.tsx:53–145`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/web/src/components/chat/HtmlRenderFrame.tsx#L53)：成功工具结果派生可视化行，加载 URL 不因续签反复重载，有全屏入口 | 同样由结构化结果派生，不从 Markdown 抽取或执行代码块 |
| 沙箱与联网 | [`BrowserDocumentFrame.tsx:418–478`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/web/src/components/files/BrowserDocumentFrame.tsx#L418)、[`http.ts:90–94`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/http.ts#L90)：iframe 无 same-origin；响应 CSP 仅 sandbox 指令，成品不默认封禁外联；T3 的展示路径不做外联限制 | Cogent 的预览在网络层禁止外联，展示按 MCP Apps 同级隔离（§7.2）；不能把不透明来源等同网络隔离 |
| 预览网络防护 | [`publicProxy.ts:84–98`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/publicProxy.ts#L84)、[`174–200`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/publicProxy.ts#L174)：全部 DNS 地址校验并绑定连接；WebRTC 策略、主框导航拦截与弹窗禁止在 [`headlessChrome.ts:204–208`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/headlessChrome.ts#L204-L208)、[`457–479`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/headlessChrome.ts#L457-L479) | 首发不需要公网代理。未来允许联网时须另案满足同级边界，不能只加一个 URL 白名单 |
| 隔离验证 | [`HtmlRender.test.ts:460–540`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.test.ts#L460-L540)：两条 live 测试以本地 HTTP 与 UDP 计数断言零到达，不设环境变量即跳过 | Cogent 首发做与 MCP Apps 同级的真实壳检查且不许跳过；UDP/TCP 探针另列为共用后续项 |
| 视口高度单位 | [`HtmlRender.ts:116–184`](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L116-L184)、调用点 `:631、717`：样式表、style 属性与脚本里的 `vh` 系单位一律硬拒绝 | 同为硬拒绝，见 §8.2 |

T3 冻结的是 HTML 和已内嵌图片，远程资源仍可能变化；全屏另建实例也不保证复制当前 JS 状态。
这些限制须在 Cogent 的产品合同和验收中写实，不能从上游界面效果推导更强保证。

## 3. Cogent 当前接线与缺口

基线为 Cogent `0e7677e3b708`（2026-12-10 审批时重取行号，替换原 `9f136efc6d0` 加工作区的定位）。
下表记录当前消费点；实施前复核最新代码，不覆盖其他任务改动。

| 当前入口 | 已有能力 | 本次需补 |
| --- | --- | --- |
| [pi 装配](../../src/host/kernel/pi-session-factory.ts)、[kernel-bridge](../../src/host/runtime/session/kernel-bridge.ts) | `customTools`、名称白名单、完整扩展后确认与转录提交回调；定位 `pi-session-factory.ts:240–254、440–444、472–516`，主会话的 `customTools` 在 `kernel-bridge.ts:286–359` | 两个工具、最终发布确认和持久化后呈现；工具声明同时进 `TOOL_METAS` 与 `toolDeclarations()` |
| [子会话桥](../../src/host/runtime/session/child-bridge.ts)、[子会话事件](../../src/host/runtime/subagents/types.ts) | 子会话的 `customTools` 是独立的一份（`child-bridge.ts:400–432`），工具面在 `:233–238` 求交；目前只接 `settleOfficeTool`（`:468`），没有接 `onMessageCommitted` | 显式补 `html_render` 装配、`onMessageCommitted` 与 `toolEnd` 的引用字段（`types.ts:122–132`），不依赖自动继承 |
| [工具元数据](../../src/host/runtime/tool-meta.ts)、[产物工具](../../src/host/runtime/outputs/tool.ts) | 工具分类、`model-only`、Host 暂存/确认的既有模式 | 增加工具声明与来源授权；不借用 `report_outputs` 清单作为 HTML 真源 |
| [事件投影](../../src/host/runtime/session/event-projector.ts)、[历史投影](../../src/host/runtime/message-projection.ts) | 工具结果进入实时事件与 `ToolCallRecord`；定位 `event-projector.ts:259`、`message-projection.ts:237` | 两条路径同形投影 `htmlRender`，同时覆盖子会话 |
| [TurnGroup](../../src/renderer/src/features/home/TurnGroup.tsx)、[chat 展平](../../src/renderer/src/stores/chat/flatten.ts) | 普通过程折叠、独立终答、子会话共用 ConversationStream；直播与终态两个相位的容器结构不同（`TurnGroup.tsx:429–454`、`:492–521`） | HTML 结果常驻外层且换相不重挂（§8.1）；无文字、停止/失败与多块排序均有位置 |
| [MCP Apps 沙箱](../../src/electron/main/sandbox-protocol.ts)、[面板](../../src/renderer/src/features/workspace/McpAppTab.tsx) | 双 iframe、opaque 文档、专属 IPC 与服务归属；协议挂在默认 Session，与应用窗口共用（`sandbox-protocol.ts:128`） | 生成 HTML 另建受限展示协议，不认领 MCP server、token 或 AppBridge 权限 |
| [信任边界](../../src/electron/main/ipc/trusted.ts)、[应用权限](../../src/electron/main/app-permissions.ts) | 原生权限只给主文档两项；导航守卫只拦主 frame（`trusted.ts:52`） | 子 frame 导航补当前 grant 校验；专属 IPC 走 `handleTrusted` |
| [网络事件归属](../../src/host/http/guest-access.ts)、[方法访问表](../../src/protocol/method-access.ts) | `tool.completed` 与 `subagents.stream` 是 `'session'` 级网络事件（`guest-access.ts:28、35`）；`mcpApps.*` 仅壳内（`method-access.ts:143–150`） | 引用只带小字段；`htmlRenders.*` 同 `mcpApps.*` 仅壳内；非桌面查看器降级（§7.1） |
| [隐藏打印窗口](../../src/electron/main/office/static-print.ts)、[打印桥](../../src/host/runtime/office/print/host-bridge.ts) | 隐藏窗口、非持久 Session、受控协议、取消与退出清理 | 打印器禁 JS，不能原样用于截图；只借鉴资源生命周期与 stdio 装配 |
| [文件授权](../../src/host/runtime/files/authority.ts)、[私有域](../../src/host/runtime/files/access.ts)、[读取服务](../../src/host/runtime/files/reader.ts) | 来源、根与真实路径复核，精确依赖，撤销与句柄 | 页面源文件/图片逐个授权和冻结；HTML 字符串不自证路径权限 |
| [临时文本回收](../../src/host/runtime/artifact-retention.ts) | 三类目录下 UUID `.txt` 的持久引用回收 | 当前不管理 HTML；新增 HTML owner 的引用对账与查看租约 |
| [主题](../../src/renderer/src/lib/theme/content-theme.ts)、[主窗 CSP](../../scripts/build/renderer-csp.ts) | 正文主题/用户覆盖，固定 iframe 来源 | 有限变量桥和新 scheme 的生产/开发 CSP；不能依赖 iframe 自动继承主题 |

## 4. 归属、接线与物理落位

Host 是快照、授权、提交和保留的唯一 owner；Main 是浏览执行、临时展示授权与原生动作的 owner；renderer 只持引用与查看状态。

```text
模型 → html_preview / html_render（Host 自定义工具）
         │ 按当轮来源授权读取 → bootstrap 注入 → 图表库与图片内联 → 冻结自包含字节
         ├─ preview → 私有 stdio → Main 隐藏 Electron 窗口
         │                         └─ PNG + 实际尺寸/截断/控制台 → 工具结果 → 模型
         └─ render → 暂存快照 → 完整 afterToolCall 确认 → 调用内多宽测量 → pi 工具结果持久化
                                                                         │ 只记 HtmlRenderReference
                                                                         ▼
                        实时/历史同形投影 → 对话内 HtmlRenderBlock
                          │ 专属 IPC：按会话+引用申请、释放展示授权
                          ▼
                  Main cogent-html://<随机授权>/page.html
                          └─ 单 iframe，sandbox=allow-scripts，无 same-origin/Node/preload
```

选择单 iframe 加专属协议响应 CSP：本功能没有 MCP Apps 的代理握手需求。
HTTP 响应级 `sandbox allow-scripts` 同时约束直接导航；iframe 属性再限制一次，安全不依赖在不可信 HTML 中正确找到 `<head>`。
主题变量、基础样式、高度上报与消息桥脚本经**扫描注入**进入页面，做法同 T3 的 `injectHtmlRenderBootstrap`（`htmlRender.ts:557–576`）：先把注释、raw-text 元素与 `<template>` 内容抹成空白，再定位 `<head>`、`<html>` 或 doctype，没有头部的片段按无 head 包裹。
这与 MCP Apps「不在不可信 HTML 中寻找插入点」的现行做法不同，是有范围的例外：只用于 bootstrap，CSP 与 sandbox 只走响应头，注入点找错或找不到时只表现为无主题、无高度，不构成提权；实现时在约定 §1.3 登记。
Main 不直接读取模型传入的磁盘路径；Host 不导入 Electron；浏览器代码不进入 pi 内核。

| 归属 | 拟落位与职责 |
| --- | --- |
| 零依赖协议 | `src/protocol/html-render.ts`：引用、限额、方法与事件合同；同步 `registry.ts`、导出、`method-access.ts` |
| 跨端纯逻辑 | `src/shared/html-render/`：页面 bootstrap、消息解析、布局约束和主题变量合同；不依赖 React、Electron、pi |
| Host | `src/host/runtime/html-render/`：`service.ts`、`tools.ts`、输入准备（扫描注入、视口单位检查、图表库与图片内联）、快照存储/回收与 Main 请求桥；按职责拆分，不扩大会话总类 |
| Main | `src/electron/main/html-render/`：协议、隐藏预览 owner、展示授权、导航策略与受控资源；专属 IPC 放 `src/electron/main/ipc/html-render.ts` |
| 随包图表库 | `resources/html-render/`：钉版本库文件与清单（名称、版本、SHA-256、许可）；`packaging/build.mjs` 的拷贝清单与 `licenses/html-render/` 同批登记 |
| renderer | `components/agent/html-render/`：页面与全屏/源码组件；主题与客户端桥放 `lib/html-render/`，features 只消费公共组件 |
| 测试 | `tests/host/runtime/`、`tests/electron/`、`tests/renderer/`、`tests/integration/`；真壳探针归 `scripts/probes/` |

只抽取确实同语义的纯工具；不为了复用重构整个 MCP Apps owner、办公打印器或普通浏览器。
新 scheme、构建 include、preload 白名单、协议出口与测试路径在同一实施批次核对；本阶段不预先增加第三方依赖。

## 5. 模型工具与引用合同

### 5.1 工具

| 工具 | 输入与输出 |
| --- | --- |
| `html_preview` | `html?`/`path?` 二选一；`width?` 默认 728、`appearance?` 明暗、`offsetY?` 默认 0。返回 PNG、实际宽度、`contentHeight`、`capturedTop`、`capturedHeight`、`truncated`、控制台、缺失/被拒资源和所用主题版本 |
| `html_render` | `html?`/`path?` 二选一；`title` 必填，1–200 个 UTF-16 码元；`height?` 为初始提示，省略时优先用调用内测量再回落占位值。返回小型引用与简短成功回执，不返回整份 HTML |

输入不接受模型自报 `sessionId`、权限、资源根、任意 URL 或已保存产物 ID；运行身份由 Host 注入。
本地 `path` 按工具当轮 cwd 解析，支持相对和绝对字面路径，拒绝远程、设备路径与 URI；本地图片同样逐个核权。
两工具为只读产品语义：不改用户源文件；`html_render` 使用 `model-only` 以确保最终工具确认不被嵌套私有调用绕过。
只读/计划模式可生成内联可视化，文件读取仍遵守既有授权；不以“只是展示”为由跳过文件边界。
随包图表库的名称、版本与引用写法写进工具说明：模型只写一个指向库的 `script` 标签，不输出库代码，Host 在准备阶段按清单校验并内联（§6.1）。

预览顺序由提示词要求，不强制预览回执。无视觉能力或本次模型图片额度不足时，明确返回未送图及原因；可视化发布仍可供用户查看。
PNG 走现有图片规范化与最终请求额度检查，不绕开多模态治理，不借用办公候选的审阅认证。
工具返回 PNG 与模型实际收到图片分开核验；无送图证据时不宣称模型完成视觉检查。

`html` 作为工具入参仍进入模型上下文与转录，不能宣称整份页面“完全不占上下文”。长页面优先写入工作区后传路径；引用回执避免再次回灌 HTML。

### 5.2 引用与双路径投影

```ts
interface HtmlRenderReference {
  version: 1
  renderId: string                 // Host 生成，随机、不包含路径
  title: string
  sha256: string                   // 持久页面字节摘要
  height: number                   // 初始几何提示
  heights?: Array<[number, number]> // 调用内测量的宽/高，不是视觉检查证据
}
```

引用存入最终成功工具结果的 `details.htmlRender`，只认 `html_render` 对应的 Host 签发结果；模型或 MCP 输出同名 JSON 不获得展示资格。
T3 的客户端按工具名认 `output.htmlRender`，并对 OpenCode 的 `execute` 开例外（`toolOutput.ts:264–276`）；服务端另留内存登记以找回丢失的结果。Cogent 不设这两条：嵌套调用被 `model-only` 排除，未提交的候选一律撤销。
引用不是读取能力：Host 读取时另核生产会话、持久引用、摘要和当前调用者；Main 再签临时展示授权。
以新增可选字段贯通 `ToolCallRecord`、`tool.completed`、`ToolItem`、实时展平、历史投影与子会话事件；旧转录缺省无可视化，不迁移或重写。
`tool_execution_end` 若早于真实转录提交，暂存本次 HTML 完成投影，到 `onMessageCommitted` 后再发布引用；不提前显示未持久化候选，也不改变其他工具时序。

## 6. 文件准备、快照提交与回收

### 6.1 来源与字节

- 源 HTML 限普通 `.html/.htm` 文件和有效 UTF-8；内联 HTML 可为片段。原生路径不做 Markdown URI/行列二次解析。
- 文件模式的页面须以 `<!doctype html>` 或 `<html` 开头（同 T3 `HtmlRender.ts:50、618`），避免把改过扩展名的非页面文件当成页面渲染。T3 另拒绝硬链接文件（`:595`），Cogent 不采纳：模型读取同一文件本就经 `read` 与 bash，现有 FileService 对其他预览也不查硬链接，不为单个工具另立规则。
- 复用 `FileService`/`FileAuthority` 的当前会话来源与 `FileAccessPolicy`；私有域、敏感名、UNC/设备/ADS 与链接目标的拒绝先于宽工作区根。
- 子会话文件源使用现有“根主会话 ID + `sub-<childId>-<序号>` 改动回合”映射，并叠加子会话当轮根/权限；不能将 childId 直接当 FileService 主会话 owner，也不能省略子 turnId 后读取父会话全部来源。快照身份仍记录实际 producer。
- 图片引用优先支持可确定的 HTML 属性、CSS `url()` 和完整字面图片路径；文件模式的相对引用基于 HTML 所在目录，内联模式基于当轮 cwd。
- 源文件的精确依赖只按现有父文件依赖合同读取，不因一条 HTML 路径授权整个工作区或任意相邻文件。交付副本依赖只读同一有效交付集合。
- 随包图表库在准备阶段内联。库文件与清单放在 `resources/html-render/`，清单记名称、版本、SHA-256 与许可；模型在页面里写指向库的 `script` 标签，Host 只认清单里的确切地址，按摘要核验字节后把整个标签替换为内联脚本。清单外的库名、摘要不符或库字节含 `</script` 一律失败并列出可用库名。首发钉一种，建议 ECharts（本机依赖树内为 6.1.0，Apache-2.0），选型、版本与许可在 M1 登记进 `licenses/html-render/`。
- 有界扫描只用于识别资源与约束布局，不作为 HTML/JS 安全净化器。动态拼接路径不能可靠推导，要求模型使用可确定引用或 data URI，浏览环境不为其补读磁盘。
- 准备顺序固定：视口单位检查与 bootstrap 注入只跑模型给的源页面，图表库与图片内联在其后，扫描不经过库与图片字节。快照因此自包含，不随应用升级变化；预览、展示与导出用同一份字节。
- 每次图片读取先核来源、再按同句柄限额读取和检验真实图像字节，前后核长度、身份与摘要；只信扩展名或先 `stat` 再无界读取均不成立。
- 替换图片为 data URI，检查嵌入后的实际 UTF-8 字节预算。PNG/JPEG/WebP 等图片及 SVG 图片按合法类型处理，SVG 仅在图片上下文执行其浏览器限制。
- 缺失/拒绝资源在预览中明确列出；正式发布不得静默交付破图。外部资源与不支持依赖给出可修改的原因，不自动下载或授予目录。

### 6.2 保存与事务

存储域建议为 `<hostRoot>/html-renders/v1/sessions/<根会话ID>/<生产会话ID>/<renderId>/`，保存 `document.html` 与不可变元数据。
元数据记录真实生产会话、根会话、run/turn/call、创建时间、字节数、摘要和 bootstrap 版本；目录和 ID 只能由 Host 推导。
`document.html` 是图表库、图片嵌入、基础桥接完成后的自包含成品；查看源码和另存使用这份字节，不冒充未经改写的源文件。
发布事实以持久工具结果引用为准，不在 session summary、产物清单和 renderer 另建一份可写发布表。

```text
execute → 按 session/run/turn/callId 暂存并持有候选
        → 完整 afterToolCall 最终成功 → 原子发布快照文件
        → 调用内多宽测量（预算 6 秒；失败或浏览器缺失只丢 heights）
        → 返回 Host 引用（含可得测量）→ pi appendMessage 返回真实条目ID
        → 标记持久引用 → 发布对话投影
任一失败/取消 → 撤销未提交候选；不得回成功引用
文件已发布但转录未提交时崩溃 → 启动按完整转录对账，无引用对象才可回收
```

测量与 T3 同在调用内完成（`HtmlRender.ts:669`）：`heights` 随引用一次提交，不存在晚于引用的测量结果，也不设第二条送达路径。
借鉴 `report_outputs` 的最终确认模式，但不让 HTML 发布覆盖、清空或等待交付文件清单。
会话停止/失败保留此前已持久发布的页面；仅撤销在途候选。多次发布各有稳定 ID，旧页不指向后来修改的源路径。
源文件发布后被删除、修改或迁移，不影响历史字节；快照丢失/损坏明确报错，不回退到当前源文件冒充旧版本。

### 6.3 删除、分支与退出

- 单写 owner 将提交、删会话、回收、退出串入明确的生命周期；删会话先封闭新工作，再取消候选与预览、撤销展示授权，最后清理受管字节。
- 预览与查看都有租约；读取/导出先持有再验证。已开始的回收先登记候选集合，不能删除扫描后新增或被重新持有的字节。
- 保留所有仍被持久转录引用的分支和归档页面；L1/L2 压缩不得丢掉 UI 引用，回收扫描不只看当前模型上下文或活跃分支。
- 对损坏/无法完整读取的转录保留现场并报告，不能把未知引用集合当空集。无引用 staging 在确认无活跃 owner 后清理，不按盲 TTL 删除在途文件。
- 子会话页面由实际生产会话认领，生命周期归根会话树；删除或 fork 不得删掉其他存活分支/会话仍引用的快照。跨 owner 原始引用不自动授权读取。
- fork 继承的历史页面允许只读查看，由 Host 依据真实分叉条目登记引用关系和持有计数；只承认分叉前缀实际继承的 renderId，不接受 renderer 自报血缘。删来源会话时保留仍被存活分叉引用的字节。
- Host 断开、窗口重载/崩溃、应用退出按 Host 与文档代次撤销 Main 请求和 grant；迟到截图、commit、释放不能认领新一代资源。
- 清理失败保留诊断；未确认浏览工作停止前不释放存储锁或宣称已清干净。

## 7. 桌面协议、沙箱与预览

### 7.1 私有控制通道

新增 `htmlRenders.*` 的展示读取/租约 RPC，以及 `html.preview.request/result/cancel` 私有 stdio 合同；最终命名以协议表统一，不增加任意 renderer 代理入口。
`prepare/release/source/export` 等 UI 动作经主窗口顶层 frame 的专属 IPC，核窗口、文档代次、Host 代次和所属生产会话。
Main 请求快照时由 Host 核真实引用，renderer 只能得到 URL/结果，不得到 Host 根目录路径或广域文件 token。
`html.preview.*`、快照字节与 Main 控制方法只允许受信 stdio：同步协议可见性、Host 方法守卫、HTTP/WS/guest 拒绝、广播过滤、Main 事件接收和 preload 白名单。
普通会话事件最多带小引用；HTML/PNG 大字节不进入 HTTP/WS 广播、session summary 或全量 UI store。
引用会随 `tool.completed` 与 `subagents.stream` 到达网络页面，这两者是 `'session'` 级网络事件（`guest-access.ts:28、35`）。网络浏览器加载不了 `cogent-html:`：非桌面查看器只显示标题与「需在桌面应用查看」的占位，不申请授权、不请求页面字节。`htmlRenders.*` 与 `mcpApps.*` 同款，仅壳内、无 HTTP/WS 范围、不经通用 renderer 代理。

现有 stdout 单帧上限 64 MiB，HTTP 入站 1 MB、出站缓冲 4 MB；不能据 stdio 容量扩大网络接口。
大字节使用限额 base64 传输，分别计算编码膨胀和完整 JSON 帧，不以原始文件大小代替帧预算。
展示授权 URL 是临时能力，不进转录；重启后凭原快照重新申请，当前挂载实例不因重复申请或主题变化重载。

### 7.2 页面执行

新增 `cogent-html:` scheme，只提供本次 grant 的页面和受控公共基础资源，不提供路径路由、目录枚举或任意代理。
展示用 `sandbox="allow-scripts"` 单 iframe，无 `allow-same-origin`、Node、preload、表单提交/弹窗/下载权限。
协议响应设置 `Content-Security-Policy`、`nosniff`、`no-referrer` 和适当的禁缓存策略；核心 CSP 为：

```text
sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline';
style-src 'unsafe-inline'; img-src data: blob:; font-src data:;
media-src data: blob:; connect-src 'none'; frame-src 'none';
worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

允许本地 JS 与图表交互，不放开 eval、任意 Worker、嵌套网页或文件读取。图表库以内联脚本进入页面，CSP 不为此增加脚本来源。
响应头是策略真源，页面 meta 只能进一步限制；bootstrap 注入失效不能成为提权路径，扫描找错或找不到位置时页面只缺主题与高度（§4）。
同步主窗生产/开发 CSP 的 `frame-src cogent-html:`，只增该受控来源，不加入通配远端来源。
inline 页面仍处于主窗所属 Session 的 frame 中，不虚称为独立 Electron Session；它的隔离来自 opaque 来源、响应策略与壳边界。
主窗的子 frame 导航/重定向、弹窗、原生权限和下载策略补齐当前 grant 校验（现有守卫只拦主 frame，`trusted.ts:52`），阻止页面绕过资源策略导航到其他文档；页内锚点可用。
外链只可通过有限消息请求宿主打开合法 HTTP(S) URL；核当前 frame、焦点和近期用户激活，再走现有链接策略。此检查不被描述为能证明脚本请求的具体用户意图。

**首发隔离与 MCP Apps 同级（2026-12-10 用户裁决，见 §11）。** 展示 iframe 沿用主窗默认 Session 的现有三层：不给同源的沙箱 iframe、响应头 CSP、原生权限默认全拒；可视化页面的 CSP 更严，不放开任何外部域名。
验收深度也同级：以真实壳检查沙箱、CSP、导航与权限，与 `scripts/probes/check-mcp-apps-electron.mjs` 对 MCP Apps 的做法相同，不做零出网证明。
默认 Session 没有网络层卡点，`connect-src 'none'` 与 `webRequest` 管不到 WebRTC 的 STUN/ICE 套接字。`setWebRTCIPHandlingPolicy` 是 Session 级 API，设在默认 Session 会同时作用于 MCP Apps；现有 MCP Apps 沙箱同样没有这项约束，`src/` 里目前没有任何调用，数据能否真的发出未经实测。
因此 WebRTC 探针单列为两项功能共用的后续项，不作为本功能的开工门槛，也不计入本功能验收。探针以 T3 的 live 测试为底：本地 HTTP 与 UDP 计数，页面同时尝试 img、iframe、speculation-rules 预取、fetch、WebSocket、STUN、弹窗与自导航；另补 TCP ICE、`dns-prefetch` 与 `preconnect`、`<meta refresh>`、下载。隐藏预览器与内嵌 iframe 两端都要通过，且不许像 T3 那样跳过。
T3 的参照：预览浏览器靠 SOCKS 代理卡点，另加 WebRTC 策略与构造器删除（`headlessChrome.ts:204–208、457–467`）；它的展示路径不做外联限制，「展示端零出网」在 T3 里没有先例。

### 7.3 隐藏预览执行器

Main 新建受管理的隐藏 `BrowserWindow`/非持久 Session，禁 Node/preload，启用 Chromium sandbox，JS 按上节允许；不共享普通浏览器 Profile、登录态或 MCP 面板实例。
预览直接消费 Host 冻结字节，沿同一 scheme、CSP、bootstrap、资源和主题规则执行；网络请求层也默认拒绝外部访问，导航/下载/权限均有 owner。
`webRequest` 看不到 ICE 套接字，所以在自有分区上设 `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')`，并经 `webContents.debugger` 在新文档前删 WebRTC 构造器。这只作用于执行器自己的 Session，效果验证归共用探针，首发不据此声称零出网。
等待文档加载、字体就绪及两帧绘制，在总期限内测量真实几何、采集有界控制台并截图；这不等于所有任意异步脚本已稳定。
长页按请求 offset 截取预算内矩形，返回实际覆盖范围；超长页可分段检查，不以首屏截图代替整页结论。
首次实现必须在真实 Electron 验证隐藏窗口绘制、中文字体、DPR、脚本执行与取消销毁；Node 桩不能证明这些能力。`paintWhenInitiallyHidden`、`backgroundThrottling` 与是否需要离屏渲染逐项记录；静态打印的隐藏窗口只证明 `printToPDF` 可用。
超时从入队覆盖准备、加载及截图；取消和 Host 断开主动销毁对应窗口，控制器及 Session 清理后再归还并发槽。
截图只送回调用它的模型会话，不自动插进对话。若额度或模型能力阻止图片发送，返回明确反馈，不反复重试制造费用。

### 7.4 初始预算

以下是本方案建议的 Cogent 首发默认值，与 T3 参数分开记录；统一常量供所有边界消费，实机证据可支持调整。

| 对象 | 限额或行为 |
| --- | --- |
| 内联输入 / 源 HTML | 内联 512000 个 UTF-16 码元；源文件读取另限 4 MiB UTF-8 字节；`title` 1–200 个 UTF-16 码元 |
| 单张本地图片 / 随包图表库 / 准备后页面 | 图片 8 MiB；单个图表库 4 MiB；含内联库、嵌入图片、字体及 bootstrap 的页面总计 16 MiB，读取与替换后均复核 |
| 截图 | width 240–1600 CSS px，默认 728；每段至多 4000px 高、PNG 至多 8 MiB，实际像素与模型额度继续核验 |
| 隐藏预览 | 并发 2、总期限 20 秒；控制台至多 20 条、每条 500 字符，截断计数可见 |
| 初始 / 实时高度 | 初始提示 80–2000px、缺省占位 480px；实际适配 80–20000px，超限在块内滚动并可全屏 |
| 多宽测量 | 与 T3 同款调用内测量：九宽列表、总预算 6 秒，每宽重新加载、并发 3，复用受控执行器并占用并发 2 中的一个名额；计入 `html_render` 的调用时延，失败只丢 `heights`，没有晚于引用提交的测量结果 |
| 消息桥 | 严格方法/字段白名单、单消息至多 32 KiB；高度报告按帧合并并限至 20 次/秒，拒绝 NaN/Infinity/负数 |
| 持久空间 | HTML 域每根会话树 1 GiB；计入所有子会话，达到预算明确拒绝新发布，不自动删除仍被引用的历史 |

## 8. 对话呈现、主题与交互

### 8.1 顺序、状态与子会话

成功 HTML 工具结果派生为独立 `HtmlRenderBlock`，不解析 Markdown HTML、HTML 围栏或任意 MCP 文本来执行。
发布完成后即可显示，终态过程折叠或切换简洁档不隐藏；工具失败只显示真实失败原因，不渲染候选页面。
多次发布按本回合调用顺序排列在最终答复之前；运行/终态/历史采用同一排序，工具并发完成顺序不改变展示身份。
发布前的中间文字继续按现有过程规则处理；没有文字、只有页面、随后停止或失败的回合均保留已提交页面。
稳定 key 使用 `renderId`；流式封段、追加消息、工具详情开合与亮暗切换不重挂当前页。进入视口前可占位，长历史按可见范围加载并保留最近测量高度。
不重挂要落到容器层：直播与终态两个相位里，可视化块是同一容器下带同一 key 的直接子节点，不进 `RunTrace`，不套不同的包装。现有两个相位的容器结构不同（`TurnGroup.tsx:429–454` 与 `:492–521`），`SubagentLaunchCard` 就是换相时重挂的先例。直播态的落点定在过程列表之后、产物区与工作行之前；终态时过程在其上方收起，块本身不动。

主会话和子会话复用同一工具工厂与 `ConversationStream`；显式补齐 `child-bridge` 装配、父工具面求交、事件及历史投影，不依赖“自动继承”。
装配是一份清单：`kernel-bridge.ts` 与 `child-bridge.ts` 是两份 `customTools`，`TOOL_METAS` 与 `toolDeclarations()` 同步，`toolEnd` 事件带引用字段；`child-bridge` 目前没有接 `onMessageCommitted`，要补。
Host 注入 `根会话/生产会话/当轮根/权限`；子会话只获得父会话有效授权以内的读取能力，不能借根会话 owner 放大工具权限。
`child-bridge` 同时接入完整扩展后的发布确认和 `onMessageCommitted`，不能只在主会话等待持久化；文件来源按第 6 节的根/子回合映射，失败不回落父来源。
子会话成果留在自己的过程页；父会话若要向用户交付，由父模型在自己的授权范围再次调用发布工具。根会话预算、级联删除与在途取消覆盖整棵树。

### 8.2 主题与可视化生成说明

工具说明与系统提示统一归 `runtime/prompts/`：数据比较、关系解释与用户要求的可视化可以主动使用；先预览后发布，发现缺陷再修，普通文字问题不强行生成页面。
生成说明给出正文列的流式布局、无外层大卡/重复标题、自然高度、语义颜色、固定图表绘图区高度、可访问标签和键盘操作；允许有内容理由的局部卡片。
`vh/svh/dvh/lvh/vb/vmax` 及根节点 `height:100%` 等依赖 iframe 高度的布局是**硬拒绝**，与 T3 一致（`HtmlRender.ts:116–184`，调用点 `:631、717`）：准备阶段扫描样式表、style 属性与脚本里拼出的样式，命中即失败并指出单位。移植 T3 的线性扫描，覆盖 CSS 注释与字符串、base64 数据里碰巧出现的 `1vh`、CSS 转义以及 style 属性里的实体解码；只跑源页面。它保护的是单一吸底控制器不被反馈环拖死。扫描发现不了所有 JS 运行时造出的样式，动态反馈仍靠限高与收敛控制。

主题桥投影有限变量：背景/前景、卡片、muted、border、primary/accent、成功/警告/错误、chart-1…6、radius、sans/mono 与正文字号。
从现有主题 owner 与用户覆盖生成，不复制整份 Themd `extraCss` 或把宿主 DOM 暴露给页面。
系统字体可直接使用；随包 Web 字体不能只传同名 font-family，需由受控桥提供已知字体字节并计入预算，预览和显示采用相同字体来源。
32 KiB 消息桥只传元数据；图片放大传 Host 已登记的图片 ID/索引，字体传受管字体 ID。图片/字体字节走单独限额的受控资源通道；相关协议仅提供本 grant 的已登记资源、限定 MIME 和读取量，不开任意磁盘/网络代理。默认导出所需字体嵌入页面，当前查看字体替换不改冻结成品。
图片登记表与受控资源通道是本功能新增的出口，各自带授权测试。T3 直接在消息里传图片 `src`（`htmlRender.ts:368–395`），Cogent 不采用，为的是桥消息一律很小、renderer 不接收页面给的图片字节。
需要独立字体资源时，将 CSP 的 `font-src` 精确增加 `cogent-html:`，按 grant 与有限字体清单交付并处理 opaque-origin 字体 CORS；不能扩大其他资源来源。
初始基础样式在首次绘制前提供，主题变化只更新变量。基础色可供页面消费，不保证压过硬编码 CSS；用户字体覆盖依照 Cogent 原有优先规则落实到页面基础文字。
默认页面背景融入当前对话，导出的自包含 HTML 保留可独立打开的默认主题，不依赖 Cogent 在线服务。

### 8.3 高度、滚动与原生动作

页内 `ResizeObserver`、字体就绪与 load 上报高度；父端只接收当前 iframe 的消息，校验数值并节流，真实高度优先于预测值。
连续反馈若依赖 frame 高度持续增长，达到上限后停止撑高并转内部滚动；不能让主文档出现水平或纵向外溢。
接入现有 message-scroller 的单一 following owner：用户正上滚或操作页内折叠/筛选时不强制吸底；新发布时仅在原本跟随末尾的状态下继续跟随。
页内 `scrollIntoView` 不得带动整个聊天乱跳；全屏、图片放大与焦点恢复期间有成对的保持/释放，卸载也清理。

工具栏复用既有 shadcn 按钮、Dialog 与提示组件，默认轻量悬浮；键盘聚焦可见。提供全屏、50%–200% 缩放、图片放大、源码与另存。
首发全屏使用同一冻结快照的独立实例；关闭回原 inline 实例，不承诺复制当前表单/Canvas 状态，导出也不保存这些运行状态。
页面不能直接触发文件保存。复制/另存由宿主工具栏受信操作发起，原生保存对话框选择目标；核所属快照并按原字节导出，不改用户源文件。
快捷键仅转发查看/导航白名单，不能触发提交消息、删除会话或执行工具；来源校验和近期用户激活仍不能代替动作白名单。

## 9. 实施批次与完成门槛

用户已于 2026-12-10 放行实施（§11）。批次是可检查的工程切分，首发交付须全部完成，不把只有 iframe 的中间态标为功能完成。
实现时逻辑架构与物理架构按[约定](../约定.md#物理架构卫生)执行：先定归属再落文件，依赖保持单向，共享合同下沉不复制。

| 批次 | 主要工作 | 进入下一批的门槛 |
| --- | --- | --- |
| M1 合同与快照 | 先完成内嵌 iframe 的真实壳同级检查（沙箱、CSP、导航、权限）；协议/常量、文件准备（扫描注入、视口单位硬拒绝、图表库与图片内联）、Host owner、两工具、原子字节、最终确认与调用内测量；登记图表库选型与许可；明确旧转录兼容 | 同级检查通过且不许跳过；注入点找错不提权的反例通过；授权、限额、提交/取消/崩溃窗口定向测试通过；没有 Host→Electron 逆依赖 |
| M2 桌面执行 | 专用 scheme、Main 请求桥、隐藏截图、CSP/导航、IPC/stdio 可见性、Main 代次与退出 | 真 Electron 能执行内联 JS、截图中文图表，执行器网络层拒绝全部外部访问；隐藏窗口绘制细节逐项有记录；超时/取消无窗口或租约残留 |
| M3 对话与阅读 | 实时/历史引用、折叠外展示、主题、自动高度、滚动、全屏/图片/源码/另存 | 纯页面、停止/失败、多块、简洁档、重启与原件删除均正确；直播到终态 iframe 只加载一次；实际分栏交互通过 |
| M4 完整接线 | 子会话工具面、过程页、预算/级联；引用回收、分支和故障恢复 | 主/子会话与长历史回归通过；没有跨会话读取、删除引用页或迟到复活 |
| M5 验收收口 | 实包/真实模型、目标平台和文档归位 | 下节门槛逐项有证据，已知失败与未验证项单列；未经用户接受不将阻断项改成通过 |

## 10. 验收与证据要求

| 层级 | 必须覆盖的行为 |
| --- | --- |
| Host 定向测试 | html/path 二选一；相对 cwd；文档开头检查；私有/敏感/UNC/链接换根；图片真实字节；图表库引用内联；同句柄增长；缺图与预算；跨会话/子会话授权 |
| 提交与恢复 | 完整扩展判错、abort、保存/转录失败、message_end 早于持久化；多宽测量超时或浏览器缺失；同 callId 跨会话；并发、重复与迟到确认；停止保留已发布、删会话不可复活 |
| 保留与损坏 | 源文件删除；快照篡改/缺失；归档、旧分支、压缩后引用；fork 与级联；GC 期间新发布/查看/导出；损坏转录保留现场 |
| 协议/权限 | HTTP/WS/guest/通用 renderer 代理拒绝特权动作；事件不泄露字节或临时 grant；网络页只见占位；完整编码帧不超限；文档/Host 代次变化使旧授权失效 |
| renderer 组件 | 独立页面、无文字、多块与并发排序；直播→终态→历史身份，直播到终态 iframe 只加载一次；简洁档/折叠不藏；StrictMode 申请与清理；错误局部化、焦点和卸载清理 |
| 注入与内联 | 注释、脚本或 `<template>` 内的 `<head>`、无 head 片段：只缺主题与高度，CSP 仍是响应头那一份；清单外的库名、摘要不符或含 `</script` 的库字节：失败并列出可用库名 |
| 真 Electron 沙箱（与 MCP Apps 同级） | 内联 JS/SVG/Canvas/控件可用；页面拿不到应用存储、IPC、Node、任意本地/其他会话文件；资源、fetch、WS、表单、iframe、导航、弹窗、下载按首发策略拒绝。WebRTC 归共用探针，不计入本功能验收 |
| 真 Electron 预览 | 默认/窄/宽视口、中文与用户字体、DPR、首次绘制、控制台错误、超过4000px分段、长异步与死循环超时、并发取消和 Host 断开；`paintWhenInitiallyHidden`、`backgroundThrottling`、离屏渲染逐项记录；不能用当前面板 capture 代替隐藏窗口证据 |
| 真 Electron 阅读 | 400px 窗口、窄聊天分栏、728px正文列、宽屏；明暗/字体切换、展开筛选、交互改高、超过20000px、恶意高度/消息洪泛、上滚与页内 scrollIntoView；全屏/Esc/缩放/图片放大/另存 |
| 完整链路 | 真 Host + mock SSE 驱动模型生成→预览→改稿→发布→读取→重启；主/子会话均覆盖，抓最终实际请求图片与持久引用，不以工具返回值冒充送达 |
| 平台与真实模型 | Windows 和 Linux 产品分别记录；真实模型验证能否合理选用、看图修改、正确交付和不重复抄页面。自动桩通过不代替模型效果；付费模型调用按既有授权执行 |

性能验收使用同一机器、相同消息语料与窗口几何对比：至少 20 个历史可视化块、连续生成 3 块和一份交互长报告。
记录首次可见耗时、主线程长任务、聊天帧间隔、内存/渲染进程数量及卸载/退出后的回收；未查看的旧页面不能在后台全部执行，iframe 重新挂载要保持稳定占位。
测量前先记录无本功能的基线与噪声；新增确定性长任务、持续增长或输入/滚动明显退化属于阻断项，不把“看到 spinner”作为性能证据。

日常批次按[验证范围](../约定.md#14-验证范围)执行受影响工程类型检查、定向 lint 和行为测试；构建由集成测试按新鲜度需要准备。
M5 是本计划明确的完整验收节点，执行 `npm run lint`、`npm run typecheck`、`npm run build`、`npm test`，并另记真实 Electron 与平台结果；不是要求每次小改重复四关。

实现完成后新增负责现状的“对话内 HTML 可视化”模块页与技术笔记，把工具/消息/文件/主题/通道消费者链接到唯一正文；补手测册、许可证归因。
在约定 §1.3 登记扫描注入的有范围例外；`licenses/html-render/` 含图表库与 T3 移植代码的归因；技术笔记记下与 T3 在引用信任上的有意区别（§5.2）。
本功能新增存储域、核心 owner 与桌面控制消息，正式收口时同步[架构](../架构.md)、[架构地图](../架构地图/README.md)并跑保真校验；不在待批阶段把目标画成已实现。
更新[全局队列](全局架构.md)的状态，按文档纪律将现状与原理归位，不长期保留第二份实现事实。

当前记录：完成固定版本源码调研和本实施草案，并按审批意见并入七项条件与实施期核对项；2026-12-10 用户放行，在 `feat/html-render` 分支按 §9 实施。各批次的实际验证结果随实施回填，没有证据的门槛不标完成。

## 11. 用户裁决记录（2026-12-10）

[审批意见](对话内HTML可视化实现-审批意见.md)给出七项条件后，用户裁决如下；正文已按此并入。

| 事项 | 裁决 | 落点 |
| --- | --- | --- |
| 首发范围 | 完整首发，一步到位，不做最小版；实现时注意逻辑架构与物理架构卫生 | 全文范围不变，§9 |
| C1 隔离 | 先与 MCP Apps 同级；WebRTC 探针单列为两项功能共用的后续项 | §7.2、§9、§10 |
| C2 脚本注入 | 扫描注入，T3 同款 | §4 |
| C3 多宽测量 | 调用内测量，T3 同款 | §6.2、§7.4 |
| C5 图表库 | 随包提供钉版本图表库；选型建议 ECharts，M1 登记 | §6.1、§7.4 |
| C4、C6、C7 与实施期核对项 | 未单独裁决，按审批意见原文并入 | §7.1、§8.1、§8.2 等 |
| 放行 | 新开分支做本需求，工作区的方案文档一并放进新分支；开工 | §9、§10 |
