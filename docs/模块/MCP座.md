# MCP 座

> Cogent 作为 MCP 客户端消费外部服务；对外 MCP Server 方向相反，见[对外MCP](对外MCP.md)。
> 原理与实读对照见[技术笔记](../技术笔记/能力与通道/MCP座.md)，真实服务验收见[手测册](../测试用例/MCP座.md)。

## 入口与所有权

| 职责 | 入口与真源 |
| --- | --- |
| 配置、作用域、信任 | `runtime/mcp/config.ts`、`runtime/mcp/trust.ts`；Host 单写 `mcp.json` / `mcp-trust.json`；[插件座](插件座.md) 经 `setPluginProvider` 投影插件 MCP（合并序 `{ ...插件, ...用户, ...项目 }`，命名空间碰撞时插件让位） |
| 连接、状态、能力目录 | `runtime/mcp/runtime.ts` 的 `McpRuntimeManager`；Host 单实例，复用 pi-mcp `McpClient` |
| 传输 | `runtime/mcp/transports.ts`；stdio、Streamable HTTP、Legacy SSE，关闭时回收子进程树 |
| 会话工具桥 | `kernel/cogent-mcp-extension.ts`、`pi-session-factory.ts`；pi 扩展与 `tool_search` |
| OAuth 凭据 | `runtime/mcp/oauth.ts` / `runtime/mcp/secrets.ts`；main `credentials/mcp-store.ts` 单写加密文件 |
| RPC 与 UI | `runtime/mcp/handlers.ts`；设置 `McpSection`、`McpServerDialog`、`McpManagementDialogs` |
| 保存前测试 | main `ipc/mcp.ts` 原生确认、`shared/mcp-probe.ts` 输入合同；preload `mcp.probe` 专属主窗桥 |

## 配置、存储与生效

```text
用户 mcp.json → 项目 .mcp.json → 项目 .cogent/mcp.json（右侧优先）
        ↓ 定义校验、override 合并、projectId + 真实路径 + sha256 信任
McpRuntimeManager → 共享连接与实时目录 → 回合边界同步 pi 工具和提示段
        ↑ main safeStorage → initialize / OAuth 状态交接 → Host 仅内存使用
```

- 存储根为 `COGENT_HOME ?? ~/.cogent`；配置使用生态 `mcpServers` 形状，未知字段、
  `oauth`、`toolExposure`、`cwd`、`timeout` 无损往返。整包非法时不半写。
- 项目文件可定义新服务，也可只覆盖同名服务的 `enabled/exposure/toolExposure`。
  定义与 override（含禁用/收紧）均按自身文件摘要审阅，未经审阅不建立会话可用连接、不接受普通探测、不暴露能力；信任持久化到 `mcp-trust.json`。保存前临时测试另经下述原生确认，不写入文件信任。
  待审候选遮住同名基础配置，不回退全局服务；多文件叠加时所有仍贡献配置的来源须受信，不能由上层信任洗白下层。
  文件变动或项目身份不匹配即失效；授权时再次核路径及精确字节摘要。验收：启用/暴露覆盖、摘要变化、双文件叠加与跨项目共享连接由 mcp-config/mcp-trust/mcp-runtime 回归覆盖。
- 三个来源按真实路径去重，同一物理文件只按先出现的来源读取一次：默认主目录会话的
  `<cwd>/.cogent/mcp.json` 就是用户文件，用户服务仍是受信的用户定义并复用全局连接。
  这种重合下没有独立的项目覆盖槽位，项目页覆盖明确拒绝，不改用户级定义。
- 缺省 `deferred`，由 `tool_search` 发现并激活；可按 server/工具切 `direct`、
  `deferred`、`hidden`。旧 `codemode` 明确归一到 `deferred`，不再静默不可达。
- 系统提示的 `mcp_servers` 段把 deferred 工具的目录亮给模型：按服务列工具名和描述首行，
  外部文本并成单行并转义；整段超过 4000 字符先降为只列名字，再退回服务名加数量。
  目录只让能力可见，不替模型选工具。
