# 原生 `web_search` 与 `web_fetch` 实施方案

> 2026-12-31 修订。**M0 网页正文读取已实现，自动化回归通过，实机验收待补。** M1a、M1b 和 M2 均未实施。当前可以直接读已知网址，原生关键词搜索仍在计划中。

## 0. 用户体验与分流

**已知网址可以直接读取，无需搜索账号。** 普通公网、企业内网和本机网页在受信桌面会话免逐站询问。下表和流程图中的 `web_search` 为后续设计。

| 用户要做的事 | 拟议路线 | 预期结果 |
| --- | --- | --- |
| “读一下这篇官方文档” | 已知网址 → WebFetch | 本机匿名读取，无需搜索源或搜索密钥 |
| “看看内网 Wiki 和本机预览页是否一致” | WebFetch 分别读取两个网址 | 保留内网短主机名、本机端口和原始 HTTP 协议，均不弹窗 |
| “查最新版发布说明并核对原文” | WebSearch → 返回标题、摘要、链接 → 按需 WebFetch | 只要链接或摘要足够时直接回答。需要核实细节才读原文 |
| “去我登录的 OA 查报销进度” | 桌面主会话按已有授权使用浏览器 | 登录、脚本渲染、点击、填表与截图沿用浏览器能力 |
| 没有搜索源、搜索失败或额度耗尽 | 说明缺口，已有网址仍可单独读取 | 不自动换账号、换厂商或启用付费接口。用户明确要求时才走浏览器搜索 |
| 禁用原生联网、目标受保护或调用方无权 | 停止相应调用 | 不自动改用 Shell、浏览器、MCP 或其他服务绕过限制 |

```text
用户提问 → 现有依据足够 → 直接回答
         ↓ 需要外查，Host 核对本轮调用方和可用工具
         ├─ 已有网址 → web_fetch → 检查目标 → 直连或企业代理 → 读取并引用正文
         │                        └─ 目标受保护 → 停止
         ├─ 只有关键词 → web_search（规划中）→ 用户指定的搜索源，或当前通道已启用的托管搜索
         │                          ├─ 摘要足够 → 引用搜索来源
         │                          ├─ 需要核对原文 → 取网址走上面的 web_fetch
         │                          └─ 来源不可用或额度耗尽 → 说明缺口，不换源
         └─ 需要登录或交互 → 桌面主会话沿用浏览器权限
```

## 1. 现状与接入点

