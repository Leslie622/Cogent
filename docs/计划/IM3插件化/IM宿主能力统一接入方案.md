# IM 宿主能力统一接入方案

Cogent 和 IM3 在开发期同步调整，原生插件统一接收 `ctx.im`。本方案取代原上下文供给与双形态装配草案。登录后启动 Host 和首次打开时挂载页面沿用已有流程。[跨仓合同](跨仓接口与制品合同.md) · [无头常驻](无头常驻与视图延迟挂载方案.md) · [模块入口](../../模块/IM3插件接入.md) · [其他接入问题](插件接入易用性问题清单.md)

## 1. 开发者怎么用

IM3 负责登录、当前用户、生效配置和窗口动作。Cogent 负责技能同步、模型调用、Agent 和工具。两个项目随当前开发接口一起构建。SDK 归档号 `1.5.0` 用于锁定两仓消费的同一份契约，方法直接用普通名字。

```ts
const im = ctx.im
const name = im.user?.name
const stop = im.on('userChanged', user => updateDisplayName(user?.name))

async function chooseAndOpenChat() {
  const selection = await im.native.selectContacts({ limit: 1 })
  if (selection?.length) await im.native.openChat(selection[0].id)
}
```

点击时执行选人，用户确认后跳转到会话。选择结果只有联系人的 ID 和名称。视图还没打开时，后台已经可以取得获准的用户和服务配置。

客户选装只填插件 ID。打包器根据发行方为目标平台锁定的制品与审批取得权限。

```json
{ "plugin": ["cogent"] }
```

### 技能同步

Cogent 的原生适配器按当前请求读取 `ctx.im.config?.chatServer` 和 `ctx.im.auth.getAccessToken()`。Cogent 自己的 Node Host 经私有 stdio 取得这两个值，直接请求服务。接口路径、要用哪个服务、认证格式、分页和落盘都由 Cogent 的业务决定。现阶段用合成服务验证接线和分页，生产技能端点待服务方确认。

## 2. 对象与权限

| 成员 | 约定 |
| --- | --- |
| `im.user` | 只读的 `{ id, name, tenantId }`。有用户数据和对应许可时提供投影，缺少的字段为 `null` |
| `im.config` | 已生效的服务地址。首批包含 `server`、`chatServer`、`aiServer`、`staticServer`、`fileServer`，按字段授权 |
| `im.auth.getAccessToken()` | 受审原生插件同步按需获取当前 IM 访问令牌，未登录或身份暂不可用时返回 `null`。缺授权或实例撤销走明确错误 |
| `im.native` | `pickFile()`、`captureScreen()`、`selectContacts({ limit })`、`openChat(target)`。使用当前主视图和容器，复用 IM 已有交互 |
| `im.on(event, listener)` | 提供类型化的 `userChanged`、`configChanged`、`authChanged`。返回退订函数，实例撤销时回收。授权事件只带状态 |
| `im.status` | 用户、配置、授权及动作的只读可用状态。调用动作时重新校验实例、主视图和授权 |