- 建连、重连、probe、`oauthAuthorized` 与 OAuth 辅助 `authDef` 共用唯一入口 `resolveMcpEntryForRuntime → { def, secrets }`，脱敏值由本次展开直接收集。
  用户/项目 `mcp.json` 的 `${VAR}`、`${env:VAR}`、`${VAR:-default}`、`${workspaceFolder}`、
  `${COGENT_PROJECT_DIR}` 只在连接瞬间单遍展开，缺失必需值报错；插件来源只替换 `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`
  （及格式别名），未知 `${...}` 保持字面量，`command`/`url`/`headers` 绝不展开，`cwd` 须落在包根、数据目录或显式 workspace 隔离的当前工作区内。
  stdio 默认清洗宿主敏感 env，server 显式声明的键正常注入；不改技能正文模板语义。
- Streamable HTTP 经注入 `fetch` 包装统一走 `redirect: 'manual'`（≤ 5 跳）：同 origin 跟随并保留 headers，
  跨 origin 凡携带配置 headers 或 `Authorization` 即拒绝；插件 MCP 信任走 `mcp-trust.json` 的 `plugin-source` 记录（见插件座）。
- 用户配置按校验后的原定义保存，不自动迁移静态 env/header/clientSecret/URL 凭据。
  不支持 `${secret:KEY}`；旧引用明确报错并提示改用环境变量，读取不改配置；
  旧凭据文件在显式 OAuth 写入成功前保留供恢复。
- 用户级且不依赖项目目录的连接跨会话复用；项目定义或含项目路径的连接按真实主根隔离，
  复用前仍逐项目检查信任。会话销毁释放引用，项目连接闲置默认 15 分钟回收；Host 退出统一关闭。
- 配置修改、重连及服务端能力通知刷新目录，下一回合热生效。调用执行前再次检查当前
  工具是否可达，旧连接和排队调用不能绕过禁用/信任失效。日志位于 `pi/mcp.log`，有界轮转并脱敏。

## 认证与交互边界

- 普通 `mcp.probe` 只接受已登记、受信且整份规范化定义相同的候选，执行 Host 原条目，不能只凭同名替换命令、参数、环境、目录或远程认证。
  设置页保存前测试走专属 `window.cogent.mcp.probe`：main 校验并克隆候选，经原生对话框展示执行目标与环境/请求头键名（不展示其值和 OAuth 密钥），默认取消；确认后复核当前文档与 Host 代次，以 `requestAtGeneration` 送至私有 stdio `mcp.probeConfirmed`。
  取消不执行，不向页面发可复用确认票据；两个方法均不开放给通用 renderer 代理及 HTTP/WS。改动候选只获本次测试授权，不保存配置或项目文件信任；整份未改动的插件候选保留插件来源、路径别名及隔离上下文。
  所有探测均强制隔离宿主敏感 env，模板也只从过滤后的环境展开，`sanitizeHostEnv: false` 不能关闭此限制；显式候选 env 仍按定义注入。临时连接结束即回收，OAuth 与 roots 仍按条目真实连接作用域求值。
  验收：壳 IPC、Host handler/runtime 与设置页回归覆盖同名替换、不可变候选、取消、文档失效、Host 换代、敏感环境拒绝及插件正例；真实 Electron 原生确认链待按计划节点验收。
- main 仅把 OAuth 状态加密保存到 `mcp-credentials.json`，静态认证按配置或环境变量提供。
  读取遇损坏、跨机解密失败或安全存储不可用时返回空 OAuth 快照，记录日志及 `status().error`，
  不阻断桌面启动、不覆写旧文件；后续显式加密写成功才覆盖并解除故障。
  写入时 `safeStorage` 不可用或 Linux `basic_text` 后端均拒绝，不回退明文。
  OAuth 写回须等待 main 提交确认，同代 Host 的启动与状态交接有序执行；旧文件的 secret 表不再消费。
