# 对话内 HTML 可视化实施方案

> 日期：2026-12-10。状态：**实施与验收完成，待用户验收**（分支 `feat/html-render`，2026-12-12 收口；Linux 实包与真实模型未验证，预览宽度 728 与正文列 768 是否对齐提请裁决，见 §12 的 M5）；同日按[审批意见](对话内HTML可视化实现-审批意见.md)并入七项条件，用户裁决与放行见 §11。
> 用户指定本次直接实读 T3 Code；对照范围为 T3 与 Cogent，不扩展到其他参照仓。
> 本文负责目标、方案、边界与验收；当前实现以[对话内 HTML 可视化](../模块/对话内HTML可视化.md)为准，并沿用[消息呈现](../模块/消息呈现.md)、[工具系统](../模块/工具系统.md)、[MCP Apps](../模块/MCPApps.md)。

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
验收深度也同级：以真实壳检查沙箱、CSP、导航与权限，与 `scripts/probes/electron/check-mcp-apps-electron.mjs` 对 MCP Apps 的做法相同，不做零出网证明。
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

当前记录：完成固定版本源码调研和本实施草案，并按审批意见并入七项条件与实施期核对项；2026-12-10 用户放行，在 `feat/html-render` 分支按 §9 实施，2026-12-12 五个批次全部完成。各批次的实际验证结果见 §12，没有证据的门槛不标完成；未验证项与提请裁决的事项单列在 M5 的证据里。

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


## 12. 实施期定案（按批次回填）

实现中由实测定下来、且与上文表述有出入或需要补充的事实。原因与证据写在这里；模块页与技术笔记在 M5 归位时引用本节，不另立第二份事实。

### M1 合同与快照

- **调用内测量先于发布**：§6.2 的流程写的是「原子发布快照 → 多宽测量」。实现里 `settle` 先量、再原子发布，测量表随快照一起落盘，引用因此只带一种结果（`service.ts` 的 `settle`）。失败或浏览器缺失时照旧只丢 `heights`。
- **charset 只认插入点之前的声明**：写在 head 里的 charset 会被 bootstrap 的几 KB 顶出 1024 字节预扫窗口，另存的成品没有响应头兜底，含中文时按本地编码解码。补上的那份固定落在最前（`bootstrap.ts`）。
- **外部地址自导航落到错误页**：子 frame 自己导航到外部地址时，父文档的 `frame-src 'none'` 先拦下，守卫看不到这次导航，Chromium 在该 frame 留一个错误页，渲染端经专属 IPC 收到 frame 丢失通知后按「重载」处理。导航守卫只认 grant 下的 `/page.html` 一种地址形态。

### M2 桌面执行

真壳环境：Electron 40.9.3 / Chrome 144.0.7559.236，Windows，显示缩放 1.3125。证据由 `scripts/probes/electron/check-html-render-electron.mjs` 产出，渲染模式用 `COGENT_HTML_RENDER_PROBE_ACCEL` 选择。

**执行器的绘制与截图**（`src/electron/main/html-render/executor.ts`）

| 事项 | 定案 | 依据 |
| --- | --- | --- |
| 窗口类型 | 离屏渲染（`webPreferences.offscreen: true`）。普通隐藏窗口在部分系统状态下 rAF 成串迟到 | 离屏窗口 60fps，字体就绪加两帧约 30ms；取消、超时、dispose 后窗口、授权、在途任务归零 |
| 截图方式 | `webContents.capturePage()`，不用 CDP 的 `Page.captureScreenshot` | 离屏下 CDP 截图丢掉全部加速画布（2D canvas 与 WebGL）；`capturePage` 都在，但按显示器缩放出图，执行器缩回 CSS px |
| 长页 | 内容超过首屏（800px）时换一个新窗口，在首次装载前把视口定成内容高度，整页一张图 | 已经出过图的窗口改尺寸后截不到 canvas，重载也不行；视口等于内容高，和展示时贴合内容的 iframe 是同一种版面 |
| 起点 | 滚动后裁切，一段至多 4000px；缩放大时按 2600 万物理像素收窄视口 | 长页偏移 2000px 的截图带到第二张图表 |
| 稳定等待 | 字体就绪加两帧（2 秒上限）→ 每隔 150ms 连拍，连续两张一致才停，至多 10 轮 | ECharts 默认入场动画约 1 秒，早拍是空坐标轴。等不到帧时 `settle` 回 false：量高度可以按排好的版面继续，截图必须等到 true，不把空白帧交给模型 |
| 预热 | 渲染进程起来之前 CDP 命令不返回，先装载 `about:blank` | 提前发命令会挂住 |
| 自导航 | 页面自己发起的导航被守卫拦下时，`loadURL` 以 `ERR_ABORTED` 拒绝而文档仍在任务页面上 | 按未失败处理，等它把剩下的装载走完 |
| WebRTC 策略 | `setWebRTCIPHandlingPolicy` 是 WebContents 的方法，不是 Session 级 | §7.2 写在分区上，实现落在每个窗口的 webContents |
| 渲染模式 | 软件渲染（用户关硬件加速）、硬件加速加 `--disable-gpu-rasterization`（Windows 默认配置）、全硬件加速三种都跑过 | 主进程三种都可能运行；探针与 `index.ts` 用同一组开关 |