`im` 对象随实例稳定，用户与配置读取当前只读快照。窗口动作的用户取消返回 `null`。无窗口、移窗中、繁忙、超时或实例撤销按统一错误合同处理。[SDK 类型](../../../vendor/im3-plugin-sdk-1.5.0.tgz) · [请求与事件规则](跨仓接口与制品合同.md#22-请求与事件规则)

原生审批保存在制品之外，绑定插件 ID、版本、平台、索引摘要、入口和 scheme。仅开放核准的字段和方法，Token 需要单独授权。制品或权限变化后生成对应审批。开发时由 IM3 显式选择当前本机原生插件的 IM 访问范围，开发插件可联调用户、配置、Token 和窗口动作。

| 插件 | 例子 |
| --- | --- |
| Cogent | 读取显示名、`chatServer` 和当前 Token，调用四个窗口动作 |
| inventory | 只读显示名和选人。读取 Token 返回未授权 |
| 普通插件页面与 sidecar | 使用各自的窗口和服务端口 |

库存插件和 Cogent 使用同一对象工厂。新增同类插件只需提供制品及审批。

## 3. 接线与归属

```text
IM3 登录、用户资料和服务配置 → 按账号发布当前投影 → ctx.im
Cogent 主页面 → window.cogent.im → 页面专属 IPC → ctx.im.native → IM3 窗口服务
Cogent Node Host → 同代私有 stdio → Cogent Main 取当前 Token 和地址
                → 向配置服务发请求 → Cogent 消费结果
```

- **IM3** 在 `electron/main/features/plugins/im-context.js` 提供对象与字段投影。`host-capabilities.js` 执行窗口动作。`platform.js` 管理账号交接和激活。登录配置与刷新沿用 IM 的合并时序，只有解析及合并成功才发布新值。切号或退出同步撤销旧实例，等待实际工作排空。
- **Cogent 壳** 由 Main 适配器绑定当前插件实例。主页面只有用户展示与具名窗口动作，`window.cogent.host` 管呈现。页面重载、弹出与收回由原视图和文档生命周期收尾。[Main 适配器](../../../src/electron/main/plugin/im-adapter.ts) · [页面桥](../../../src/electron/preload/im-bridge.ts)
- **Cogent Host** 每次请求现取令牌与地址。握手和变化通知只交接修订号与可用性。授权变化后取消旧请求，响应回来时再次检查。HTTP 客户端保留地址上的部署路径，拒绝重定向。令牌只用于这次请求，不进入页面、通用 RPC、模型、工具、日志或环境变量。[Host 客户端](../../../src/host/runtime/im/chat-client.ts) · [私有协议](../../../src/protocol/im-session.ts)

## 4. 开发与验收

Cogent 根目录运行 `npm run dev:plugin`。等待终端打印 `READY` 后，在 IM3 根目录启动 `npm run dev -- --plugin-dev <link.json> --plugin-dev-im=cogent`。`link.json` 使用 Cogent 实际打印的路径。制品联调使用外部索引摘要及匹配的审批，联调参数仅由未打包的 IM3 读取。[开发命令](G5-双仓联调与完整工作区.md)

| 场景 | 验收标准 |
| --- | --- |
| 原生能力 | Cogent 主工作区经具名方法选人、开聊。inventory 通过同一 SDK 使用选人，未授权字段和方法受限。无主视图时窗口动作不可用 |
| 首次登录和重启 | 工作区未创建时 Host 已启动。该代次完成私有取值，Host 重启后重新读取 |
| 配置与授权变化 | 最新成功配置和同账号续期能更新投影。失败刷新保留上次地址，账号交接丢弃迟到响应。换 Token、登出、切号后取消旧业务 |
| 后台请求 | 合成技能目录每页现取凭据，验证前缀、请求参数、换代和撤销。外部 HTTP/WS 无权调用私有方法 |
| 制品选装 | 按目标匹配外部审批。未知成员、入口、scheme 或摘要不匹配时拒绝。普通页面、DreamBot 与 automation 继续走服务测试 |

计划基线为 Cogent `aedefd438` 和 IM3 `a02ff8989`。技能的真实接口、Linux x64/arm64 桌面和实际客户装配另记实测结果。[测试入口](../../模块/IM3插件接入.md#联调与验收)

## 5. 设计对照

| 对照 | 源码位置与采用原则 |
| --- | --- |
| pi `b4afdddf4` | `packages/coding-agent/src/core/extensions/loader.ts:253-296`、`types.ts:346-373`。为每个实例提供对象，事件返回退订函数 |
| deepseek-harness `841f76d3c` | `packages/credentials/credentials/src/index.ts:210-223,300-307`。操作时现取身份，变更通知独立于凭据值 |
| zcode `a4b444514` | `packages/desktop/src/extension-host/extensionContext.ts:61-89,142-162`。对象与资源绑定实例，清理时只回收自身 |

实读版本由钉板记录。Electron 宿主按顶层文档与发送者校验 IPC。[参照钉板](../../../reference.lock.json) · [Electron 发送者校验](https://github.com/electron/electron/blob/v40.9.3/docs/tutorial/security.md#17-validate-the-sender-of-all-ipc-messages)