- OAuth 复用 pi 的发现、PKCE、DCR、预注册客户端、刷新锁与 loopback 回调；
  支持手动回调、取消和登出。整次登录缺省5分钟，超时按失败反馈并关闭真实回调；同 key 新登录取消并等待旧准备/交互收尾。
  保存/刷新/删除按 key 共用顺序，刷新内保存复用活事务；旧登录排队写入前重查身份，dispose 后确认不可复活缓存。
  外部错误不回显 code/state/token/secret；取消与超时区分。Host 退出仍接收仅 stdio 的同代持久化确认，避免与 provider.settled 互等。
  验收：真实 OAuth/凭据回归覆盖超时、并发登录、写删交错、失败重试与退出确认，见[架构可靠性](../测试用例/架构可靠性.md#网络授权与共享边界2026-12-04)。
  CIMD 需要发行方公开客户端元数据文档并显式配置
  `COGENT_MCP_OAUTH_METADATA_BASE_URL`，缺失时报错，不能冒充其他产品身份。
- MCP 工具仍经过 pi 工具管线和[审批](审批与权限.md)。已受信服务的 annotations
  参与只读/执行分类；`ask` 中只读 MCP 也询问，破坏性/未声明工具归执行档。
  支持会话内允许某工具或某 server 的只读工具；分类不替代配置和工具授权。
- Resources 支持标准三个模型工具与输入区 `@` 实体；Prompts 进入 `/mcp:server:prompt`
  候选和参数表单。Host 提交时按会话作用域展开，历史显示原始输入；大文本落盘，
  图片须当前模型支持原生图片，不能把 base64 文本当作识图。
- Form/URL Elicitation 按调用会话挂起，走 `mcp.elicitation.request/resolved` 与专属 IPC；
  非法答案保留表单，取消/超时/断开清理。共享连接串行归属交互，避免串会话回填。
- 设置页展示连接状态、工具暴露档、资源/提示词、诊断、重连、信任与 OAuth 登录。
  插件摘要携带 `pluginId` 与 `pluginServerKey` 供[设置页](设置页.md#各件机制)分组与展示短名称，注册名仍负责请求寻址。
  用户配置保存只携带非插件定义；用户档插件服务由所属插件管理，详情只读，项目档仍支持原有覆盖。
  仅 `oauthAuthorized` 为真才显示登出；状态事件严格按当前用户/项目作用域接收。
  不提供密钥管理或附件参数绑定入口；附件读取不委托 MCP，`attachments.media` / `saveMedia`
  保留为弃用兼容，见[附件](图片与文件附件.md)。

## 验收

标准 UI 元信息、visibility 与面板工具不依赖 Cogent manifest；服务结果 `_meta` 只投递 UI，
模型结果移除私有元信息。交互实例、专属通道和沙箱合同见 [MCP Apps](MCPApps.md)。

验收：配置/变量/信任/连接池/OAuth/壳桥/交互/输入引用各有 `tests/host/runtime/mcp-*.test.ts`
及 `tests/electron/main/` 定向回归；`tests/integration/mcp.test.ts` 与 `mcp-primitives.test.ts`
验证真实 Host、mock MCP/模型的工具搜索、同会话热刷新、审批、附件带路径直接调用、资源、提示词和交互闭环。
工具目录的三档降级与外部文本清洗在 `tests/host/kernel/mcp-catalog.test.ts`。
`tests/integration/mcp-oauth.test.ts` 覆盖本地受保护 HTTP MCP 的 DCR/PKCE 登录、私有持久化确认、工具调用与登出。
Composer、设置页与交互面板由 `tests/renderer/` 验证行为。真实厂商 OAuth、Electron 外部浏览器
登录及多平台子进程树回收仍按[手测册](../测试用例/MCP座.md)逐项记录，自动测试不代表实机通过。
