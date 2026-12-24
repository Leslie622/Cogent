# MCP Apps

标准 MCP Apps 2026-01-26 宿主。任何受信 MCP 服务通过工具 `_meta.ui.resourceUri` 声明 UI 即可打开，
无需 Cogent 插件 manifest。插件 `surfaces` 只补充启动入口与文件路由。办公消费者见[办公运行时](办公运行时.md)。

## 所有权与入口

| 职责 | 唯一 owner / 入口 |
| --- | --- |
| 实例、代次、目录、请求取消 | Host `runtime/mcp/apps-owner.ts`，身份含 window/doc/session/instance/server/generation |
| 服务工具与资源 | `McpRuntimeManager`，按会话 scope 求连接；页面只能调用绑定服务 |
| 页面工具审批 | `SessionManager.decideApproval`，与普通 MCP 共用审批记录和会话记忆 |
| 沙箱协议与资源注册 | Main `sandbox-protocol.ts`；`ipc/mcp-apps.ts` 核验当前主窗口顶层 frame |
| 标准握手与标签 | `McpAppTab.tsx` 的官方 `AppBridge` + `PostMessageTransport`；`WorkspaceSurface` 承载 |
| 输入区引用 | 面板通过 `ui/update-model-context` 提交选取内容，外层核实例与草稿后经 `composer/insert-bus.ts` 插入 Lexical 引用 |

`mcpApps.*` 全部为壳内专属渠道，不进入 HTTP/WS 或通用 renderer 代理。

```text
服务工具结果/插件入口 → Host 核 scope、UI MIME → Main 注册随机 sandboxId
  → cogent-sandbox:// 外层代理 → 内层 opaque iframe → 官方 AppBridge 握手
  ├─ 页面 tools/call → Host visibility → 会话审批 → 当前服务
  ├─ 页面 tools/list → Host 登记 app__* → pi 动态注册 → 模型审批 → 当前页面
  ├─ 页面 update-model-context → 当前输入区的结构化引用 → 用户发送
  └─ 页面 message → 当前活动会话的普通文本提交
关闭/换代/禁用/重载 → 取消请求、撤销工具和租约、移除协议资产
```

## 边界

- 内层仅 `allow-scripts`，无 Node/preload，同源权限只给代理层。自定义协议使用默认 Session 的 handler，
  外/内两层 iframe 显式 `allow=""`，不追加权限委托；原生权限由主文档白名单策略默认拒绝，不能误称独立 Session 分区。
  每实例随机 128 位标识；CSP 缺省无网络，仅接受资源明确声明的 HTTPS origin。
- 初始 UI 必须为 `text/html;profile=mcp-app`；HTML 16 MiB、其他资源与工具结果 8 MiB，实例资源缓存 32 MiB。
  资源由当前服务 `resources/read` 获取，按 MIME 与大小校验，不读取任意本地路径。
  Host 与壳均拒绝 `application/octet-stream`、未标 MIME 的二进制和非法参数/控制字符，壳不豁免入口；
  无 MIME 的文本仅按 text/plain 交付。WASM 必须声明 application/wasm，执行仍由 allowWasm/CSP 控制。验收：`mcp-app-mime.test.ts` 与壳协议回归。
  内层 CSP/base 先写入可信 head，不在外部 HTML 中寻找插入点；入口不开放通配 CORS，资源仅向 opaque origin 放行。
  沙箱协议的 `/app.html` 以 `text/plain`+nosniff 交付，只有代理壳 `fetch().text()` 后注入 CSP 再以 srcdoc 装载，直接导航不能当 HTML 执行；
  `/resource` 与 `/ui/*` 的 HTML 同样降级为 `text/plain`+`default-src 'none'`，不能借资源 URL 在本实例 origin 下执行内联脚本；
  代理壳 `/index.html` 使用固定极简 CSP（只允许壳内联脚本/样式、同源 `app.html` 与 srcdoc iframe），不继承 App 声明的外部资源域。
  `/resource?uri=` 与 `/ui/<path>` 都必须落回本实例的 `ui://<resourceHost>/…`，协议相对写法、file:/http: 与其他 host 一律 400（`tests/electron/sandbox-protocol.test.ts`）。
  `allowWasm` 须由 Host 校验资源 CSP 元数据中的 boolean 声明，默认关闭，不开放 JS unsafe-eval。
- 工具缺省对 model/app 均可见；显式 visibility 在模型目录、发现、调用和页面调用处落实。
  服务结果 `_meta` 保留给 UI，移出模型文本与脚本结果。
  触发工具的实际输入与结果成对缓存，初始化或后续结果更新先发送标准 tool-input，再发送 tool-result。
- 页面工具名带实例/目录摘要且不超过 64 字符。目录重登撤销旧名；关闭、取消或换代拒绝挂起调用。
  显式 `readOnlyHint && !destructiveHint` 才归只读，其他归 exec；ask 询问，计划模式拦 exec，
  图片结果另过当前模型模态与像素守卫。
- `bindDraft` 只迁移同 scope 到真实会话；旧请求代次失效。草稿只允许只读服务工具。
  `sendMessage` 不伪造会话，使用正常输入提交；后台面板不能写入另一活动会话。
- 文件路由用已准备的草稿目录解析服务范围。草稿晋升时核对真实会话的创建身份与服务范围，同一办公实例可以继续用于定位。
- 内置办公文件视图的 `report_view` 按实例更新内存中的位置和选区。该报告经服务来源、文件租约、票据和代次核验。文件副本导入仍走会话审批。
- 通用 App 的选文保留可读快照。内置办公 App 另提供文档版本、位置及选区画面。用户确认后才导入配图。回到原处先核对实例与版本，再展开原标签并请求查看器高亮。[工作区验收](../测试用例/多标签工作区.md#p1-工作区感知与引用)
- 配图回执按当次预约核对。截图中途切走原标签会使该次截图失效，后续可以重新截取。表格选区超出当前渲染范围时，回跳仅报告已定位到页。[配图接线](../../src/renderer/src/features/workspace/mcp-apps/references.ts) · [办公视图](../../src/plugins/office/ui-view.ts)
- 观测只记录实例、工具、代次等元数据，选区全文、文档正文和票据不进入应用事件日志。
- 标签记录 Host instanceId；只有明确定位结果可按同会话 viewId 聚焦后台标签。
  内置办公 `capture_view` 经 Main 专属 IPC 截取当前活动面板，实例/窗口/文档代次、区域和结果大小均受限。

验收：`tests/host/runtime/mcp/mcp-apps-owner.test.ts`、`tests/integration/office-plugins.test.ts`；
`tests/electron/sandbox-protocol.test.ts` 与 `mcp-app-tab.render.test.tsx` 核两层 iframe/桥接接线；原生权限证据与边界见[内嵌页面](内嵌页面.md#边界)。
`node scripts/probes/electron/check-mcp-apps-electron.mjs` 验证 Electron 40 真沙箱、官方 SDK 握手与 CSP。
外部代表 App、多窗口/切项目与真实模型完整验收见[手测册](../测试用例/插件座.md)。