**展示 iframe 的挂载顺序**（M3 展示组件必须照做）

地址给早了，文档会抢在宿主完成布局之前执行，此时视口是 0×0，图表库按 0 宽初始化后不会自己修正。压测用即时文档、各 30 个沙箱 iframe：先给 `src` 再入文档 30/30 视口为 0；先入文档、量出尺寸再给 `src` 0/30。探针夹具里同一问题表现为偶发（协议源多一层异步，约六分之一）。

定案：iframe 先入文档并强制布局，量到非零尺寸之后再给地址；容器没有尺寸时（折叠、隐藏分栏）等 `ResizeObserver` 报出非零尺寸再给。

**字体通道**（M2-1）

- 受控字体经 `cogent-html://<grant>/font/<id>` 交付，CSP 的 `font-src` 只为此多一个 `cogent-html:`；opaque 来源的字体请求带 `Access-Control-Allow-Origin: null`。
- `@font-face` 只在 `cogent-html:` 下由 bootstrap 写入。§8.2 写「默认导出所需字体嵌入页面」，实现不嵌入：三套随包字体（含中文）合计约 24.7 MB，超过 16 MiB 的页面预算。另存的成品按系统字体栈回退，不发注定失败的字体请求，成品字节不因字体而变。
- 字体按需读取并在进程内缓存；打包后从 `app.asar` 内的渲染层构建产物按哈希文件名读取。

**主题桥与随包图表库的桥接脚本**

这是对已批准方案的两处补充，边界不变，提请用户知悉：

1. 页面侧的**主题读取桥** `window.cogentTheme`（`get(name)`、`appearance`）与变化事件 `cogent:themechange`，都在 bootstrap 里。§8.2 只说「主题变化只更新变量」，这对 CSS 够用，画布里的图形拿不到 CSS 变量。实测把 `oklch()` 变量字符串直接写进 ECharts 选项：柱子颜色对，但悬停强调时柱子变透明，根 `textStyle` 也不生效。读取桥把颜色解析成 `rgb()/rgba()`，非颜色变量原样给。
2. **随包图表库带桥接脚本**：清单的 `bridges` 按字节数与摘要核验，紧跟在库之后内联，桥接坏了只影响它自己。ECharts 的桥接脚本（`resources/html-render/echarts-theme.js`）登记主题 `cogent` 并提供页面入口 `echarts.initCogent(el, build)`：`build` 返回图表选项，首次与每次明暗切换各调用一次，重建前记下图例选择、缩放窗口、分段筛选与时间线位置并放回，容器变宽时自动 `resize`，返回的句柄转发到当前实例。只登记主题、挂这一个入口，不改库的任何现有接口；库字节本身不变。
   - 键的覆盖面对着库合并后选项里的默认颜色逐项核对，探针按像素比对 12 类图表（柱线、饼、散点、雷达、漏斗、仪表盘、热力、缩放条与工具箱、矩形树图、桑基、K 线、旭日图），深色下库默认的灰阶文字与线条全部被接管；保留的只有数据本身的颜色（K 线红绿、热力色带）。
   - 落在色块内部的标签（矩形树图、旭日图）取页面背景色：色块是相对背景挑过的，背景色的字在明暗两种外观下都读得清。画在色块外面的标签（饼图、桑基、漏斗）取前景色。
   - `color-scheme` 随主题翻转，CSS 的 `light-dark()` 自动跟随；页面不要用 `prefers-color-scheme`，它跟系统不跟应用（这句只在预览出图时成立，展示实例里跟应用走，M5 核正）。
   - 库 6.1.0 登记的动作名是 `legendUnSelect`（大写 S），小写的不存在，派发了也不报错。

**工具说明**（`src/host/runtime/prompts/tools.ts`）：截图等页面不再变化才拍（入场动画控制在 2 秒内或关闭，循环动画截到其中一帧）；图表选项和画布绘制不直接写 CSS 变量或 `oklch()` 字符串；明暗切换靠事件与 `light-dark()`；自己建图表时监听 `resize`。库的随包桥接怎么用由清单的 `usage` 给出，说明文字跟在库后面。

### M2 的证据

- 单测：node 工程 204 个文件、2025 条通过；ESLint 与三端类型检查无报错。
- 真壳探针在三种渲染模式下各跑三次以上，全部通过：中文图表截图（728×740，含主题配色与随包字体）、九宽测量约 2.3 秒、17 种出网尝试零命中、取消 40ms、超时 1.1 秒（探针把期限缩短到 1.5 秒；产品期限 20 秒）、取消与 dispose 后无残留；明暗切换前后图例选择与缩放窗口保持；主题覆盖矩阵 12 类残留为 0；同一页面按浅色外观预览得到浅色配色。
- 未验证：Linux 产品包；真实模型按说明写出的页面质量（M5）。

### M3 对话与阅读

