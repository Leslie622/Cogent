# HTTP 通道

`attachments.*`、`files.*`、`outputs.*`、`fileViews.*` 为桌面专用入口，HTTP/WS 各 token 档位均拒绝。
相关数据归属见[附件](图片与文件附件.md)、[文件链接](正文文件链接.md)、[产物卡片](产物文件卡片.md)和[工作区](多标签工作区.md)。

> HTTP/WS 与 stdio 共用方法注册表，供脚本、内嵌页面、浏览器和对外 MCP 驱动同一 Host。
> 原理对比见[HostApiHTTP通道](../技术笔记/能力与通道/HostApiHTTP通道.md)。

## 是什么 / 在哪

- 传输层：`src/host/http/server.ts` —— Hono（`POST /rpc`、`/auth/exchange`）+ ws noServer（`GET /ws` upgrade）；
- 鉴权域：`src/host/http/auth.ts` —— 一次性票据、rootSecret、token HMAC、Guest 主体代次与撤销，纯逻辑无 HTTP 依赖；
- 资源策略：`src/host/http/guest-access.ts` —— Guest 方法白名单、Host 登记会话归属与 `EVENT_ACCESS` 编译期完整事件表；
- 注册表：三个门共调 `src/host/host-main.ts` 的 `handleFrame()`；HTTP/WS 只暴露明确登记的方法，拒绝为 HTTP 403 / WS -32003。
- 开关：env `COGENT_HTTP_RPC=1`；端口 `COGENT_HTTP_PORT`（默认 0 随机）；
  **远程模式** `COGENT_HTTP_HOST`（默认 127.0.0.1 fail-closed，显式设置
  才放开监听，恒鉴权仍在）；地址打 stderr（非 loopback 警告），`initialize` 同时返回 `httpPort`。

## 怎么工作

**鉴权（决定 23，开门即要 token）**：

```
stdio: main ──capability.issue {scope}──▶ Host 票据 store（32B · 30s · 消费即焚）
HTTP:  消费者 ──POST /auth/exchange {ticket}──▶ 长期 token（v1.<payload>.<HMAC>，scope 随票据）
之后:  HTTP 只认 Authorization: Bearer（拒绝 ?token=）；WS 握手带 ?token=（同 verifyPrincipalToken 同口径）
```

- rootSecret 不出 Host 进程；重启 = 全部 token 失效；
- 票据兑换按 Host 共享常量内存预算：初始60次，此后每秒补1次；超额在解析 body/消费票据前返回429与 `Retry-After`，
  Origin/转发IP不参与计量，已有 token 的 RPC/WS 不受该预算影响。验收：`exchange-limit.test.ts` 验证真回环限流、合法票据保留和补额重试。
- scope 三档 `readonly ⊂ write ⊂ admin`；自动标题配置读取为 readonly、修改为 admin，
  防止普通会话写票据改变全局辅助模型策略；会话搜索为 readonly，重建派生索引为 admin；`capability.issue` 归 admin
  （防任意传输门低档 token 自签提权）。
- `initialize` 在 HTTP/WS 只读取服务信息，凭据快照由 stdio 宿主交接。
- 仅 stdio 可签发 Guest 约束 `constraints: { kind: 'guest', subjectId }`，不允许 Guest admin。
  token 携带经签名的主体代次；HTTP 和 WS 每次请求/发送都核活跃代次，HTTP 在异步响应前再核。
  stdio 的 `capability.revoke({ subjectId })` 撤销未兑票据和已有 token，并关闭该主体的已有 WS。
- Guest 会话归属仅由 Host 创建成功后登记。创建强制 ask、拒绝 cwd/projectId；切权限/计划、裁决与项目配置拒绝。
  只能访问本主体创建的会话，submit/continue 复核仍为 ask，不能操作原生或其他 Guest 会话。
  列表、归档、搜索结果/诊断和消息快照共用策略。搜索 ACL 由传输上下文内部传递，客户端参数不能覆盖；
  worker 始终用全量描述符维护索引，只在数据库候选查询与返回问题时收窄范围，游标绑定同一 ACL。
  `agent.submit` 只保留 `sessionId/text/model/provider/thinkingLevel`，`mcpResources`、`mcpPrompts`、`skills`、`command`、`attachmentIds`、`directories` 等宿主管理字段在准入处剥离，不能借提交间接读取。
  对外 MCP 的 `approval.respond` 不得携带 `switchMode`；该提权动作只属于宿主人工裁决。
  `readonly` 普通 token 不接收 `approval.request`/`question.asked`/`plan.requested`/`mcp.elicitation.request`，避免只读连接被要求作出授权决定；写入档仍接收。