Host 已接入 [`web_fetch`](../模块/工具系统.md#原生网页读取)，可通过「设置 → 常规 → 权限 → 允许原生网页读取」控制。`web_search` 目前仅在部分类型和可选工具列表中预留名称，尚无原生搜索提供方。已配置的搜索 MCP 仍按原工具名和原审批策略使用。

| 接入点 | 后续搜索如何复用 |
| --- | --- |
| `src/host/runtime/web/runtime.ts` 与[工具同步](../../src/host/runtime/session/extension-bridge.ts#L202-L224) | 在抓取注册表旁增加搜索注册表，分别计算可用性。没有搜索源也能读取已知网址 |
| [主体判断](../../src/host/host-main.ts#L289-L296)、[提交与续写](../../src/host/host-main.ts#L701-L704)和[权限裁决](../../src/host/runtime/session/interaction-broker.ts#L270-L341) | 复用本轮调用方与执行时复核。映射 MCP 时以实际服务和工具名审批 |
| [MCP 目录与调用](../../src/host/runtime/mcp/runtime.ts#L576-L605)、[工具桥](../../src/host/kernel/cogent-mcp-extension.ts#L75-L107) | 由 MCP 模块管理连接、信任、工具可见性和凭据 |

## 2. 主参考与取舍

2026-12 实读本地源码。pi、DeepSeek Harness、ZCode、Pi-meme 版本见 [reference.lock.json](../../reference.lock.json)，T3 Code 取本次本地检出版本。以下为源码和文档核对，未实测各产品的弹窗次数。

| 设计问题 | 主参考与出处 | Cogent 的选择 |
| --- | --- | --- |
| 搜索与抓取如何独立运行 | DeepSeek Harness `841f76d3c519` 的 [双注册表](../../reference/deepseek-harness/packages/web/web/src/index.ts#L115-L148)、[按模型通道选择](../../reference/deepseek-harness/packages/web/web/src/index.ts#L229-L272)、[默认装配](../../reference/deepseek-harness/packages/bundle/base/cordis.patch.yml#L481-L523) | Host 分开注册和选择提供方。抓取默认在本机完成。搜索源缺失不影响抓取 |
| 服务商是否支持搜索 | ZCode `a4b4445141eb` 的[能力判断](../../reference/zcode/apps/zcode-cli/packages/core/src/runtime/methods/config.ts#L286-L291)、[模型编辑项](../../reference/zcode/packages/ui/src/settings/model-provider-section/ProviderModelMetadataDialog.tsx#L332-L351)、[协议适配](../../reference/zcode/apps/zcode-cli/packages/adapters/src/model/tool-transform.ts#L263-L281) | 按实际通道、协议、模型和配置判断。Anthropic 兼容协议也可以连接其他厂商。保留能力判断，省去 [WebFetch 文档域名预批](../../reference/zcode/apps/zcode-cli/packages/core/src/permission/service.ts#L235-L251)及陌生站点确认 |
| 托管搜索请求 | DeepSeek Harness 的[独立 Messages 请求](../../reference/deepseek-harness/packages/web/web-search-deepseek/src/provider.ts#L231-L280)与[结果解析](../../reference/deepseek-harness/packages/web/web-search-deepseek/src/provider.ts#L149-L182)。ZCode 的[辅助请求与流式适配](../../reference/zcode/apps/zcode-cli/packages/core/src/tool/handlers/websearch.ts#L75-L131)补充多厂商差异 | 由普通 `web_search` 工具发起独立的模型请求。主对话不声明厂商服务端搜索工具。首个适配器处理 DeepSeek 官方通道的非流式响应，智谱等按实际协议选择流式或非流式 |
| 搜索次数与费用 | DeepSeek Harness 的[每批查询上限](../../reference/deepseek-harness/packages/web/tool-web/src/search.ts#L22-L25)、[按查询发请求](../../reference/deepseek-harness/packages/web/tool-web/src/search.ts#L279-L293)和[单请求搜索上限](../../reference/deepseek-harness/packages/web/web-search-deepseek/src/provider.ts#L43-L47)。ZCode 的[动态工作流子智能体预算](../../reference/zcode/apps/zcode-cli/docs/design/v2/tool/13-websearch.md#L133-L143)和[发送前扣减](../../reference/zcode/apps/zcode-cli/packages/bootstrap/src/app/workflow-driver-web-search-budget.ts#L38-L55) | 采用 DeepSeek Harness 的分层限制，给自动化子任务单独设预算。[Claude Code](https://code.claude.com/docs/en/tools-reference#session-search-limit)按交互会话累计工具调用，计数范围不同。普通主会话允许多轮查证，按次收费的来源单独控制费用 |
| 调用与回传 | pi `145f6b3a1f92`（v1.12.0）的[工具循环](../../reference/pi/packages/agent/src/agent-loop.ts#L267-L287)、[执行前钩子](../../reference/pi/packages/agent/src/agent-loop.ts#L737-L752)、[默认工具转换](../../reference/pi/packages/ai/src/api/anthropic-messages.ts#L1826-L1859)、[请求钩子](../../reference/pi/packages/ai/src/api/anthropic-messages.ts#L809-L812)和[事件钩子](../../reference/pi/packages/ai/src/api/anthropic-messages.ts#L858-L859) | 默认工具链缺少完整的托管搜索和引用处理。虽可用钩子适配，独立请求便于隔离上下文、稳定主对话提示前缀、统一多源结果，无需改 pi 内核。`tool_search` 仍只查工具定义 |
| 多来源结果展示 | T3 Code `fd46a5b5e356` 的 [Codex 搜索事件](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L6690-L6704)、[Claude 来源投影](../../reference/t3code/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts#L8681-L8739) | 统一展示来源和进度，明确区分只搜到摘要、已读取正文、读取失败 |

公开资料提供了几种不同的权限和计费做法。

- [Claude Code](https://code.claude.com/docs/en/tools-reference#webfetch-tool-behavior) 按模式和域名裁决，[OpenClaw](https://docs.openclaw.ai/tools/web-fetch) 默认拦截私网并检查跳转。Cogent 采用逐跳核验，按用户选择允许普通内网网页。
- [Codex 配置](https://learn.chatgpt.com/docs/config-file/config-reference)区分托管搜索与本机网络权限。关闭某个工具只约束该工具，企业整机断网需单独的网络策略。
- [DeepSeek 计费说明](https://api-docs.deepseek.com/zh-cn/guides/search/#billing)区分模型托管搜索与独立 Search API。前者只计模型 Token，后者按成功请求计费。参照版本可能随模型切换[自动选择独立 API](../../reference/deepseek-harness/packages/web/web/src/index.ts#L57-L67)，Cogent 只使用用户已授权的来源。
- [智谱标准搜索](https://docs.bigmodel.cn/cn/guide/start/pricing)有按次计价，[Coding Plan 的搜索 MCP](https://docs.bigmodel.cn/cn/coding-plan/overview)消耗套餐积分。兼容 Messages 通道另核实际合同。[Anthropic 官方搜索](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool)同时计搜索和模型用量。兼容同一协议的服务可能采用不同计费规则。

## 3. 核心设计

### 3.1 搜索与抓取独立装配

`WebRuntime` 已装配本机匿名抓取。下列接口描述接入搜索后的目标形态。模型判断需要哪些资料，Host 负责来源选择、权限、限流、取消、用量与结果。M1a 起，满足条件的主对话和子会话各自只看到一个普通 `web_search`，厂商服务端搜索声明只进入辅助请求。

```ts
export interface WebSearchProvider {
  readonly id: string
  readonly label: string
  readonly backingMcp?: { serverName: string; qualifiedName: string }
  ready(ctx: WebReadinessContext): boolean
  search(input: WebSearchRequest, ctx: WebCallContext, signal: AbortSignal): Promise<WebSearchResponse>
}

export interface WebFetchProvider {
  readonly id: string
  ready(ctx: WebReadinessContext): boolean
  fetch(input: WebFetchRequest, ctx: WebCallContext, signal: AbortSignal): Promise<WebFetchResponse>
}
```

- `ready` 仅读取生效配置、调用主体、模型通道、凭据可用状态和 MCP 目录，不发探测请求。每轮应用模型选择后同步活跃工具和[动态提示段](../../src/host/runtime/prompts/sections.ts#L59-L83)。无搜索源时撤下搜索及其指引，保留可用的抓取。提示段沿用固定顺序，不写入日期、预算余额等易变值。
- Host 在审批前绑定本次调用的主体、工作区、来源、端点、账号引用及适用的预算。`WebCallContext` 由 Host 构造，模型无法改变这些选择。发送前复核当前授权、调用存活状态和来源。期间换账号、换端点或撤权则停止本次调用，不把旧凭据送往新端点。
- 原生联网关闭时撤下两项工具和对应提示，执行入口同步拒绝新请求。独立配置的 MCP、浏览器与 Shell 保持原权限。关闭此功能只约束原生联网工具。

### 3.2 WebSearch 按已授权来源搜索

**来源选择**优先采用用户显式指定的服务。已选来源不可用时说明原因，不回退到默认来源。未指定时只考虑当前模型通道的托管搜索。每次调用只走一个来源。搜索失败、超时、限流或额度耗尽都不自动换账号、换服务或改用付费 API。

| 判定 | Host 需要知道什么 |
| --- | --- |
| 是否支持 | 实际端点、协议、模型、工具版本和响应格式均有适配。官方端点按已核实能力识别。自定义端点可显式声明能力，不能单凭模型名、兼容协议或勾选框推定可用 |
| 是否授权 | 当前账号可用，用户允许在该通道使用搜索。额外按次收费的来源必须主动选用。切换通道后重新判断，不继承另一账号的授权 |
| 如何结算 | 区分模型 Token、按次收费与套餐额度。费用不明时默认不自动启用。费用归属用户配置的账号，Cogent 不内置付费密钥、不垫付费用 |

**M1a 采用旁路单发（side request）接入模型供应商托管搜索。** 主模型调用普通工具后，Host 使用当前通道授权给指定端点的凭据，按查询单独发起辅助模型请求，由厂商服务端执行搜索。只发送必要指令、查询、过滤条件和工具参数，不附带原会话、项目文件、内网正文或本机路径。查询本身也不得夹带这些内容或凭据。用户限定只查内网时，禁止改发公网搜索源。

1. 首先适配 DeepSeek 官方 [Anthropic 兼容 Messages 接口](https://api-docs.deepseek.com/zh-cn/guides/anthropic_api/)，参照[凭据与端点绑定](../../reference/deepseek-harness/packages/web/web-search-deepseek/src/provider.ts#L95-L104)。使用 `web_search_20250305`，限制输出 Token，禁用该辅助请求的思考，拒绝鉴权请求跳转。其他通道不依赖 DeepSeek 账号，也不会自动转发给 DeepSeek。
2. 每条查询发起一次辅助请求，服务端可在该请求中多次搜索。上限由各供应商适配器按协议设置。DeepSeek 官方通道参照 DeepSeek Harness [传入 `max_uses`](../../reference/deepseek-harness/packages/web/web-search-deepseek/src/provider.ts#L239-L247)，默认 `max_uses=5`，仅作用于该请求。其他厂商分别核实工具版本、次数限制、流式或非流式返回、取消和用量字段。超时或取消后不自动重发，需要续请求才可完成时标明结果不完整。
3. 从 `web_search_tool_result` 提取可引用的结果，按 URL 关联引用片段。检查响应体中的工具错误，即使 HTTP 为 200 也可能失败。缺少结构化结果块按搜索失败处理，有效结果集为空时报告未找到，部分完成时列出缺项。模型自行生成的段落不能充当搜索证据。
4. 参照[辅助请求用量入账](../../src/host/runtime/session/title-coordinator.ts#L62-L74)，单列搜索辅助请求的模型、Token、实际搜索次数、套餐消耗和额外费用，纳入[现有总账](../模块/用量与成本.md)。主对话用量不重复累加。按供应商回执区分尝试与计费次数，缺失值记为未知，不能按预算或返回条数推算费用。

**M1b 接入用户指定的 MCP 搜索工具。** 只接入有明确参数与结果映射的工具。其他 MCP 仍按原名使用，不自动猜测哪个服务能搜索。

- 在现有 MCP 服务配置中选择来源，绑定当前作用域、`serverName`、`qualifiedName` 和参数合同。先根据父子会话实际可用工具算权限，再对[模型声明和延迟目录](../../src/host/kernel/cogent-mcp-extension.ts#L113-L192)及[子会话目录](../../src/host/runtime/session/child-bridge.ts#L278-L289)去重。只在映射生效时省略原始声明，不把原工具改成 `hidden`。
- 以底层完整工具名、映射后的参数及原始元数据进入[原 MCP 审批](../../src/host/runtime/session/interaction-broker.ts#L270-L338)，沿用计划模式、会话授权和撤权规则。无需二次 Web 审批。调用仍由 [MCP 运行时](../../src/host/runtime/mcp/runtime.ts#L585-L605)负责连接、信任、鉴权、取消和错误处理。排队后再次核对绑定，禁用、隐藏、信任撤销或合同变化立即使映射失效。
- 逐个检查底层 `qualifiedName` 是否满足[有效工具范围](../../src/host/runtime/subagents/policy.ts#L99-L125)和[允许与排除规则](../../src/host/runtime/subagents/policy.ts#L44-L52)，包括 `tools`、`disallowedTools`、`mcpServers`。`mcpNarrowed` 或服务器名都不能单独证明获准。`explore` 默认无普通 MCP 工具权限，不能借映射获得。

**M2 按需接入独立搜索 API。** 有具体厂商需求时增加提供方，单独适配认证、请求、结构化响应和计费。凭据复用现有安全存储并与模型密钥分开，用户在对应服务配置中明确选用后生效。未配置时不接管其他通道。

**搜索次数与费用分开管理。** 一次 `web_search` 可以包含多条查询。工具调用次数、查询条数、服务端搜索次数和返回结果条数分别统计。

| 适用范围 | 执行规则 |
| --- | --- |
| 普通主会话 | 不设固定的任务级搜索次数上限。模型按证据是否足够决定是否继续查询。重复调用且结果不变或工具连续失败时，复用[主循环软提醒](../../src/host/runtime/session/guardrails.ts#L125-L133)，提醒模型调整策略或说明阻塞 |
| 自动化子智能体 | 每个自动化子任务有独立的防失控预算，按发出的查询条数累计。批量按条计，续写或重新激活同一任务不重置。预算不足时只发送额度内的查询，列出未完成项，使用已有证据收尾 |
| 按次收费的搜索源 | 单独取得用户授权并按来源和账号执行费用上限。主会话和子任务共用该付费额度。依据实际计价单位在并发发送前预留可能产生的费用，回执到达后按实际用量结算。结果不明时暂不释放额度，超出授权范围不发请求、不换源 |

**各来源共用查询和返回格式。** 参考 [DeepSeek Harness 的批量合并](../../reference/deepseek-harness/packages/web/tool-web/src/search.ts#L256-L319)和 [ZCode 的域名过滤](../../reference/zcode/apps/zcode-cli/packages/contracts/src/tools/websearch.ts#L12-L107)。查询隐私与内网限定适用于所有来源。工具说明要提示批量查询可能发生多次请求和计费。

- 每次调用的 `queries` 可包含 1 至 10 条查询，每条 1 至 300 字符。`allowed_domains`、`blocked_domains` 互斥，最多 20 个纯主机名。提供方无法执行指定限制时在发出前说明并停止。`max_results` 默认 5，上限 10，只控制返回条数。
- 遵循适用的预算与提供方限流规则并发查询，按规范化 URL 去重、轮询合并。对每条结果返回标题、链接、摘要（最多 800 字符）、可选发布日期、服务来源和截断状态。按[外部内容提示](../../reference/deepseek-harness/packages/web/tool-web/src/trust.ts#L7)标为不可信资料，明确“仅搜索摘要，未读原文”。需要核对时另调 WebFetch。

### 3.3 WebFetch 直接读网页

已知网址和搜索结果中的网址走同一条读取路径。现有[读取范围、正文预算和数据去向](../模块/工具系统.md#原生网页读取)、[技术取舍与端口同步](../技术笔记/能力与通道/工具系统与审批.md#原生网页读取)保持独立。搜索只返回摘要时标为“未读原文”，仅在 WebFetch 实际取得正文后更新阅读状态。

### 3.4 权限、调用入口与子智能体

搜索沿用 M0 对[宿主身份和调用入口](../../src/host/host-main.ts#L289-L296)的区分。只在模型通道、用户授权、计费规则和当前工具范围均允许时提供 `web_search`。

| 调用范围 | 处理 |
| --- | --- |
| 桌面会话 | 在[审批桥](../../src/host/kernel/pi-session-factory.ts#L555-L594)识别实际工具身份。内置 WebFetch 与非 MCP 的已启用 WebSearch 按 `read` 处理，`ask`、`autonomous`、`auto` 均免逐次确认。MCP 映射保留原审批，无域名预批或重复 Web 弹窗 |
| 无头及外部入口 | 无头 stdio 仅显式启动配置启用后可用，执行同样的目标检查。Guest 始终禁用，HTTP 与对外 MCP 首期默认关闭。无交互时不能代批其他工具 |
| 续写、复用与执行 | 在 `StreamingState` 保存当次主体。首次模型请求前、[续写](../../src/host/runtime/session/run-coordinator.ts#L898-L936)、自动续跑和子会话激活时核对来源并同步工具，执行前再次检查。后续调用不能凭上一轮桌面身份取得权限 |
| 计划模式和 `explore` | 仅在父会话和当前模式均允许时提供。搜索和抓取已列入[可选工具](../../src/host/runtime/subagents/policy.ts#L61-L73)，缺少来源不妨碍启动。M1b 仍须核对底层 MCP 工具权限 |
| 其他工具 | 浏览器、Shell、MCP 继续按[原审批与权限](../模块/审批与权限.md)运行。不因名称相同就把外部工具归为内置只读操作 |

## 4. 配置、界面与打包

### 配置归属

- **网页读取开关**已按[业务配置](../模块/业务配置.md)落地。接入 M1a 时同步更新开关名称、说明和设置搜索词，明确原生搜索也受此开关控制。托管搜索仍需单独判断通道支持、授权和结算。
- **搜索来源**沿用[模型定义与摘要](../../src/protocol/models.ts#L35-L129)、[模型编辑弹窗](../../src/renderer/src/features/settings/models/ModelDialog.tsx#L346-L392)及 [MCP 服务配置](../模块/MCP座.md)。分别展示通道能力、用户授权和计费说明。按次收费时，在对应来源配置中设置费用上限。由 Host 求值并刷新工具，渲染层只提交选择与展示结果。首发不新增「联网与搜索」分区、域名白名单页、联网审批档位或单独的费用管理页。

### 工具展示与诊断

- M0 已向 [`ToolCallRecord`](../../src/protocol/session.ts#L118-L163) 和 [`tool.completed`](../../src/protocol/registry.ts#L234)接入 `webResult`。后续搜索复用实时与历史展示，标明来源、脱敏查询、摘要、可点出处及部分失败。抓取成功不能当作模型已收到正文。
- 搜索辅助请求需覆盖主子会话、请求、分片、终态和错误的诊断脱敏。只记录必要状态、耗时和用量，不重复记录原始查询、正文或鉴权信息。

### 打包与依赖

M0 已将 `turndown`、`@joplin/turndown-plugin-gfm`、`@mixmark-io/domino` 列为直接依赖并在[主进程构建](../../electron.vite.config.ts#L143-L151)外置。独立版与 IM3 分发前仍需核对[运行时依赖闭包](../../packaging/lib/runtime-closure.mjs)、许可清单及安装后网页转换。

## 5. 分期实施与验收

### M0 网页正文读取（WebFetch）

已完成实现与自动化回归。可复用的命令、结果及实机步骤见[网页读取验收](../测试用例/会话与对话.md#原生网页读取)。下列项目保留到验收完成，不能仅凭单元测试推定通过。

| 待验范围 | 验收标准 |
| --- | --- |
| 桌面与企业网络 | 在 Windows、Linux 独立版和 IM3 验证普通公网、企业内网短名、仅代理可解析的域名、回环与本机预览。三档权限下免逐站确认，未触发搜索，预览页刷新后能看到修改 |
| 端口与生命周期 | 用受控服务核对五类真实端口在启动、变更、重启和释放复用时的登记。可识别的保护目标请求为 0，他机普通同号端口可读。元数据用桩模拟 |
| 内容与资源 | 核对打包后编码与 HTML 转换，验证异常压缩、并发、限额、取消与超时的清理。验收转存回读和回收、无 `read` 或写盘失败时的截断，内部路径不成为用户文件链接 |
| 跨入口与诊断 | 核对主子会话、计划模式、`explore`、续写、Guest、HTTP 和对外 MCP 交替使用。受限入口请求为 0，强制关闭生效。检查错误与诊断中的测试标记、取消后的展示，确认其他工具权限未变 |

### M1a 模型供应商托管搜索（首个适配 DeepSeek 官方通道）

- M0 通过后先用 DeepSeek 官方通道验证托管搜索。对照主请求与辅助请求，主对话的搜索入口只有普通 `web_search`，辅助请求只含必要查询信息。验证凭据与端点绑定、撤权和模型切换。未配置或费用不明时不自动探测，切到其他供应商后不向 DeepSeek 发送搜索请求。
- 用可控回执覆盖有效结果、空集、缺块、HTTP 200 内含工具错误、部分失败、超时和取消。验证域名过滤、URL 去重、批量合并、辅助 Token 和实际用量入账。失败不自动换源。
- 验证单批 10 条查询可执行，11 条在发送前拒绝。普通主会话完成超过 5 次搜索后仍能继续核对新来源。核对 DeepSeek 的单请求上限、其他通道独立适配和 `max_results` 分别生效，重复无进展时触发原有软提醒。
- 验证自动化子任务各自计数、续写和重新激活不重置、并发不超额。用模拟按次收费来源验证主子会话共享费用上限，未授权或额度不足时不产生超额请求。
- 智谱、Anthropic、OpenAI、Gemini 按需求逐家验证协议、授权、结构化证据和结算，再启用相应适配。接口兼容性和套餐权益均不可从其他通道推断。

### M1b MCP 搜索（用户指定工具）

验证用户显式选择、参数和结果映射、原始审批只执行一次、计划模式限制、模型目录去重、目录刷新、禁用、撤权、项目切换和排队期间配置变化。分别测试同一服务器部分工具被禁止、子会话服务器收窄和 `explore` 无普通 MCP 权限。关闭映射后恢复原有工具可见性，不修改用户配置的暴露级别。

### M2 独立搜索 API（按需接入）

有具体服务后再核实凭据归属、费用、限流与返回合同。验证用户未选用时请求为 0，独立密钥不与模型密钥互换，失败不改走其他账号。首发不维护依赖页面结构与反爬行为的搜索爬虫，需要网页交互时沿用已有浏览器。

### 完整任务对照与回退

用相同模型和任务对照 Cogent 改前改后，分别让模型自行完成“核对本机预览与内网文档”“对比多家产品的最新发布说明并核对原文”“通过指定企业搜索服务找资料”。记录实际目的地、弹窗次数、证据准确性、耗时、工具调用次数、查询条数、服务端搜索次数、Token 与额外费用。固定工具调用只验证机制。真实付费调用仅使用用户明确授权的账号与额度。

出现越权、保护目标误访问、凭据泄露或自动切换计费来源时停用受影响的提供方，修复后复测。收益不稳定时保留原有工作流。搜索不可用不影响独立抓取。

## 6. 待验证项

- M0 余项见[实机验收](../测试用例/会话与对话.md#原生网页读取)，包含真实企业代理、Linux、Electron、IM3 和模型自主选用工具的实际收益。
- 自动化子任务的预算数值待用代表任务校准。各账号实际可用性、响应格式、结算与限流须按通道核实，M1b 和 M2 的具体映射待选定服务后验证。