真壳环境同 M2。证据由 `npm run test:html-render-reading`（`scripts/probes/electron/check-html-render-reading.mjs`）产出：起夹具服务供真实的滚动壳、对话流、展示块、专属 IPC 与 preload，Host 换成按引用发放冻结页面的替身；离屏窗口 1400×1000，25 个回合各一块。输入走 CDP：滚轮与移动从主文档会话发，按下、松开与按键要发给每张页面自己的调试会话（`sendInputEvent` 到不了跨站 frame）。

**透明底与主题**

- 对话没有独立的阅读面，正文直接落在外壳渐变上：展示实例的页面根不铺底色（地址带 `cogent-clear-background`，bootstrap 换成去掉根底色的那一份基础样式），页面自用的 `--background` 取外壳渐变的中间色；内容主题自带纸面时块的外壳垫同一张纸。预览截图没有宿主背景可透，登记给预览器的是压成不透明的那一份（`HtmlRenderPreviewTheme`）。
- **iframe 元素必须带与主题同值的 `color-scheme`**（`HtmlRenderPage`）。Chromium 在 iframe 元素与页面根的 `color-scheme` 不一致时，让子帧在画布下铺一层按页面根明暗取的不透明底色（浅色白、深色 `#121212`；`StyleEngine::UpdateColorSchemeBackground`，当时实读 main 分支源码），页面根的计算样式仍是透明，却透不出宿主背景。暗色下页面因此是一整块深色矩形，按像素比对才看得出。
- **明暗切换不闪**：真壳连拍（连拍先于切换开始，缝内外两点取自同一帧截图）两个方向都没有露出不透明底的帧。主题消息与元素明暗的变化在同一次宿主提交里发出，页面在下一帧一起应用。（这一条后来被推翻：机器忙时偶发一帧，修法与出处见 M5「明暗切换的一帧不透明底」。）
  - 教训：要比的点必须取自同一次截图。分两次截图会把切换前后的两帧拿来相比，曾据此判定「切到暗色闪一帧白」并加了「页面确认后再翻元素、过渡期页面根盖底」的协议——它把不一致窗口从零拉长到 100ms 以上，反而真的闪了；撤掉后产品代码回到原样。
- `prefers-color-scheme` 跟系统不跟应用（预览是顶层文档），工具说明要求页面用主题变量或 `light-dark()`。

**滚动、输入与高度**

- 吸底只有一个 owner（滚动壳）。帧内的滚轮与翻页键到不了视口：bootstrap 经桥只报方向，`useMessageScrollerInput` 把它交回同一套跟随意图，块不自己改滚动位置。读者在页面里操作过后 4 秒内页面长高，块放开吸底，读到的位置交给浏览器的滚动锚定。
- 页内 `scrollIntoView` 只滚页内滚动容器与页面自己的视口。
- 只在视口外 800px 内申请授权、挂页面；卸载后按最近上报的真实高度占位（按宽度记，只认同一个宽度 ±1px），重挂时页面报出高度之前不跳。
- 不在视口里的页面被浏览器节流，换宽后收不到自己的尺寸变化：块换宽时由宿主发 `cogent/measure` 请它重量。
- 高度按帧合并并限频（每秒 20 次），超过 20000px 转帧内滚动，主文档不外溢。

**对 M2 冻结件的补充**（边界不变，提请用户知悉）：bootstrap 多一条宿主 → 页面的 `cogent/measure`；页内 `scrollIntoView` 的移植有一处笔误（`window.scrollBy` 的接收者绑错），真壳里页内定位完全失效，已按 T3 原意改正并有用例。

**真壳阅读检查实测出并修掉的缺陷**

| 缺陷 | 修法 |
| --- | --- |
| 高度限频让出一次之后再不上报：定时器到点没有归零，之后的上报以为还有一拍在等 | 到点归零；窗口拉宽时块停在旧高度的实况 |
| 不在视口里的页面换宽后不报高度 | 宿主发 `cogent/measure`；按宽度记高度 |
| 暗色下页面画布不透明 | iframe 元素带 `color-scheme`（见上） |
| 全屏没有接页内 Esc：帧是另一个文档，按键到不了对话文档 | bootstrap 经桥转 Escape，全屏据此关闭，焦点回到入口 |
| 全屏里可选的页面节点引用是空值时崩溃 | 可选引用按「有没有给」判断（单测抓到） |
| 租约泄漏：在途的申请落定在「提交之后、被动效果之前」，清理还没作废它，结果被收下又被随后的清空盖掉 | 申请与持有改在布局阶段完成，落定时核对是否还要；真壳账目 `acquire − release = 挂载的页面数` |

**提请裁决**：`HTML_RENDER_LIMITS.defaultWidth` 是 728（预览默认宽，工具说明写的「宽约 728px」），而实际正文列在 1400 宽的窗口下是 768（`.chat-column`，48rem）。方案批准的是 728，实现保留未改；是否对齐由用户定。

### M3 的证据