- HTTP 请求体和 WS 单条消息均限制为 1,000,000 字节，HTTP 分块上传按实际字节计算。
- 共享在途上限 128、每 WS 在途 32、WS 连接数 128、每客户端待发 4,000,000 字节。
  超限返回 429 / -32004 或释放慢连接；连接断开不取消已受理的运行。预算是当前准入保护，真实容量仍须另测。
- Upgrade 在鉴权前拒绝无法解析的请求目标，返回 400 并关闭连接；不把原始 URL/token 写进错误。
  WS 处理器、响应序列化与发送失败只收敛当前连接，业务错误帧仍正常返回，配额始终释放。

| 门 | 上行 | 下行 |
| --- | --- | --- |
| stdio（本机宿主进程管道） | 一行一请求帧 | 响应帧 + 事件帧（stdout） |
| `POST /rpc` | body 一个请求帧 | 响应帧（恒 200，业务错误住帧内 `error`） |
| `GET /ws`（upgrade） | 文本帧 = 请求帧（同一 handleFrame） | 响应帧 + **事件帧广播** |

事件 owner 为 Host 服务层；`notify` 双写 stdout → main → renderer，与 `broadcastEvent` → 事件策略 → WS。
断线不重放；消费者重连后对有权会话拉 `session.messages` 快照补偿。

**WS 边界**：标准 noServer/handleUpgrade 接现有 HTTP server；浏览器 WS 无自定义 Authorization，故握手用 query token。
关停在会话清理后 close WS，等 250ms 再 terminate 余下连接；HTTP 排空超过 1 秒关闭残余连接。
验收：并发上限拒绝、慢连接回收及新连接继续服务见 `tests/host/http/server.test.ts`。

**CORS 全放行**供跨源页面直连，安全边界仍是有效 token；无 token 返回 401。WS 不受 CORS 保护，upgrade 单独鉴权。

## 边界

- `EVENT_ACCESS` 显式分类全体协议事件；未知事件默认拒绝，桌面资源/MCP Apps/OAuth 私有事件对所有网络客户拒绝。
  Guest只收本主体会话事件；外部MCP受限委托只收运行开始/终态，方法严格等于注册工具清单。
  外部主体同样参与签名代次、HTTP/WS撤销和配置降权；详见[对外MCP](对外MCP.md)。OAuth/凭据写序列见[MCP 座](MCP座.md#认证与交互边界)。
  暂无游标重放和 WS 心跳，消费者断线后仅对有权会话补拉快照。
- Guest 主体与会话归属在进程内存，不跨 Host 重启；页面重载产生新主体，旧会话仍可由桌面 UI 管理。
- main 经 `HostManager.getHttpPort()` / `issueCapability()` 为消费者接线；
  webview 通过 guest preload 换票后直连（见[内嵌页面](内嵌页面.md)）。
- 对外 MCP 使用同一签票链，main 写入 `mcp-access.json`，token 随 Host 生死，
  拓扑与凭据轮换见[对外MCP](对外MCP.md)。

验收：传输层验证未登记方法、越档、字节限制与票据重放。真实构建 Host 验证 stdio 签票、HTTP 兑换、
业务调用、网络握手不改变凭据、重启后旧 token 失效，以及 WS 与 stdio 均收到实际回合事件。
[传输回归](../../tests/host/http/server.test.ts) · [产物回归](../../tests/integration/http-auth.test.ts)

Guest 验收：`tests/host/http/guest-access.test.ts`、`guest-auth.test.ts`、`guest-server.test.ts` 覆盖策略、签名、
两主体真回环隔离和在途撤销；`tests/integration/guest-auth.test.ts` 验证真 Host 的默认 auto 不被继承、
正常 ask 回合、请求/搜索/事件隔离、提升后的会话拒绝以及待兑票据和既有 WS 撤销。运行结果见修复计划 §8。
