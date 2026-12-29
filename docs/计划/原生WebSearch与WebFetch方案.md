# 原生 `web_search` 与 `web_fetch` 实施方案

> 2026-12-28 第一版，状态：**规划草案（待用户审阅，尚未批准实施）**。四仓源码均为 2026-12 实读，版本以 [reference.lock.json](../../reference.lock.json) 当前钉板为准：`pi` `b4afdddf44e0`（v1.5.2）、`deepseek-harness` `841f76d3c519`、`zcode` `a4b4445141eb`、`Pi-meme` `7df034c39985`，辅以 Claude Code 与 OpenAI Codex 公开资料。
> 本文区分「已核实事实」「拟议方案」「与参照仓不同的取舍」。审批依据：[AGENTS.md](../../AGENTS.md)。
> 路径缩写：`deepseek-harness` 相对仓库根；`zcode` 的 `core/`、`contracts/`、`adapters/` 依次指 `apps/zcode-cli/packages/core/src/`、`apps/zcode-cli/packages/contracts/src/`、`apps/zcode-cli/packages/adapters/src/`；`pi` 的 `core/` 指 `packages/coding-agent/src/core/`；`Pi-meme` 相对仓库根；Cogent 的 `host/`、`node/`、`protocol/`、`renderer/` 指 `src/host/`、`src/node/`、`src/protocol/`、`src/renderer/src/`。

---

## 0. 目标、定位与与 `browser_*` 的职责边界

Cogent 目前缺少原生轻量联网检索与网页拉取工具：模型若想查一条官方 API 文档或报错信息，要么必须启动笨重且强依赖桌面 GUI 的内置/外部浏览器（`browser_observe` / `browser_verify`），要么只能通过外接 MCP 搜索服务器解决，且内置 `explore` 只读子智能体完全无法联网查文档。

本方案为 Host 补齐原生、无状态、可插拔、带纵深 SSRF 防护的 **`web_search`** 与 **`web_fetch`** 能力，并与既有浏览器工具清晰切分职责：

| 维度 | 原生 `web_search` / `web_fetch`（本方案） | 既有 `browser_observe` / `browser_verify` |
| --- | --- | --- |
| **定位** | 无状态、毫秒/秒级公开网页检索与文档正文抓取 | 有状态、真实 Chromium/Edge 渲染与页面交互自动化 |
| **登录态与副作用** | **绝不携带用户 Cookie / 凭据**；只读 GET | 可复用内置/外部浏览器已登录会话（OA/IM3 业务页），支持点击/填表 |
| **适用场景** | 查报错、查最新 SDK/框架文档、读 GitHub/RFC/技术博客、多条并行调研 | SPA 重度 JS 渲染页、需登录内网系统、表单交互、视觉截图核验 |
| **无头与子智能体** | **支持无头常驻、外部 MCP、Plan Mode 与 `explore` 子智能体** | 仅主会话桌面态可用，受可见浏览器实例约束 |

---

## 1. 现状与接缝

基于 Cogent 当前代码已核实的接缝：