- 单测：渲染端 7 个文件 47 条（含把 bootstrap 真跑起来、带 ResizeObserver 分支的主题桥用例），共享合同 3 个文件 90 条，Host 侧可视化的 8 个文件与提示词回归共 71 条通过；三端类型检查与 ESLint 无报错。
- 真壳阅读检查 14 项连续三次通过。正文列 768；透明底按像素核对，缝内外色差浅色 7、深色 5；明暗与用户字体切换不重载（`loads` 不变、不重新申请授权）；对话 400px、窄窗口 420、宽屏 1800 下块宽与页面视口同步；首次可见 220–330ms（滚动到挂上 50–90、页面装载 140–190、回报 35–55）；25 块历史挂载峰值 7、稳定后 7，渲染进程回到 8（页面数加 1），`acquire − release = 7`；5000 条假高度 1.6 秒内收敛、无长任务；全屏缩放 125%、页内 Esc 关闭后焦点回到入口；图片放大显示原字节 360×240；源码视图普通页 36 行、内嵌图表库的大页面只留复制与另存。
- M2 真壳探针在 bootstrap 改动后复跑通过。浏览器入口矩阵共 16 页，新增的夹具页通过；另有 4 页失败（聊天布局、壳布局、子会话定义、子会话过程页），在不含本功能改动的 HEAD 干净导出上失败特征逐字相同，属既有问题。
- 未验证：真实模型按说明写出的页面质量（M5）；Linux。

### M4 完整接线

**查看身份是会话树的根，不是生产会话**（对 §5.2、§6.3、§8.1 措辞的补充，边界不变，提请用户知悉）

- §5.2 写「Host 读取时另核生产会话」，§6.3 写「子会话页面由实际生产会话认领，生命周期归根会话树」。实现按后半句落地：`acquire` 认的查看身份是快照所在树的根会话，主会话与子会话的页面都按它查看；生产会话仍如实记在元数据与目录里（`producerSessionId`），用于收口与回收。
- 原因：子会话不是目录里的会话，没有独立的查看身份（Host 的 `requireSession` 对它回「会话不存在」）。界面本来就是这么用的——过程页走同一条渲染链，`ConversationStream` 读子会话自己的桶，交给回合的身份是父会话（`catalogSessionId`）。协议注释「引用的生产会话」已改成「页面所在会话树的根会话」。
- 树外的身份（别的会话、分叉继承者）要在自己的转录里确实含有这条引用才放行，否则回「该可视化不属于此会话」。

**分叉继承目前没有产品入口**：`session.create` 没有 fork 参数，「分叉」只存在于子会话的 `fork: true`，而子会话不是查看身份。所以上一条里「按转录放行树外身份」的分支现在只有单测证据，按 §6.3「不得删掉其他存活分支/会话仍引用的快照」保留，供会话级分叉接入时使用。

**来源会话删除后的继承者**：`locate` 原先只要根会话已删就一律回「不存在」，连被保留下来、别的会话仍引用的页面也看不了。改成只拒绝已删根会话自己的身份，其余查看者按各自的转录核对（`service.ts` 的 `locate`）。审查发现，单测覆盖；按上一条，当前没有产品路径能走到。

**子会话的发布链路**（`child-bridge.ts`）

- 工具面是父工具面与类型的交集：只读的探索类拿不到这两个工具，父会话有也不行；没有桌面执行器时子会话同样不声明。
- 引用在子转录提交之后才随 `toolEnd` 放出。pi 的 `_persist` 是同步追加（实读 `session-manager.ts:1173–1190`），提交回调返回时条目已在文件里；用例在 `toolEnd` 到达的那一刻读子转录文件核对。
- 提交确认没过（转录里的结果与发布内容不一致）：`toolEnd` 按未发布收口，不带引用。发布途中被中止：不发布，字节回收，`toolEnd` 是真实的未发布原因。

**压缩、对账与迟到回执**（完整链路实测）

- 发布回合被 L2 摘要后，模型上下文里的工具结果换成了摘要；历史投影仍带着引用（界面上的块不因压缩消失），重启对账按转录全文核引用，页面不回收。
- 启动对账：发布中途崩溃留下的孤儿目录（没有元数据）与「已发布、转录未提交」的快照（元数据完好、没有转录提到它）都回收；仍被引用的快照在没有租约的情况下保留。
- 重启前的租约不属于新一代：迟到的释放不认也不报错，不影响新的查看。迟到的执行器回执（请求已结束或没有这个请求）回 `accepted: false`，不算错误。

**预算只有单测证据**：1 GiB 上限要在真实链路上写满才能碰到，成本与收益不成比例；逻辑与真实存储的记账由 `service.test.ts` 覆盖。

### M4 的证据

