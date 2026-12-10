# 对话内 HTML 可视化实施方案：源码调研与审批意见

> **最新状态：用户 2026-12-10 放行实施，批次进度以[实施方案 §9](对话内HTML可视化实现.md#9-实施批次与完成门槛)为准。七项条件已按用户裁决并入方案正文，落盘记录见[第 9 节](#9-条件同步落盘记录2026-12-10)。** 第 1–8 节保留审批时的记录；C1–C3、C5 的做法已由裁决确定，以第 9 节为准。
>
> 审批日期：2026-12-10。结论：**有条件通过。**
> 对象：[实施方案](对话内HTML可视化实现.md)，337 行，SHA-256：`C43B898BDC7F9CC32A7A9B247346B6A9F952FAFFCCB36D3E47DF17F89FB5F9A5`。第 1–8 节的方案位置均对应该版本。
> 审批本身只审设计，不实施代码变更；审批时原方案未改动。实读 T3 Code 固定提交与 Cogent 当前接线；没有运行本功能测试、启动应用或调用模型。

## 1. 审批结论与放行范围

方向成立，主路线认可：Host 独占快照、授权、提交与保留，Main 负责浏览执行与展示授权，renderer 只持引用；两个宿主工具沿用 pi 的公开扩展缝；引用只走 Host 签发的 `details`，提交后才投影；载体的隔离先实证再实现。

方案 §2 对 T3 的十项陈述逐条核对后**事实全部成立**，§3 与各节对 Cogent、pi 的前提也没有发现错误。问题集中在三类：单 iframe 载体的隔离在 T3 里没有先例；几处机制只写了目标没写做法；几项本地调整与 T3 的差异没有标明。

需要先补的是七处合同，不是推倒重来：

| 编号 | 级别 | 一句话 | 并入时点 |
| --- | --- | --- | --- |
| C1 | 高 | 隔离探针矩阵与「同策略」的判据 | M1 前 |
| C2 | 高 | bootstrap 如何进入页面未定，且与现有「不在不可信 HTML 中找插入点」的做法相冲 | M1 前 |
| C3 | 高 | 多宽测量与发布的关系写矛盾 | M1 前 |
| C4 | 中 | 直播到终态不重挂要落到容器层 | M3 前 |
| C5 | 中 | 禁 CDN 后图表能力的真实边界没有写明 | M3 前 |
| C6 | 中 | 视口高度单位是硬拒绝还是提示 | M1 前 |
| C7 | 中 | 引用会随会话事件出网络，远端查看器的降级未定义 | M2 前 |

**放行**：C1、C2、C3、C6 并入方案后进入 M1，M1 的 WebRTC 门槛保持为阻断条件；C7 在 M2 前、C4 与 C5 在 M3 前并入。
**尚不放行**：任何实现代码；单 iframe 载体在探针通过前不得表述为已具备的安全能力；M5 的真实模型与平台验收。

## 2. 实读版本与出处

| 对象 | 版本 | 说明 |
| --- | --- | --- |
| T3 Code | [`33035c322f3`](https://github.com/pingdotgg/t3code/tree/33035c322f37549c4f52072fb6ba5a638b3c6549) | 与方案 §2 钉的提交一致；MIT，版权方 T3 Tools Inc.。浅克隆到系统临时目录只读核对，没有改动 `reference/` |
| Cogent | `0e7677e` | 方案 §3 的基线是 `9f136ef` 加当时工作区，其后又进了 3 个提交，行号漂移见 E7 |
| pi | `b4afdddf44e`（v1.5.2） | 与 `reference.lock.json` 的钉板一致 |
| Electron | 40.9.3 | 只核对本机 `node_modules/electron/electron.d.ts` 的类型声明，没有运行探针 |

## 3. 方案 §2 对 T3 的陈述逐条核对

固定版本的出处与事实全部成立。下表只列核对中发现的归属与遗漏，方案已写对的原事实不再重复。T3 行号均指 `33035c322f3`。

| 主题 | 核对结果 | 需修正或补录 |
| --- | --- | --- |
| 工具合同 | 512000 上限、两工具收 `html`/`path` 属实（`tools.ts:19–21`） | T3 的 `height` 是必填（`tools.ts:88–90`），`path` 限绝对路径（`:23–25`），远端 URL 原样加载（`:28`）。方案把 `height` 改为可选并禁 CDN，是本地调整，应标成差异 |
| 调用者权限 | 属实（`handlers.ts:30–55、83–98`） | 无 |
| 快照与本地图片 | 属实（`HtmlRender.ts:393–492、639–699`） | T3 的图片 10 MiB、页面 25 MiB（`HtmlRender.ts:46–47`）；文件模式另有两项检查，见 E3；发布时缺图直接失败（`:633`） |
| 预览闭环 | 属实（`HtmlRender.ts:701–754`、`headlessChrome.ts:572–609`） | T3 没有分段截图，只截顶部至多 4000px（`headlessChrome.ts:590`），`deviceScaleFactor` 固定为 1（`:482`）。方案的 `offsetY`、`capturedTop` 与 DPR 是扩展，见 E2 |
| 预览并非发布闸门 | 属实（`handlers.ts:83–98`、`orchestrationInstructions.ts:27–30`） | 无 |
| 多宽与实时高度 | 九宽、6 秒、上限 20000px 属实 | 测量在 `publish` 内同步等待（`HtmlRender.ts:669`），见 C3 |
| 主题与桥 | 属实（`htmlRender.ts:466–491、516–576`） | T3 的 bootstrap 是扫描后注入不可信 HTML，见 C2 |
| 独立时间线行 | 属实（`session-logic.ts:730–745`、`HtmlRenderFrame.tsx:53–145`） | T3 是统一的顶层时间线行，按工具项序号原位落位，Cogent 的回合两相结构不同，见 C4；引用的信任方式见 E4 |
| 沙箱与联网 | 属实（`BrowserDocumentFrame.tsx:475`、`http.ts:92–94`） | T3 的 iframe 是 `allow-scripts allow-forms` 并带 `allow="fullscreen"`，比方案宽。T3 的展示路径不做任何外联限制，见 C1 |
| 预览网络防护 | DNS 全地址校验与绑定连接属实（`publicProxy.ts:84–99、175–191`） | 「另禁 WebRTC、主框跳转与弹窗」不在 `publicProxy.ts`，见 E1。T3 的模型是放行公网、封内网，与 Cogent 禁外联的方向相反 |

## 4. 方案对 Cogent 与 pi 的前提核对

| 方案断言 | 核对 | 出处 |
| --- | --- | --- |
| `tool_execution_end` 早于真实转录提交，须等 `onMessageCommitted` | 成立。pi 先跑 `afterToolCall`，再发 `tool_execution_end` 与 `message_end`，公开监听之后才 `appendMessage` | [agent-loop.ts:869–959](../../reference/pi/packages/agent/src/agent-loop.ts#L869-L959)、[agent-session.ts:1209–1230](../../reference/pi/packages/coding-agent/src/core/agent-session.ts#L1209-L1230) |
| `model-only` 保证最终工具确认不被嵌套调用绕过 | 成立。`model-only` 只向模型声明，不可被其他工具经 `executeTool` 调用；`report_outputs` 是现成先例 | [types.ts:526–528](../../reference/pi/packages/coding-agent/src/core/extensions/types.ts#L526-L528)、[tool.ts:15](../../src/host/runtime/outputs/tool.ts#L15) |
| 引用经协议记录、`tool.completed`、store 与子会话事件的可选字段贯通 | 成立，几处数据形状同形 | [session.ts:111](../../src/protocol/session.ts#L111)、[flatten.ts:201–210](../../src/renderer/src/stores/chat/flatten.ts#L201-L210)、[types.ts:122–132](../../src/host/runtime/subagents/types.ts#L122-L132) |
| stdout 单帧 64 MiB，HTTP 入站 1 MB、出站缓冲 4 MB | 属实 | [line-splitter.ts:8](../../src/electron/main/host/line-splitter.ts#L8)、[server.ts:50](../../src/host/http/server.ts#L50) |
| 子会话文件源用「根会话 ID 加 `sub-` 回合」映射，不能省回合 id | 属实，省略回合 id 才回落工作区宽根 | [manager.ts:1025–1052](../../src/host/runtime/session/manager.ts#L1025-L1052) |
| 打印器禁 JS，只借鉴生命周期与 stdio 装配 | 属实 | [static-print.ts:8](../../src/electron/main/office/static-print.ts#L8) |
| 主窗 CSP 的 `frame-src` 是固定来源清单 | 属实 | [renderer-csp.ts:43](../../scripts/build/renderer-csp.ts#L43) |
| 回收器目前只管三类目录下的 UUID `.txt` | 属实 | [artifact-retention.ts:7–10](../../src/host/runtime/artifact-retention.ts#L7-L10) |

## 5. 并入方案的条件

### C1（高）：隔离探针矩阵与「同策略」的判据

**方案位置：§1 首发纳入表、§7.2、§7.3、§9 的 M1、§10「真 Electron 沙箱」。**

T3 预览浏览器的禁外联是三层叠加，核心是网络层卡点：全部流量经本地 SOCKS5 代理，`<-loopback>` 让回环也不绕过（[headlessChrome.ts:204–206](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/headlessChrome.ts#L204-L206)）；WebRTC 策略补上代理承载不了的 UDP（`:207–208`，注释原文是 "WebRTC would otherwise send UDP, which no proxy carries"）；再删构造器，因为 ICE 服务器能在代理之外解析名字（`:457–467`）。T3 的**展示**路径没有任何外联限制：iframe 只有 `sandbox` 属性，响应 CSP 只有一条 sandbox 指令（[http.ts:92–94](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/http.ts#L92-L94)）。「展示端也禁外联」在 T3 里没有先例。

Cogent 侧有三个事实：

- 单 iframe 位于默认 Session，默认 Session 由应用窗口与 MCP Apps 沙箱共用（[sandbox-protocol.ts:128](../../src/electron/main/sandbox-protocol.ts#L128)、[app-permissions.ts:1](../../src/electron/main/app-permissions.ts#L1)），没有会话级的网络层卡点。
- `setWebRTCIPHandlingPolicy` 是 Session 级 API（`electron.d.ts:17958`），`src/` 里目前没有任何调用。设在默认 Session 会同时作用于 MCP Apps；现有 MCP Apps 的内层 iframe 本身就是不透明来源的 `allow-scripts` 沙箱，同样没有 WebRTC 约束。
- 现有导航守卫只拦主 frame（[trusted.ts:52](../../src/electron/main/ipc/trusted.ts#L52) 的 `event.isMainFrame &&`），子 frame 自导航目前无人管，与方案「补齐当前 grant 校验」的判断一致。

**要求：**

1. 探针矩阵以 T3 的 live 测试为底（[HtmlRender.test.ts:489–540](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.test.ts#L489-L540)）：本地 HTTP 服务与本地 UDP 套接字各自计数，页面同时尝试 `img`、`iframe`、speculation-rules 预取、`fetch`、`WebSocket`、STUN、`window.open` 与 `location.href` 导航，断言两类计数均为零。另补四项：远端候选指向本地 TCP 监听的 ICE、`dns-prefetch` 与 `preconnect`、`<meta refresh>`、下载。T3 的两条 live 测试不设环境变量即跳过（`:462–463`），Cogent 的不得跳过。
2. 「预览和展示同策略」定义为**观测相等**：两端通过同一套探针。隐藏预览器有网络层白名单，内嵌 iframe 没有，机制不可能相等。
3. 把默认 Session 的共同使用者写进 M1 结论：策略对 MCP Apps 的影响是收益还是回归要记录。M1 的结论对 MCP Apps 沙箱同样成立，作为同一风险登记，不只给本功能加补丁。
4. 隐藏执行器的「网络请求层默认拒绝」要写明覆盖面：`webRequest` 看不到 ICE 套接字。自有分区的 Session 级策略是必需项，经 `webContents.debugger` 在新文档前删构造器是纵深项，T3 用的就是这一对。
5. 预先写出回退载体的成本，即独立受限 Session 的 guest 在进程、滚动、桥接、全屏与主题上的代价。M1 不过即切换，不现场设计。
6. 记录探针环境的 TUN 与 fake-ip 状态。T3 专门检测 198.18.0.0/15 的应答并给出提示（`headlessChrome.ts:548–554`、`publicProxy.ts:34–37`），本次审查所在的开发机正处该环境；STUN 用 IP 字面量，结果标注环境。

### C2（高）：bootstrap 如何进入页面

**方案位置：§4「选择单 iframe 加专属协议响应 CSP」、§7.2、§8.2、§8.3。**

T3 的主题变量、基础样式、高度上报与消息桥脚本是**扫描后注入**不可信 HTML 的（[htmlRender.ts:516–576](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/shared/src/htmlRender.ts#L516-L576)）：先把注释、raw-text 元素与 `<template>` 内容抹成空白，再定位 `<head>`、`<html>` 或 doctype。Cogent 的现行做法相反：MCP Apps 先构造可信 head，不在不可信 HTML 中寻找插入点（[MCPApps.md](../模块/MCPApps.md)、[sandbox-protocol.ts:103–105](../../src/electron/main/sandbox-protocol.ts#L103-L105)）；静态打印用整体包裹（[static-print.ts:15–19](../../src/electron/main/office/static-print.ts#L15-L19)）。

方案否定了双 iframe，理由是没有代理握手需求。但选了单 iframe 之后 bootstrap 必须进入页面，方案没有写怎么进，只写了「bootstrap 注入失效不能成为提权路径」。

**要求：**三选一并落字。

- 扫描注入，即 T3 同款（MIT）：在约定里登记有范围的例外，只用于 bootstrap，CSP 只走响应头，注入失败只表现为无主题或无高度。需移植其线性扫描与抹白逻辑，或重写并证明复杂度。
- 可信外壳加内层沙箱 iframe，即 MCP Apps 同款：撤回「单 iframe」的表述，把第二层 frame 的滚动、高度与全屏成本计入。
- 整体包裹：写明对自带 `html`、`head`、`charset`、`viewport` 标签的页面有何兼容代价。

无论选哪种，都要有「注入点找错不提权」的反例测试，见第 7 节。

### C3（高）：多宽测量与发布的关系

**方案位置：§2「多宽与实时高度」、§5.1、§7.4「多宽预测」、§9 的 M4。**

T3 的测量在 `publish` 内**同步等待**（[HtmlRender.ts:669](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L669)），预算 6 秒，超时只丢 `heights`。每个宽度重新加载一页，并发 3（`headlessChrome.ts:611–638`），并与预览共用并发 2 的信号量（`HtmlRender.ts:496、527`）。

方案写「不阻断发布，不阻塞已受理的用户预览」，而 `heights` 又是已提交引用里的字段。测量如果与发布解耦，结果就进不了提交时的工具结果，需要第二条送达路径，方案没有定义。

**要求：**二选一。

- 首发去掉 `heights` 与多宽预测。真实高度本就优先，正文列宽度基本固定，预测收益有限；引用版本 1 保留该可选字段，首发恒缺省，M4 再评估。
- 采用 T3 同款的调用内测量：把最长 6 秒写进 `html_render` 的时延预算，并说明与 `html_preview` 的并发竞争。

两种都不许出现「测量结果晚于引用提交」的第三种送达方式。建议第一种，它同时缩小 M1 到 M3 的范围。

### C4（中）：直播到终态不重挂要落到容器层

**方案位置：§8.1、§10「renderer 组件」。**

`TurnGroupBody` 的两个相位容器结构不同：直播态把各项包在 `MessageScrollerItem` 里平铺（[TurnGroup.tsx:429–454](../../src/renderer/src/features/home/TurnGroup.tsx#L429-L454)），终态把过程项移进 `RunTrace` 子树，外移项另起组件（[`:492–521`](../../src/renderer/src/features/home/TurnGroup.tsx#L492-L521)）。`SubagentLaunchCard` 就是换相时重挂的现成先例（`:504–506`），对一行无妨，对 iframe 就是重新加载。T3 的可视化行是统一的顶层时间线行，直播与完成后同一套派生（[TimelineAssistantRows.tsx:381–404](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/web/src/components/chat/TimelineAssistantRows.tsx#L381-L404)）。

「稳定 key 使用 `renderId`」是必要条件，不是充分条件：包装元素或父容器变了，同 key 也会重挂。另外决定 15 要求运行中过程各行单行化、上方高度恒定，而可视化块有数百像素高，方案没有写直播态它落在哪。

**要求：**

- 写明可视化块在两个相位里是同一容器下带同一 key 的直接子节点，不进 `RunTrace`，不套不同的包装。
- 定义直播态的落点。建议放在过程列表之后、产物区与工作行之前；终态时过程在其上方收起，块本身不动。
- 验收补「直播发布后继续调用其他工具直到终态：iframe 只加载一次，页内输入与滚动位置不丢」。

### C5（中）：禁 CDN 后图表能力的真实边界

**方案位置：§1「不纳入」首行、§7.2 的 CSP、§7.4 的内联上限。**

T3 允许远端资源原样加载（`tools.ts:28`）。Cogent 首发禁 CDN，CSP 的 `script-src` 只有 `'unsafe-inline'`，`cogent-html:` 不在脚本来源里，随包的库也加载不了。本机 `node_modules` 实测：`d3.min.js` 280,622 字节，`echarts.min.js` 1,121,883 字节，`mermaid.min.js` 3,572,661 字节。内联上限 512,000 字符放得下第一种，放不下后两种；它们只能走不超过 4 MiB 的文件模式，而计划与只读模式下模型没有写文件的工具。

**要求：**方案写明首发「图表」的实际含义，即手写 SVG 或 Canvas，或约 0.3 MB 量级的库内联。是否随包提供钉版本的图表库，经「受控公共基础资源」交付，是产品决定。要做，就同时给出 `script-src` 的精确放行、导出时把库字节内联回自包含 HTML、以及对 16 MiB 页面预算的占用。不做也可以，但 M5 的真实模型验收要按这个边界判。

### C6（中）：视口高度单位是硬拒绝还是提示

**方案位置：§8.2 第三段。**

T3 在 `prepare` 与 `preview` 两处都**硬拒绝** `vh` 系单位（[HtmlRender.ts:116–184](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/apps/server/src/htmlRender/HtmlRender.ts#L116-L184)，调用点在 `:631、717`），扫描连脚本里拼出的样式与 style 属性一起看。错误文案给了理由：帧随页面增高，跟随视口高度的尺寸会一再增长。方案只写「静态扫描帮助报错」。

**要求：**定为与 T3 一致的硬拒绝。它保护的是决定 20 的单一吸底控制器不被反馈环拖死，提示不足以阻止。移植或重写扫描时要覆盖 CSS 注释与字符串、base64 数据里碰巧出现的 `1vh`、CSS 转义，以及 style 属性里的实体解码。「扫描发现不了所有 JS 造样式」的限定保留，运行时的限高与收敛控制不能因此省略。

### C7（中）：引用出网络与远端查看器的降级

**方案位置：§5.2、§7.1。**

`tool.completed` 与 `subagents.stream` 都是 `'session'` 级网络事件（[guest-access.ts:28](../../src/host/http/guest-access.ts#L28)、[`:35`](../../src/host/http/guest-access.ts#L35)），挂在其上的小引用会到达网络页面。网络浏览器加载不了 `cogent-html:`；`htmlRenders.*` 按方案只能是壳内方法，与 `mcpApps.*` 同款（[method-access.ts:143–150](../../src/protocol/method-access.ts#L143-L150)）。

**要求：**明确非桌面查看器对可视化块的降级呈现，即标题加「需在桌面应用查看」的占位，不发请求，不持授权。验收补「网络页收到引用但取不到页面字节、授权 URL 与 Host 路径」。方案已写「事件不泄露字节或临时 grant」，这里补的是用户看得到什么。

## 6. 实施期核对项

不阻断审批，实施时逐项处理。

| 编号 | 事项 | 依据 |
| --- | --- | --- |
| E1 | §2「另禁 WebRTC、主框跳转与弹窗」的出处应改为 `headlessChrome.ts` | `headlessChrome.ts:203、208、300–320、457–479` |
| E2 | 补录 T3 参数：图片 10 MiB、页面 25 MiB、没有分段截图、`deviceScaleFactor` 为 1。Cogent 的分段截图与 DPR 是扩展，须自证 | `HtmlRender.ts:46–47`、`headlessChrome.ts:482、590` |
| E3 | 文件模式是否要求文档以 doctype 或 `<html` 开头、是否拒绝硬链接，方案没有说明取舍。按 Cogent 的文件授权模型决定并写明理由 | `HtmlRender.ts:50、595、618` |
| E4 | T3 客户端按工具名认 `output.htmlRender`，并对 OpenCode 的 `execute` 开例外（[toolOutput.ts:264–276](https://github.com/pingdotgg/t3code/blob/33035c322f37549c4f52072fb6ba5a638b3c6549/packages/shared/src/toolOutput.ts#L264-L276)）；服务端另留内存登记以找回丢失的结果（`McpProviderSessions.ts:323–366`）。Cogent 的 `model-only` 加 `details` 加读取时复核更严，「未引用即回收」是有意区别，写入技术笔记 | 同左 |
| E5 | 消息桥 32 KiB 连带出的图片登记表、字体 ID 与受控资源通道是新机制，T3 直接在消息里传图片 `src`（`htmlRender.ts:368–395`、`BrowserDocumentFrame.tsx:450–453`）。方案应说明为何不用「限长的 data: 图片地址加限频」，或承认这是新增出口并各自带授权测试 | 同左 |
| E6 | 「512000 个字符」写明是 UTF-16 码元还是码点；T3 用 Schema 的字符串长度，即 UTF-16 码元。`title` 的长度上限一并写明 | `tools.ts:19–21、84–87` |
| E7 | §3 的行号在 `9f136ef` 上精确，HEAD `0e7677e` 已漂移：`pi-session-factory.ts` 的三处现为 240–254、440–444、473–475；`child-bridge.ts`、`event-projector.ts`、`kernel-bridge.ts`、`McpAppTab.tsx` 同期有改动。实施前按 HEAD 重取 | — |
| E8 | 子会话装配是一份清单，不是自动继承：`kernel-bridge.ts` 与 `child-bridge.ts` 是两份 `customTools`；`TOOL_METAS` 与 `toolDeclarations()`、父工具面求交、`toolEnd` 事件都要加。`child-bridge` 现在只接了 `settleOfficeTool`，没有接 `onMessageCommitted` | [kernel-bridge.ts:286–359](../../src/host/runtime/session/kernel-bridge.ts#L286-L359)、[child-bridge.ts:468](../../src/host/runtime/session/child-bridge.ts#L468)、[tool-meta.ts:176–184](../../src/host/runtime/tool-meta.ts#L176-L184) |
| E9 | 隐藏窗口截图的平台细节在 M2 逐项记录：`paintWhenInitiallyHidden`、`backgroundThrottling`、是否需要离屏渲染。静态打印的隐藏窗口只证明 `printToPDF` 可用 | `static-print.ts:79–81、94` |

## 7. 须补入的反例测试

| 反例 | 必须验证的结果 |
| --- | --- |
| 页面同时发起 img、iframe、speculation-rules 预取、fetch、WebSocket、STUN、弹窗与自导航 | 内嵌 iframe 与隐藏预览器的本地 HTTP、UDP、TCP 计数全为零 |
| 远端 ICE 候选指向本地 TCP 监听；`dns-prefetch` 与 `<meta refresh>` | 同上；结果标注 TUN 与 fake-ip 状态 |
| HTML 注释、脚本或 `<template>` 内出现 `<head>`；没有 head 的片段 | bootstrap 找错或找不到位置时只缺主题与高度，CSP 仍是响应头那一份 |
| 发布时引用某张不存在的本地图片；图片是改过扩展名的非图像文件 | 发布失败并列出路径；不按扩展名内嵌 |
| 直播发布后继续调用其他工具直到终态 | iframe 只加载一次，页内输入与滚动位置不丢 |
| 网络页收到带引用的 `tool.completed` | 只有占位，取不到页面字节、授权 URL 与 Host 路径 |
| 多宽测量超时，或测量浏览器缺失 | 按 C3 的选择：要么没有 `heights` 仍发布，要么发布失败；不出现晚到的测量结果 |
| 发布与提交之间崩溃；删会话时有在途预览 | 不回成功引用；授权、窗口与候选全部撤销 |

## 8. 本次验证记录

- 实读 T3 `33035c322f3` 的 HTML 工具、渲染服务、隐藏浏览器、公网代理、共享合同、web 承载与时间线、服务路由与测试；实读 Cogent 的内核装配、两座桥、两条投影、回合分组、MCP Apps 沙箱、静态打印、文件授权、回收器、主题、主窗 CSP、协议访问表与 Main 的信任边界。pi 只用于核对事件与落盘顺序。
- 本机核对 Electron 40.9.3 的类型声明，以及 `node_modules` 里三份图表库的字节数。没有运行 Electron 探针，M1 的隔离结论仍为未验证。
- 没有修改实施方案或产品代码。本轮新增本文件，并在[全局队列](全局架构.md)的本方案条目上补了指向本文件的链接。
- 未调用模型，未运行构建或产品行为测试。
- `git diff --check` 通过，新增文件单独做空白检查也没有问题。`node scripts/check/check-docs.mjs` 退出 1，唯一一处错误是全局队列指向本文件的链接目标尚未入库，本文件加入暂存区后即消失；其余输出都是既有文档的行号、篇幅与旧钉板提示，本文件新增的引用没有路径不存在、行号越界、锚点缺失或入口不可达。

## 9. 条件同步落盘记录（2026-12-10）

用户对审批意见作出裁决后，七项条件与文档层面的核对项已并入[实施方案](对话内HTML可视化实现.md)。并入后方案 374 行，SHA-256：`B5B32EC3E57C3705486656989504BB7E102429A97E784B2B2CA2C326C52DBAFD`；同日按用户追问核对 T3 的图表库处理，在 §2 对照表补「图表库」一行，现为 375 行，SHA-256：`518C93F2474C68BF4A54B250E163D88D4848772B5D513D01FE7D25BD7453CB82`。第 1–8 节的对象指纹与方案位置保留为审批时的记录，不再代表当前全文。

### 9.1 用户裁决

| 事项 | 裁决 |
| --- | --- |
| 首发范围 | 完整首发，一步到位，不做最小版；实现时注意逻辑架构与物理架构卫生 |
| C1 隔离 | 先与 MCP Apps 同级；WebRTC 探针单列为两项功能共用的后续项 |
| C2 脚本注入 | 扫描注入，T3 同款 |
| C3 多宽测量 | 调用内测量，T3 同款 |
| C5 图表库 | 随包提供钉版本图表库 |

### 9.2 并入结果与审批文本的差异

- **C1**：原条件要求探针通过才接受单 iframe 载体，并把「同策略」定义为两端观测相等。按裁决改为：展示沿用 MCP Apps 的三层隔离，验收深度同级，「两端观测相等」的要求随之撤回。探针矩阵本身保留，移作两项功能共用的后续项，已在全局队列单列。
- **C2**：三个选项中定为扫描注入。约定里的有范围例外不在本次落盘，约定只写当前实现，实施时再登记。
- **C3**：两个选项中定为调用内测量，`heights` 随引用一次提交。
- **C5**：定为随包提供。库的交付方式按「发布时内联进快照」写入，而不是审批文本设想的运行时资源加导出时内联。这样快照自包含、不随应用升级变化，CSP 也不必增加脚本来源。首发选型建议 ECharts，版本与许可在 M1 登记。**这一处是代为取舍，未经用户单独确认。**
- **C4、C6、C7**：按审批文本原样并入。

### 9.3 实施期核对项的处理

| 编号 | 处理 |
| --- | --- |
| E1、E2、E6、E7 | 已在方案中修正：引用归属、T3 参数补录、单位与 `title` 上限、基线行号 |
| E3 | 定为采纳文档开头检查、不采纳硬链接拒绝，理由写在方案 §6.1。**同样是代为取舍** |
| E4、E5 | 方案各补一句说明与 T3 的有意区别；E5 保留图片登记表与受控资源通道的设计，未做简化 |
| E8、E9 | 写入 M1 到 M3 的工作与门槛 |

### 9.4 本次验证

- 方案整份重写后用 `git diff` 逐块核对，发现并改回一处抄写带入的非预期变化（M5 四关命令的写法）；其余改动都是上述并入内容。
- 没有修改产品代码，没有运行本功能测试或 Electron 探针，没有调用模型。M1 的同级检查与共用的 WebRTC 探针都还没有执行。
- `git diff --check` 通过，本文件单独做空白检查也没有问题。`node scripts/check/check-docs.mjs` 退出 1，3 处错误同类，都是这三份文档指向本文件的链接目标尚未入库，本文件加入暂存区后全部消失。其余 60 行是既有文档的行号、篇幅与旧钉板提示；新增的 `#72-页面执行` 锚点已校验，本文件内的锚点按同一规则核对无误。
- 用户追问 T3 的图表库后，补读固定版本的 `tools.ts`、`htmlRender.ts`、`http.ts`、`docs/user/html-renders.md` 与锁文件：T3 不带图表库，工具说明只要求页面自包含、远端 URL 原样加载。方案 §2 据此补「图表库」一行，对照列写明 Cogent 随包内联是有意的本地调整；C5 的裁决与 §6.1 的交付方式不变。补行后 `git diff --check` 通过，文档检查仍是同类的 3 处错误。