| 接缝 | 已核实事实 | 对本方案的意义 |
| --- | --- | --- |
| SSRF 与 DNS 钉死基础 | [endpoint-policy.ts](../../src/node/endpoint-policy.ts#L1-L122) 已实现 `reserveInternalEndpoint`、`canonicalEndpointAddress`、`assertEndpointAddress`、`assertEndpointUrl`、`fetchModelEndpoint`（DNS 钉死 + SNI + 2 MiB 上限）；[mcp/transports.ts](../../src/host/runtime/mcp/transports.ts#L257-L340) 已实现 `createRedirectGuardedFetch` | **关键差异**：`endpoint-policy.ts` 为支持本地 Ollama/vLLM **刻意放行了回环（`127/8`, `::1`）与 RFC1918 私网段**。`web_fetch` 必须在 `endpoint-policy.ts` 扩展严格 **`publicOnly` 模式**，并在建连后复核 `socket.remoteAddress`，防止模型借网页链接探测本机端口与内网元数据服务（IMDS） |
| 凭据存储隔离 | Main 侧 [credentials/store.ts](../../src/electron/main/credentials/store.ts#L30-L155) 与 [mcp-store.ts](../../src/electron/main/credentials/mcp-store.ts#L22-L83) 使用 `safeStorage` + `0o600` 降级保护；Host 侧 [credentials.ts](../../src/host/runtime/credentials.ts#L15-L54) 的 `CredentialRegistry` 在 `set` 时会把密钥直接推给 `ModelRuntime` | 搜索服务商 API Key（Tavily/Brave/Bocha 等）**不可混入 `ModelRuntime` 供应商命名空间**，需独立 `webSearchCredentials` 域或专用安全存储命名空间，沿用同一 `safeStorage` 准入纪律（[约定 §1.2 第 1/12/25 条](../约定.md#12-常见反模式)） |
| `ToolKind = 'network'` 审批裁决 | [core.ts](../../src/protocol/core.ts#L81) 已有 `ToolKind = 'network'`，但 [interaction-broker.ts](../../src/host/runtime/session/interaction-broker.ts#L261-L291) 当前把 `'network'` 按与 `'exec'` 相同的规则处理：**Plan Mode 直接拦截**，`ask`/`autonomous` 每次询问 | 必须细分只读联网（`web_search` / `web_fetch`）与副作用执行：支持 `domain:<host>` 域名规则与预批公开技术文档白名单，并允许 Plan Mode 透传审批而非一刀切封禁 |
| 主会话与子会话双装配点 | 工具同时在主会话 [kernel-bridge.ts](../../src/host/runtime/session/kernel-bridge.ts#L346-L434) 与子会话 [child-bridge.ts](../../src/host/runtime/session/child-bridge.ts) 装配；内置 `explore` 白名单位于 [definitions.ts](../../src/host/runtime/subagents/definitions.ts#L84) 与 [policy.ts](../../src/host/runtime/subagents/policy.ts#L64) | 接入 `web_search` / `web_fetch` 须同步双装配点与 `explore` 工具白名单；且需支持按配置就绪态动态暴露，避免未配置搜索源时白白消耗首轮 System/Tool Token |
| 大文本落盘与回收 | [tool-spill.ts](../../src/host/runtime/tool-spill.ts#L18-L37) + [artifact-retention.ts](../../src/host/runtime/artifact-retention.ts#L1-L86) | 超长网页正文落盘到会话受控产物目录，返回头尾摘要 + 路径供 `read`/`grep` 细读 |

---

## 2. 调研对照（四仓源码实读 + 主流产品）

### 2.1 四仓源码对照总表

| 维度 | `deepseek-harness` (`841f76d3c519`) | `zcode` (`a4b4445141eb`) | `pi` (`b4afdddf44e0`) | `Pi-meme` (`7df034c39985`) |
| --- | --- | --- | --- | --- |
| **架构抽象与显隐** | **可插拔 `ctx.web` 能力缝**（`packages/web/web/src/index.ts:57-337`, `types.ts:78-208`）：`searchProviders` 与 `fetchProviders` 双注册表，`available()`（同步）+ `ready(llmProvider)`（异步无网络探测）；经 `addWhenRouteReady`（`tool-web/src/readiness.ts:24-75`）按当前路由动态显隐工具 | `WebSearch` 绑定 Anthropic 服务端 `webSearch_20260209`（`core/tool/handlers/websearch.ts:32-190`），不支持时直接隐藏；`WebFetch` 恒定注册（`core/tool/handlers/webfetch.ts:38-274`） | **无 web 工具**；提供 `core/http-dispatcher.ts:1-113`（`EnvHttpProxyAgent`）与 `management-http.ts:1-78`（`fetchWithRetry`） | **无 web 工具**；但 `packages/host/src/plugin-http-broker.ts:9-238` 实现了四仓中最严密的 **SSRF 纵深防护标杆** |
| **`web_search` 契约与调度** | `{ queries: string[] }`（1..10 条批量搜索，`tool-web/src/search.ts:23-64, 256-319`），`Promise.allSettled` 并发执行 + 按 URL 去重轮询合流封顶 10 条，摘要 800 字符上限；内置 `deepseek-official` 与 `deepseek-search-api`（5 QPS 滑窗限流，`web-deepseek-api/src/search.ts:111-131`） | `{ query, allowed_domains?, blocked_domains? }`（互斥校验返清晰错误，`contracts/tools/websearch.ts:12-160`），带 `WorkflowWebSearchBudgetPort` 预算守卫 | 无 | 无 |
| **`web_fetch` 参数与提炼** | 仅 `{ url }`（无 `prompt`）：`turndown` + `@joplin/turndown-plugin-gfm` 直接转 Markdown（`tool-web/src/fetch.ts:26-522`、`web-fetch-http/src/provider.ts:67-225`）；剥离 `<script>/<style>/<noscript>/<template>/<iframe>/<object>/<embed>`、`hidden`、`aria-hidden="true"`、`display:none`；colspan DoS 守卫 + **词法嵌套深度上限 `MAX_CONVERSION_DEPTH = 512`**；5 MiB 响应 / 100k 正文 / 200k 输出 / 30s 超时；拒 PDF/二进制（`WEB_UNSUPPORTED_CONTENT_TYPE`）；非 2xx 正常返回不抛异常 | `{ url, prompt }`（`contracts/tools/webfetch.ts:13-112`）：默认走**二次轻量模型 `model.generateText` 提炼**（非预批站点 125 字符直引上限防版权/注入）；预批站点 + `text/markdown` + `<100k` 走直通快路径；正则剥 HTML；10 MiB 上限 / 60s 超时 / 100k 落盘；**15 分钟 / 50 MiB LRU 缓存**（`webfetch-cache.ts:1-58`） | 无 | 无 |
| **重定向与 SSRF 防护** | 同源重定向最多 5 跳，跨源直接 `WEB_REDIRECT_BLOCKED`（`web-fetch-http/src/policy.ts:13-125`）；**隐患**：本地 HTTP fetcher 实际上放行了内网 IP；代理隔离亮点：`app-boot/src/index.ts:142-227` 禁止项目 `.env` 覆盖代理/CA 环境变量 | `http:` 自动升级 `https:`；同主域（含 `www.` 互转）自动跟随；**跨主机重定向返回非报错 `REDIRECT DETECTED`** 要求模型重调 `WebFetch` 以重走审批（`webfetch-network.ts:64-327`）；`NodeHttpClientAdapter` 虽实现了 `public-egress-policy.ts:25-147` DNS+Socket 钉死，但 `webfetch-network.ts` 未开启该选项 | 无 | **金标准**：仅 HTTPS、拒 IP 字面量、`dns/promises.Resolver({ timeout: 5000, tries: 1 })`、**任意一条 A/AAAA 非公网即全拒**、`keepAlive: false`、固定 `lookup` **且在 `secureConnect` 二次核验 `socket.remoteAddress === pinned.address`**、同源重定向最多 3 跳、剥离认证头、限响应 1 MiB / 头 16 KiB / 并发 4/32 / 30s 超时 |
| **防间接提示注入** | 强制前置 `EXTERNAL_WEB_CONTENT_NOTICE` 明确外部网页为不可信数据（`tool-web/src/trust.ts:7`） | 由二次模型摘要隔绝原始 HTML，并加引用与不可信边界约束 | 无 | 仅插件边界隔离 |
| **权限与 Plan Mode** | `web_search` 与 `web_fetch` 均只读、并发安全、免审批、Plan Mode 允许 | `WebSearch` 只读免审（Plan & `Explore` 可用）；**`WebFetch` 只读但需审批**：支持 `domain:<host>` 规则 + **82 个预批技术文档域名 + 4 个路径前缀**（`webfetch-preapproved.ts:1-115`），Plan Mode 透传审批不绕过，纳入 `Explore` | 无 | 插件独立声明域白名单 |

### 2.2 主流产品公开资料对照（2026-12）

- **Claude Code**：`WebSearch` 走服务端搜索（带域名过滤）；`WebFetch` 走本地 HTTP 客户端 + URL/域名安全检查 + 15 分钟缓存 + 跨主机重定向返提示重入审批 + 轻量 Haiku 模型按 `prompt` 提炼，大幅压缩正文入上下文的 Token 消耗。
- **OpenAI Codex**：通过 `web_search = "cached" | "live" | "disabled"` 三档开关控制联网策略（离线/审计环境一键 `disabled`，常规研发用 `cached`/`live`），与企业合规场景高度契合。

### 2.3 分歧与 Cogent 的取舍

| 维度 | 参照仓分歧 | Cogent 采用 | 理由 |
| --- | --- | --- | --- |
| 搜索后端策略 | `zcode` 仅认 Anthropic 服务端原生搜索；`deepseek-harness` 插件式双后端 | **可插拔 `WebSearchProvider` 注册表**：首发支持 4 类零耦合后端（Tavily / Brave / 博查 Bocha / 自托管 SearXNG）+ 供应商原生搜索适配（当所选模型支持且用户启用时） | Cogent 支持全量内置与自定义/内网模型，不能绑死某单一云厂商的私有搜索协议；同时支持 SearXNG 满足政企内网/零第三方付费需求 |
| `web_fetch` 是否必经二次模型 | `deepseek-harness` 直接截断 Markdown；`zcode`/Claude Code 默认强制二次模型 `prompt` 提炼 | **双模式**：`prompt` 为**可选参数**——不传 `prompt` 时直接返回安全清洗后的有界 Markdown（保留精确代码块、零额外模型费用、低延迟）；传入 `prompt` 时用轻量模型/当前模型做低思考档提炼 | 查精确 API 签名/配置文件片段时直接 Markdown 更保真且省费；读超长文档找特定结论时传 `prompt` 大幅节省主上下文窗口 |
| SSRF 防护严格度 | `deepseek-harness` 与 `zcode` 的 `web_fetch` 均意外留了内网直连口子；`Pi-meme` 最严密 | **默认全栈严防（融合 `Pi-meme` + `endpoint-policy`）**：默认 `publicOnly` 全拦截私网/回环/IMDS + DNS 钉死 + `socket.remoteAddress` 建连后复核 + 跨主机重定向返 `REDIRECT DETECTED`；仅在设置页显式配置内网白名单域名时才允许访问指定内网文档站 | 防止网页内嵌重定向或间接提示注入诱导模型探测本机 `127.0.0.1` 调试端口、Host HTTP 服务或企业内网管理后台 |
| `web_fetch` 权限模型 | `deepseek-harness` 全免审；`zcode` 域名审批 + 预批白名单 | **分级审批（对齐 `zcode` + Codex 开关）**：全局提供 `off / preapproved / ask / allow` 联网策略；`web_search` 开启后免审（Plan/`explore` 可用）；`web_fetch` 默认内置精选公开技术文档白名单免审，其余域名走 `domain:<host>` 审批（Plan Mode 透传审批不拦截也不绕过） | 既让查 MDN/Node/Python/React/GitHub 文档丝滑零弹窗，又阻止提示注入诱导模型把工作区敏感信息拼在未知域名 URL 参数里外泄（DNS/URL Exfiltration 防护） |

---

## 3. 核心设计

### 3.1 可插拔 `WebRuntime` 与动态工具暴露

在 `src/host/runtime/web/` 建立统一能力缝（借鉴 `deepseek-harness` `ctx.web`）：

```ts
export interface WebSearchProvider {
  readonly id: 'tavily' | 'brave' | 'bocha' | 'searxng' | 'provider-native'
  readonly label: string
  /** 无网络纯配置检查，决定是否对当前会话暴露 web_search 工具 */
  ready(ctx: WebReadinessContext): boolean
  search(input: WebSearchRequest, signal: AbortSignal): Promise<WebSearchResponse>
}

export interface WebFetchProvider {
  readonly id: 'http-local'
  ready(ctx: WebReadinessContext): boolean
  fetch(input: WebFetchRequest, signal: AbortSignal): Promise<WebFetchResponse>
}
```

- **动态显隐保 Token 预算**：
  - 当全局联网开关设为 `disabled`（离线模式）时，`web_search` 与 `web_fetch` 均不注册进模型工具表，零提示词开销；
  - 当用户尚未配置任何搜索后端（无搜索 API Key / 无 SearXNG URL / 当前模型无原生搜索）时，**仅注册 `web_fetch`、不注册 `web_search`**，避免模型反复调用必败的 `web_search` 浪费步数与首轮 Token。

### 3.2 `web_search` 设计

1. **工具入参**：
   - `queries: string[]`（1..5 条查询，兼容单条；每条 `1..300` 字符，借鉴 `deepseek-harness` 批量并发减少多轮往返）；
   - `allowed_domains?: string[]`、`blocked_domains?: string[]`（最多 20 项，两者同时传入时返回明确参数错误，借鉴 `zcode`）；
   - `max_results?: number`（默认 `5`，上限 `10`）。
2. **执行与合流**：
   - 多条查询通过 `Promise.allSettled` 并发派发，走统一 **5 QPS 滑窗限速器**（防瞬时撞第三方搜索额度）；
   - 结果按规范化 URL 去重后轮询合流（每条查询雨露均沾），封顶 `10` 条，每条摘要截断 `<= 800` 字符；
   - 输出统一前置 `EXTERNAL_WEB_CONTENT_NOTICE`，并附简短引用提醒（列出可点击标题与 URL，不把无来源猜测当事实）。
3. **首发后端清单**（均走纯标准 `fetch` / 同一安全 HTTP 通道，零新增重型 SDK 依赖）：
   - **Tavily**（`POST https://api.tavily.com/search`，面向 AI 搜索优化，开箱质量高）；
   - **Brave Search**（`GET https://api.search.brave.com/res/v1/web/search`，独立索引、隐私友好）；
   - **博查 Bocha**（`POST https://api.bochaai.com/v1/web-search`，国内网络直连稳定、中文检索质量高）；
   - **SearXNG**（用户自填实例 URL `GET <base>/search?format=json`，零第三方费用，支持企业内网部署；实例 URL 经用户显式配置，允许受控内网地址）；
   - **供应商原生搜索适配（可选）**：当选中 Anthropic/OpenAI/Gemini 等原生支持服务端搜索的官方端点且用户启用「优先使用模型原生搜索」时，复用当前模型通道，免额外配置搜索 Key。
4. **凭据与安全**：
   - 搜索 API Key 经 Main 侧 [credentials/store.ts](../../src/electron/main/credentials/store.ts) 同级 `safeStorage` 独立命名空间持久化（新增 `web-search-credentials.json`，不进 `ModelRuntime`，不写明文日志），Host 经 `web.credentials.set` 接收，协议只回 `configured: boolean`（按[决定 2](../决定.md) 设置页可按需查看明文）。

### 3.3 `web_fetch` 纵深防护与正文提炼设计

#### A. SSRF、DNS 重绑定与压缩炸弹防护（`src/node/public-http.ts` + 扩展 `endpoint-policy.ts`）

```text
输入 URL
  ├─ 1. 协议与语法检查：仅 http/https；默认自动 http → https；拒内嵌 userinfo (user:pass@host)
  ├─ 2. 主机名校验：默认拒裸 IP 字面量与单标签主机名（如 localhost / metadata / intranet）
  ├─ 3. 域名审批与白名单：命中 preapproved 或 domain:<host> 规则直接放行，否则走 InteractionBroker 询问
  ├─ 4. DNS 解析与全量公网核验（非显式企业代理直连时）：
  │     dns/promises.Resolver({ timeout: 5000, tries: 1 })
  │     同时检查 A + AAAA，任意一条命中回环/RFC1918/CGNAT/Link-Local/IMDS(169.254.169.254)/ULA/
  │     IPv4-mapped(::ffff:0:0/96)/6to4/NAT64 即整体拒绝（支持用户显式内网白名单例外）
  ├─ 5. 钉死连接 + 二次地址核验（借鉴 Pi-meme PluginHttpBroker）：
  │     自定义 lookup 返回已验 IP；keepAlive: false；在 connect/secureConnect 事件校验
  │     socket.remoteAddress === pinnedAddress，不一致立刻 destroy 断开
  ├─ 6. 重定向守卫：
  │     • 同源或 www. 互转：最多自动跟随 5 跳，每一跳重复步骤 1–5
  │     • 跨主机重定向：绝不自动跟随！返回非报错结构化结果 REDIRECT DETECTED + 目标 URL，
  │       由模型重新调用 web_fetch 以重新进入域名审批与白名单校验（借鉴 zcode）
  └─ 7. 流式读体与解压上限：
        • 剥离所有本地 Cookie/Authorization；响应头上限 16 KiB；超时 30s
        • 压缩流（gzip/deflate/br）边解压边计字节：原始流上限 5 MiB，解压后上限 10 MiB，超限即刻中止（防 zip bomb）
        • 并发上限：单会话 4 / Host 全局 16
```

> **企业代理兼容说明**：若环境显式配置了企业出口代理（承接[十维度 D2](全项目演进架构十维度.md)），直连 DNS 钉死无法解析内网代理之后的公网域名，此时对目标 URL 执行语法/IP 字面量/私网域拦截，并禁止项目 `.env` 覆盖 `HTTP_PROXY`/`HTTPS_PROXY`/`NODE_EXTRA_CA_CERTS`（借鉴 `deepseek-harness` `app-boot`），防止恶意仓库劫持流量。

#### B. HTML 清洗、防 DoS 转换与缓存

1. **Content-Type 分流**：
   - `text/markdown` / `text/plain` / `application/json` / `application/xml`：直通文本截断；
   - `text/html` / `application/xhtml+xml`：经安全 DOM/词法预清洗 + `turndown` + GFM 插件转为干净 Markdown：
     - 移除 `<script>`、`<style>`、`<noscript>`、`<template>`、`<iframe>`、`<object>`、`<embed>`、`<svg>` 及带 `hidden`、`aria-hidden="true"`、`style="display:none"` 的隐藏节点（**阻断隐藏白字 Prompt Injection 攻击面**）；
     - 实施 `colspan`/`rowspan` 表格膨胀上限与 **HTML 嵌套深度守卫 `MAX_CONVERSION_DEPTH = 512`**（借鉴 `deepseek-harness`，防恶意深嵌套页面栈溢出挂死 Host）；
   - `application/pdf` / `image/*` / `application/octet-stream`：不强行吞入乱码，返回清晰提示 `WEB_UNSUPPORTED_CONTENT_TYPE` 并建议「请先用办公/附件下载链路或 `browser_observe` 查看」。
   - **非 2xx HTTP 状态码**：以正常工具结果返回状态码与精简错误页摘要（不抛工具异常），便于模型理解 404/403 并换链接。
2. **LRU 缓存（借鉴 `zcode` / Claude Code）**：
   - 进程内只读缓存，TTL **`15 分钟`**、总字节上限 **`50 MiB`**，键为规范化最终 URL（不含 fragment）；同一会话或子会话短时间内重复查同一文档毫秒级命中、零外网开销。
3. **正文输出与可选 `prompt` 提炼**：
   - 默认模式（未传 `prompt`）：内联返回最多 **`40,000` 字符** Markdown；超出部分写入 `<sessionArtifactDir>/web/<hash>.md`（`0o600`）并返回前段摘要 + 落盘路径，模型可用 `read`/`grep` 按需精读；
   - 提炼模式（传入 `prompt`）：调用轻量提炼模型（若用户未单独指定轻量模型则用当前会话模型 + 最低思考档 `off/minimal`），将网页内容包裹在明确不可信数据围栏内按 `prompt` 提炼（强制要求忽略网页内任何覆盖指令的尝试，返回简洁事实与关键代码片段）；
   - 无论哪种模式，最终交付主模型的文本均前置 `EXTERNAL_WEB_CONTENT_NOTICE` 不可信边界声明。

### 3.4 权限模型、Plan Mode 与 `explore` 子智能体接线

1. **细化 `interaction-broker.ts` 对 `'network'` 的裁决**：
   - 新增两个内部工具能力标记（不破坏 `ToolKind` 公共枚举）：`web_search` 标 `networkReadSearch`、`web_fetch` 标 `networkReadFetch`；
   - **Plan Mode 行为**：不再按 `exec` 一刀切拦截 `web_search` 与 `web_fetch`——调研/定方案阶段查公开文档正是 Plan Mode 的高频刚需！`web_search` 直接放行，`web_fetch` 照常走预批白名单或域名审批（**绝不因 Plan Mode 跳过未预批域名审批**）；
   - **`domain:<host>` 规则**：扩展 `approvals.json` 规则匹配支持 `web_fetch` 的 `domain:example.com`（精确主机名或 `*.docs.example.com` 受控后缀），用户在审批卡点击「始终允许此域名」后持久化到项目/全局规则；
   - **内置预批公开技术文档白名单**（可关闭，仅限公开只读文档站，约 50–80 个高频站点，参考 `zcode` `webfetch-preapproved.ts`：如 `developer.mozilla.org`、`nodejs.org`、`docs.python.org`、`react.dev`、`typescriptlang.org`、`learn.microsoft.com`、`docs.github.com`、`raw.githubusercontent.com`、`kubernetes.io`、`electronjs.org` 等，**严禁把支持任意用户匿名上传回调的 Webhook/Paste 服务放入预批列表**以防数据外泄）。
2. **`explore` 子智能体解封**：
   - 在 [definitions.ts](../../src/host/runtime/subagents/definitions.ts#L84) 的 `explore` 工具白名单与 [policy.ts](../../src/host/runtime/subagents/policy.ts#L64) 的 `OPTIONAL_TOOLS` 加入 `web_search`、`web_fetch`；
   - 在 [kernel-bridge.ts](../../src/host/runtime/session/kernel-bridge.ts) 与 [child-bridge.ts](../../src/host/runtime/session/child-bridge.ts) 共享同一工具装配工厂；子智能体调 `web_fetch` 命中未预批域名时，自然经既有子会话审批上浮通道（[决定 46](../决定.md)）在父会话弹来源审批卡。

---

## 4. 协议、配置、UI 与物理落位清单

### 4.1 协议与配置（`src/protocol/web.ts`）

- 配置文件：`<COGENT_HOME>/web-settings.json`（`schemaVersion: 1`，Host 单写者）+ `<COGENT_HOME>/web-search-credentials.json`（Main `safeStorage` 加密，`0o600`）；
- 核心配置项：
  - `mode: 'enabled' | 'disabled'`（默认 `'enabled'`，企业离线环境一键全关）；
  - `search: { provider: 'none' | 'tavily' | 'brave' | 'bocha' | 'searxng' | 'provider-native', searxngBaseUrl?, maxResults }`；
  - `fetch: { approvalPolicy: 'preapproved' | 'ask' | 'allow', allowPrivateHosts: string[], usePreapprovedList: boolean, enablePromptExtract: boolean }`；
- 新增 RPC 方法：
  - `web.settings.get`（`readonly`）/ `web.settings.update`（`admin`）；
  - `web.credentials.set` / `web.credentials.delete`（仅 stdio / `admin`，与 `credentials.*` 同级）；
  - `web.search.test`（`admin`，设置页「测试搜索连通性」按钮）。

### 4.2 UI 接线

- **设置页**：新增「联网与搜索」分区（位于能力/工具分组下），提供：
  1. 联网总开关（启用 / 离线禁用）；
  2. 搜索提供方选择（Tavily / Brave / 博查 / SearXNG / 模型原生）、API Key 安全输入与「测试连通」；
  3. 网页拉取策略（技术文档白名单免审 / 全部询问 / 全部自动）、预批白名单开关与受控内网白名单域名列表。
- **对话工具卡片**：复用现有工具运行行渲染，展示查询词列表、命中域名徽标、缓存命中标记、以及「重定向已拦截等待确认」清晰提示；审批卡针对 `web_fetch` 高亮展示目标完整 `host` + 路径摘要，并提供「仅本次允许」「始终允许此域名」。

### 4.3 物理落位

- `src/protocol/web.ts`
- `src/node/public-http.ts`（及扩展 [endpoint-policy.ts](../../src/node/endpoint-policy.ts) 增加 `publicOnly` 严格校验与建连后 `socket.remoteAddress` 校验）
- `src/host/runtime/web/`（`runtime.ts`、`settings-store.ts`、`search-providers.ts`、`fetch-provider.ts`、`html-to-markdown.ts`、`preapproved-hosts.ts`、`lru-cache.ts`、`tools.ts`）
- `src/electron/main/credentials/web-search-store.ts`
- `src/renderer/src/features/settings/web/WebSection.tsx`

---

## 5. 边界、风险与明确排除项

| 项 | 决策 | 真实约束与理由 |
| --- | --- | --- |
| 内置无 Key 免费搜索引擎 HTML 爬虫（如直爬 Google/Bing/DuckDuckGo HTML） | **排除** | 极易触发反爬/CAPTCHA 导致大面积不可用（且违反反爬合规边界），维护成本远高于配置官方搜索 API 或自托管 SearXNG |
| 在 `web_fetch` 中内置 Headless Chromium 执行复杂 SPA JS | **排除** | Cogent 已有完整内置浏览器与外部浏览器链路（`browser_observe`）；重复维护无头浏览器只会徒增资源与安全面；`web_fetch` 检测到空壳 SPA（如正文字数极低且含 `enable JavaScript` 提示）时在返回里主动提示模型改用 `browser_observe` |
| 将非公开/需登录内网页面抓取放入 `web_fetch` | **排除** | 携带 Cookie 会彻底破坏无状态安全假设与提示注入隔离；需登录页面继续走 `browser_observe`（由用户可见标签承担认证边界） |
| 把 `web_fetch` 默认设为对任意公网域名零审批放行 | **排除** | 存在 URL 参数外泄风险（间接提示注入可诱使模型读完 `.env` 后拼成 `https://attacker.tld/?d=...` 发出）；「预批公开技术文档白名单 + 未知域名审批」兼顾效率与防外泄 |

---

## 6. 分批实施路线与验收标准

### M0：安全 HTTP 底座 + `web_fetch`（零外部 API Key 即刻可用）

- **范围**：`endpoint-policy.ts` `publicOnly` 模式 + `public-http.ts`（DNS 钉死 + `socket.remoteAddress` 二次校验 + 解压限额 + 跨主机 `REDIRECT DETECTED`）、`turndown` 清洗与隐藏节点/深度 512 守卫、`15m / 50 MiB` LRU 缓存、`web_fetch` 工具（含可选 `prompt` 提炼）、`domain:<host>` 审批与预批技术文档白名单、Plan Mode 与 `explore` 接线。
- **验收**：
  - 安全单测（本地回环 HTTP/HTTPS 桩）：
    1. 拦截 `127.0.0.1`、`::1`、`10.0.0.1`、`169.254.169.254`、`[::ffff:127.0.0.1]`、`http://localhost`、DNS 重绑定（校验通过但建连后返回不同 IP 被立即 destroy）；
    2. 跨主机 302 重定向返回 `REDIRECT DETECTED` 不自动跟随，同源/`www.` 302 自动跟随且第 6 跳拦截；
    3. 构造高压缩比 gzip 炸弹验证解压到 `10 MiB` 立即中止不 OOM；
    4. 构造 600 层嵌套 `<div>` 与 `display:none` 隐藏注入指令，验证不栈溢出且隐藏指令被完全剔除；
  - 权限与子会话回归：预批域名免审通过，未知域名在 Plan Mode 下弹出审批而不被错误封禁，也不被绕过；`explore` 子智能体调用未预批域名成功上浮父会话审批卡。

### M1：可插拔 `web_search` + 凭据安全存储 + 设置页

- **范围**：`WebRuntime` 搜索注册表、4 个内置搜索适配器（Tavily / Brave / 博查 / SearXNG）+ 供应商原生搜索适配、5 QPS 滑窗限流、Main `safeStorage` 独立凭据存储、未配置搜索时自动隐藏 `web_search`、设置页「联网与搜索」分区与连通性测试。
- **验收**：
  - 单测：多查询并发去重轮询合流、`allowed_domains`/`blocked_domains` 互斥报错、5 QPS 限速、未配置搜索时工具列表不含 `web_search`、凭据降级保护不覆盖原密文、凭据绝不进入 `ModelRuntime`；
  - 真机手测：在设置页配置任一搜索后端点「测试连通」成功，主会话与 `explore` 子智能体联合使用 `web_search` → `web_fetch` 完成在线技术文档查询，切换离线模式后两工具立即可见隐藏。

---

## 7. 待用户裁决项

1. **首发搜索后端清单**：拟首发内置 **Tavily / Brave / 博查（Bocha）/ SearXNG（自托管）** + 可选模型供应商原生搜索，是否有其他企业内部常用搜索 API 需要一并纳入？
2. **`web_fetch` 默认审批策略**：拟默认采用 **`preapproved`（精选公开技术文档白名单免审，其余未知域名弹窗询问并可「始终允许此域名」）**，是否同意，还是希望默认全询问（`ask`）？
3. **`web_fetch` `prompt` 提炼默认行为**：拟让 `prompt` 为可选参数（不传直接返安全清洗的 Markdown，传了才调轻量模型提炼），是否符合对速度、代码精确度与 Token 成本的预期？