- 单测：`child-bridge.test.ts` 39 条（新增 5 条：真实发布归父树、工具面求交、无执行器、提交确认不一致、中止），`html-render-turn.render.test.tsx` 7 条（新增过程页按根会话身份申请授权），`service.test.ts` 14 条；三端类型检查与改动文件的 ESLint 无报错。
- 完整链路 `tests/integration/html-render.test.ts` 5 条连续三次通过（真构建 Host + pi 工具循环，只在模型端点与桌面执行器两处造假）：
  - 带桌面目录的 Host 向模型声明这两个工具，重启为无壳后都不声明；
  - 主会话：预览截图以 PNG 字节进入模型的下一次请求，三次模型请求（预览 → 发布 → 收尾），执行器收到的是带主题样式的冻结页面，引用带四档宽度测量，回执不把页面回灌进上下文；归属核验、重启对账与迟到回执同上；
  - 文件来源：工作区内的文件发布成功，工作区外的按原文路径被拒（回执带文件名）且不发布；
  - 子会话：用自己的工具实例发布，引用经过程直播到达，按根会话身份可看，子会话 id 回「会话不存在」，别的会话树回「不属于此会话」；删父会话连带整棵树的页面回收，之后拿旧引用查看不复活；
  - 压缩：发布回合被摘要后，下一次请求带摘要标记、不再带发布回执；历史仍有引用，重启对账不回收，页面可看。
- 未验证：预算与分叉继承的真实链路（见上）；Linux；真实模型（M5）。

### M5 验收收口

**授权账目的第二个竞态**（`use-html-render-lease.ts`）

真壳阅读检查按「申请 = 释放 + 挂着的页面数」核账，在「滚到底的瞬间撤掉全部块」时抓到一次泄漏：最后一块的申请恰好在这一刻落定。M3 修的是「申请落在被动效果清理之后」，这次是另一半——结果已到、`setHeld` 已入队，组件在同一拍卸载，React 丢弃那次更新，持有 effect 从未运行，它的清理也就不会退还。修法：申请方记下「已到、未提交」的那份授权（`arrived`），申请 effect 的清理在微任务里核对——组件还在，持有 effect 已接管并清掉记录，什么都不做；卸载了，没人接管，由申请方退还。复现单测在 `render.test.tsx`，修前 0 次释放，修后 1 次。

**性能怎么量**（`npm run test:html-render-perf`）

| 事项 | 定案 | 依据 |
| --- | --- | --- |
| 量在哪 | 滚动帧间隔在真窗口里量（窗口放到屏幕外，不激活、不上任务栏）；逐帧的功能检查留在离屏窗口 | 离屏窗口是软件合成、帧时钟由定时器驱动，后台时整段变慢：空闲基线 p50 17ms，装了 25 块后 p50 30–33ms，50–90ms 的「长任务」是环境产物。逐帧检查要的是 60fps 定帧给的确定时间窗 |
| 怎么比 | 同一段对话去掉全部块就是无本功能的基线；有块、无块交替各扫三遍，取稳定帧 p95 最好的一遍；稳定滚动与装卸附近分开算 | 单遍对照分不清机器抖动与功能代价；全程的长任务被装卸污染，稳定状态只看原地那一段 |
| 基线不干净 | 无块的基线全程 p95 超过 25ms，或卡顿帧（超过 50ms）超过 2% 时回「不下结论」，不算通过 | 机器忙时两边一起抖，有块那边的数字说明不了这个功能 |

**明暗切换的一帧不透明底（已修）**

- 现象：单次切换的逐帧检查，此前 9 次运行里失败 3 次；2026-12-12 修复前最后 3 次运行 3 次失败，各 1 帧（逐帧记录里对上的那一帧缝内是 `18+18+18` 或 `255+255+255`，前后两帧都正常）。切到暗色时块已是 `#121212`、宿主还是浅色；切回浅色时块是白色、宿主还是暗色。此前记的「都出现在机器忙的时候」没有证据（当时没有记录负载），在此更正。
- 定因（按 Electron 40.9.3 所用的 Chromium 144.0.7559.236 发行标签实读，出处见[技术笔记](../技术笔记/能力与通道/对话内HTML可视化.md#验收方法上的取舍)）：页面根的取用明暗与嵌入它的 iframe 元素的取用明暗不一致时，Chromium 在子帧画布下铺一层按页面根明暗取的不透明底。原先页面根写死主题的明暗，与 iframe 元素各是各的来路：元素随宿主的样式重算变，页面根等主题消息走到才变；子帧先合成的那一帧两边对不上。
- 修法：展示实例的页面根写 `light dark`（`bootstrap.ts` 的主题应用段，按「不铺底色」标记区分）。嵌入文档的首选明暗就是 iframe 元素的取用明暗，根的取用明暗等于首选，两边恒一致，铺底的条件不成立。`light-dark()` 与装载不白闪都不受影响。预览与导出不在帧内，照旧写死主题的明暗。T3 在固定提交上也是两边各写各的，这是有意的本地调整（出处见技术笔记）。
- 改后（`npm run test:html-render-reading` 在最终构建上连续 3 轮，18 项全过）：单次切换 6 次（两个方向各 3 次），连拍都跨过切换，不透明底 0 帧；压力项 60 次切换、360 帧，连拍全部跨过切换，不透明底 0 帧。
- 残留（只记录、不判失败）：页面自己画的部分比宿主早一帧换成新配色的，60 次切换里 5 次、每次 1 帧；宿主晚的一帧没有出现。两个文档各自提交，谁先被合成不由产品决定；把消息延后只会把偶发的「早一帧」换成每次都有的「晚一帧」。
- 探针相应改了两处：连拍多拍页面里卡片上的一点，切换前后各取一次稳态，每帧按离哪边近归边（缝色差仍是不透明底的判定）；连拍必须跨过这次切换，否则报失败——这条守卫先抓到的是归边函数自己的两处错。
- 顺带核正一处事实：页内 `prefers-color-scheme` 在展示实例里跟应用走（首选明暗取自 iframe 元素），只在预览出图时跟系统。工具说明原写「它跟系统不跟应用」，已改成「预览截图时它跟系统不跟应用」。执行器探针把两种情形都钉住了（展示：深色 `true`、浅色 `false`；预览：按深浅各出一次图，两次相同）。
- 夹具的一处教训：执行器探针的宿主窗口不出帧，改了 iframe 元素的 `color-scheme` 之后没人重算样式，明暗也就没有推给嵌入文档（推送发生在 `HTMLFrameOwnerElement::DidRecalcStyle`）。夹具改为读一次布局逼出重算；产品的宿主窗口在读者切明暗时照常出帧（阅读探针用真实组件）。

**探针**

- 产品完整链路（`npm run test:html-render-product`）按 §10 原文走全：预览 → 按截图改稿再预览 → 发布 → 子会话自己发布 → 真正重启（同一个 profile 与 `COGENT_HOME` 再起一次进程）→ 关主窗口退出。只有模型端点是替身，在端点一侧核工具声明与截图字节。
- 同一份驱动两种启动：开发构建当 Electron 入口；实包给 exe 带 `--inspect`，经主进程检查口把驱动源码整段送进去求值（检查口的上下文里 `import()` 不可用，驱动不写 `import`）。主窗口放到屏幕外，不激活、不上任务栏。
- 探针自己出过两处空转，都已堵上：控制台报错的记录通道没有核对是否在记（现先打一条探针自己的报错）；重启那一段没调流程就报通过（现两项检查都跑到才算过，驱动在重启后改走关主窗口，退出码由启动器核）。

**打包态的受控字体目录解析错了两层**（实包抓到，开发构建抓不到）

打包时主进程代码整个在 `app.asar.unpacked/out/main`（`asarUnpack: ['out/main/**/*']`，Host 由官方 Node 启动，读不了 asar），渲染层构建产物在 `app.asar/out/renderer/assets`；原解析从主进程目录往上找，还多拼了一层不存在的 `fonts`。开发态先看源字体目录所以没事，单测又把同一个假设写进了断言。修法：打包态取应用根目录下的 `out/renderer/assets`（`app-paths.ts` 的 `resolveRendererFontDirs`），单测改成按真实布局断言，另加一条对着真实构建产物解析的回归（`tests/integration/html-render-packaged-assets.test.ts`）。

**特权通道没有专门的测试钉住**

§10「协议/权限」一行靠两张规则表成立，原有用例逐个点名别的方法，没有覆盖到本功能的条目。补 `tests/shared/html-render-access.test.ts`：展示租约与预览回执不进 renderer 通用代理、不开 HTTP/WS；预览与测量的控制帧对 admin、只读、Guest 与对外委托都不出网络；引用读回时只留清单里的键，路径、授权与页面字节塞不进去。

**打包前的环境问题**（与本功能无关，定因后修在源头）：出包两次被发行审计的 Python `RECORD` 校验按设计拦下——工作树的随包 Python 里多出未登记的 `.pyc`。第一次是 2026-12-09 留下的 192 个；第二次是收口当天 01:07 新写的 54 个，时间落在集成测试运行期间。定向复跑定因：`tests/integration/office-expanded-engines.test.ts` 直接起随包 Python 导入 `pypdf`，没带 `-B`，这一个文件单独跑一次就写下 54 个（PIL、fontTools、cryptography）。修法：该处补 `-B`（同目录的 `office-plugins.test.ts` 与产品路径 `full-office.ts` 本来都禁写字节码），修后同一文件复跑 7 条通过、不再写；[测试](../模块/测试.md#测试边界)的本地环境前提补了这条规则。这是本功能之外的一行改动，提请知悉。两次都用 `node scripts/prepare-toolchain.mjs --offline --replace` 从锁定归档重建后才出包。

### M5 的证据

环境：Windows 11（10.0.26200）、Node 24.14.0、Electron 40.9.3 / Chrome 144.0.7559.236、显示缩放 1.3125；分支 `feat/html-render`，2026-12-12，以下都是最终代码上的结果。

**§10 逐行的证据**

| §10 的行 | 证据 |
| --- | --- |
| Host 定向测试 | `tests/host/runtime/html-render/` 58 条通过（tools 7、service 14、storage 5、retention 5、prepare 8、libraries 6、image 4、bridge 9）：html/path 二选一与相对 cwd、文档开头检查、网络共享/设备命名空间/超长路径在读取前拒绝、图片真实字节、图表库引用内联、缺图与成品页预算、跨会话与子会话授权。「同句柄增长」「链接换根」是来源授权的既有规则，本功能核的是经它取字节（service「文件模式」）与真实 FileService 下的成与拒（完整链路） |
| 提交与恢复 | service 14 条：三道门、最终确认没过或取消不回引用、落盘后取消照样回收、回合结束仍在等提交的按失败收口、同一个 callId 在两个会话互不干扰、同一次调用只提交一个；child-bridge 39 条里的提交确认不一致与发布途中被中止；bridge 9 条：并发名额、排队取消、超时、迟到回执不收、Host 退出作废；完整链路的重启对账与迟到回执 |
| 保留与损坏 | retention 5 条（嵌套目录、归档、损坏转录都算引用源；读不了按不完整保留全部；源目录有链接时无法确认）；storage 5 条（字节被改写、丢失或元数据不符都不回退到源文件；孤儿与损坏保留现场；目录换成链接后不再按快照读）；service 的空闲回收、删会话、被租约占着的字节回收不得删；fork 与级联见「未验证」 |
| 协议/权限 | `tests/shared/html-render-access.test.ts` 3 条：特权方法不进 renderer 通用代理、不开 HTTP/WS，预览与测量的控制帧对 admin、只读、Guest 与对外委托都不出网络，外发引用只留清单里的键；展示协议 10 条（现见 `tests/electron/main/html-render/display.test.ts`，覆盖响应头 CSP、授权失效、子 frame 导航规则）；`ipc/html-render.test.ts` 9 条（只认本窗口当前文档、授权随文档代次作废）与 `trusted.test.ts` 5 条（受信发送方；子 frame 导航交给受控展示协议）；执行器真壳探针核到 HTTP 事实：未知 grant 403、Host 换代 403、释放后 403 |
| renderer 组件 | `render.test.tsx` 13 条、`html-render-turn.render.test.tsx` 7 条、`frame.test.ts` 10 条、`heights.test.ts` 3 条、`theme.test.ts` 10 条：直播到终态 iframe 只装载一次、多次发布按调用顺序、只有页面没有文字的回合、简洁档、严格模式下申请与清理成对、申请结果已到未提交时卸载仍要退还 |
| 注入与内联 | `page.test.ts` 25 条、`markup.test.ts` 60 条（注释、脚本与 template 里的 `<head>` 不是插入点，找不到只缺主题；长页面线性可完成）、`libraries.test.ts` 6 条（摘要不符、含 `</script` 的库不可用并列出可用库）；执行器真壳探针的注入点反例（假 `<head>`、没有 head 的片段） |
| 真壳沙箱 | 执行器探针：6 类 CSP 违规逐条报到（connect-src、frame-src、img-src、script-src 的 eval、style-src-elem、worker-src）；存储、eval、Worker、嵌套文档、弹窗与顶层导航、表单、下载被拦，通知/定位/媒体/剪贴板/全屏被拒；拿不到 Node、preload 与宿主 DOM；17 种出网尝试对本地计数器零命中；执行器页面里没有 `RTCPeerConnection`。WebRTC 的展示路径未测（见「未验证」） |
| 真壳预览 | 执行器探针与 `executor.test.ts` 20 条，数字见下表；默认 728、窄与宽视口、中文与用户字体（四个字面都是 `loaded`）、DPR、首次绘制、控制台报错带回、长页分段（起点 2000、一段 4000）、死循环超时、并发取消、Host 断开 |
| 真壳阅读 | 阅读探针 18 项连续 3 轮，数字见下表。正文列实际是 768，不是 §10 写的 728（见「提请裁决」） |
| 完整链路 | `tests/integration/html-render.test.ts` 5 条；产品链路探针 36 项，开发构建与 Windows 实包各一遍，退出码都是 [0,0]：预览 → 按截图改稿再预览 → 发布 → 子会话自己发布 → 真正重启 → 关主窗口退出；两次预览的截图以 PNG 字节（21 KB、31 KB）进入模型下一次请求，发布回执不带页面字节 |
| 平台与真实模型 | Windows 见下；Linux 实包与真实模型未验证 |

**四关**

- `npm run typecheck`、`npm run build` 通过；`npx eslint .` 无报错；字号检查通过（358 个文件）。
- 测试三个工程分别跑（web 带 `--maxWorkers=4`）：node 205 个文件 2039 条通过（3 条既有跳过）、web 174 个文件 1482 条、integration 46 个文件 145 条。
- `npm run lint` 链在文档检查处报 22 处「链接目标未入库」：本功能的新文件还没有 `git add`（用户没有要求提交）。按既有做法用临时索引副本跑同一个检查，不动暂存区，通过。
- 四关之后只动过一处：给 `office-expanded-engines.test.ts` 的一行加 `-B`，该文件单独复跑 7 条通过。
- 架构地图：`npm --prefix docs/架构地图 test` 2 个文件 30 条通过，`run build` 通过，真 Chrome 的保真检查（14 个视图）无错误。浏览器入口矩阵里本功能的夹具页通过；其余页沿用在不含本功能改动的 HEAD 干净导出上的结论（4 页既有失败，特征逐字相同），没有重跑全矩阵。

**真壳探针**

| 探针 | 结果 |
| --- | --- |
| `npm run test:html-render-electron` | 三种渲染模式各一次，都是 `HTML_RENDER_ELECTRON_OK`：software（探针默认）、composited（产品在 Windows 上的路径）、full。预览 1427–1501ms（产品期限 20 秒）；九宽测量 2252–2488ms（期限 6 秒）；取消 40–41ms；死循环在探针缩短成 1.5 秒的期限下 1106–1111ms 超时回执；中文图表截图 728×740；主题对库默认灰阶的覆盖 12 类残留为 0；出网尝试零命中。主题事实三档一致：展示实例两种明暗下页面根都是 `light dark`，取用明暗、`light-dark()` 与页内 `prefers-color-scheme` 都跟 iframe 元素；预览出图时页面根写死主题明暗，`prefers-color-scheme` 按深浅各出一次图两次相同（跟系统） |
| `npm run test:html-render-reading` | 18 项连续 3 轮 `HTML_RENDER_READING_OK`。缝内外色差浅色 7、深色 5；对话 400px 时块宽 335、窄窗口 420 时 352、宽屏 768；超过 20000px 转帧内滚动；5000 条假高度 1.6 秒内收敛、无长任务；25 块历史挂载峰值 7、渲染进程峰值 12，账目 `acquire − release = 7`；首次可见 286ms（挂上 66、装载 158、回报 62）；连续三块到贴合 400/300/449ms，长任务 0；十张图表的交互长报告（高 4081px）到贴合 679ms，悬停时帧间隔 p95 页面 18ms、宿主 18ms，卡顿帧 0；撤掉全部块后回到基线，窗口销毁后渲染进程归零 |
| `npm run test:html-render-perf` | 真窗口、有无块交替各三遍，基线干净。稳定滚动帧间隔 p95：有块 12ms、无块 14ms，卡顿帧（超过 50ms）都是 0，装卸附近主线程长任务 0ms；全程 p50/p95 有块 14/30、无块 7/15，卡顿帧占比都是 0%；内存两侧相同（渲染进程 1603–1606 MB、9 个进程） |
| `npm run test:html-render-product` | 开发构建 36 项通过，退出码 [0,0] |
| `npm run test:html-render-product -- --packaged` | 实包 36 项通过，退出码 [0,0]，检查清单与开发构建逐项相同 |

**Windows 实包**

- `npm run pack:win` 出包完成，afterPack 审计通过。安装包 `dist/cogent/cogent-0.1.0-win-x64.exe`，520,053,103 字节，sha256 `a6fab9d722ae0c32b65d1d28a11dff0499388c737bc566ef754187df93804ac5`。它由提交 b278e02 加未提交的工作树构建，只作本机验收用，不是发行物。
- 包内静态核对：`resources/html-render` 三个文件与源同字节；5 个受控字体在 `app.asar/out/renderer/assets` 与 `out/` 同字节；主进程分块里是改后的页面根明暗写法与工具说明，旧写法不在。
- 实包链路里：`app.isPackaged` 为 true、版本 0.1.0；Host 由 `resources\runtime\win-x64\bin\node.exe`（v22.23.5）启动；受控字体在 asar 里载入；重启后主会话与子会话过程页的块都重新打开；关主窗口即退出，没有被残留窗口拖住。
- 冷启动冒烟（`packaging/lib/smoke-packaged.mjs`）会弹出可见窗口，本机没有跑。它断言的两件事实包链路都核到了（Host 走随包 Node、关窗退出码 0）；CI 会跑。

**明暗切换**：修法与数字见本节开头「明暗切换的一帧不透明底（已修）」。

**未验证**

- Linux 产品包：本机没有可用的 Linux 构建环境（Docker Desktop 已安装，引擎没有运行；CI 的 `package.yml` 在 ubuntu 上出 deb 包）。本功能的 Linux 实包链路与平台路径没有在 Linux 上跑过。
- 真实模型：没有指定模型，也没有付费调用的授权。验收册的 10 条用例都没有在真实模型上执行；自动桩只证明链路，不证明模型会不会选用、能不能看图改稿、交付时是否重复贴页面。
- WebRTC 出网探针：MCP Apps 与本功能共用的后续项，未排。展示走的默认 Session 没有 WebRTC 策略。
- 预算上限（每根会话树 1 GiB）与分叉继承：只有单测证据，没有可达的产品路径，或成本不成比例（M4）。

**提请裁决**

1. 预览默认宽度 728 与实际正文列 768 是否对齐（M3 已提，实现保留未改）。
2. Linux 实包怎么补：推分支后看 CI 出包，再在 Linux 上跑 `npm run test:html-render-product -- --packaged`；或在本机启动 Docker 引擎后用容器构建（容器里要联网装依赖）。
3. 真实模型验收由谁、用哪个模型执行。

**提请知悉**（对已批准方案的补充，边界不变）：主题读取桥与随包图表库的桥接脚本（M2）、查看身份是会话树的根与分叉继承没有产品入口（M4），以及本节的五件事——授权账目的第二个竞态、明暗切换的修法与 `prefers-color-scheme` 的事实核正、打包态受控字体目录、特权通道的专门测试、打包环境问题的定因（含那一行本功能之外的改动）。
