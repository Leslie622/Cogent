# IM 上下文与凭据受控供给方案

> **文档状态**：设计草案（待审批，尚未实施实现代码）。  
> **配套方案**：[无头常驻与视图延迟挂载方案](无头常驻与视图延迟挂载方案.md) · [双形态平台抽象与独立装配方案](双形态平台抽象与独立装配方案.md) · [IM3 插件化实施总纲](../IM3插件化接入方案.md) · [跨仓接口与制品合同](跨仓接口与制品合同.md)

---

## 1. 目标与问题定义

### 1.1 要解决的真实问题

Cogent 作为 IM3 的第一方核心插件，后续需要执行一系列依赖 IM 服务端身份与配置的能力：企业技能同步、在技能脚本执行期间访问受鉴权的 IM 接口、按 IM 环境配置读取服务端点，以及为未来统一协议后的远端 WS 实时调用提供鉴权凭据。

但核查当前双仓实现存在三处阻断：

1. **宿主侧全量剥离，缺乏第一方受控供给口**：`I/electron/main/features/plugins/platform.js:295-305` 的 `publishAccount` 虽然会把 `userInfo`（含 `accessToken`）与 `appConfig`（`global.config`）交给 `manager.setContext(...)`，但 `I/electron/main/core/plugins/plugin-manager.js:480-490` 对所有非 legacy 插件一律只暴露脱敏后的 `accountSnapshot`（仅含 `{ revision, accountGeneration, authenticated, scope }`），屏蔽了 Token 与全部配置字段。
2. **宿主能力清单只有 UI 动作，且强绑定存活视图**：`I/electron/main/features/plugins/capability-catalog.js:1-11` 目前仅登记了 `files.pick@1`、`capture.screen@1`、`contacts.select@1`、`chat.open@1` 四项 UI 能力；并且 `I/electron/main/features/plugins/host-capabilities.js:95-127` 与 `platform.js:209-213` 将 `imHost.invoke` 绑定到存活的 `WebContents`（`primary().owner`），在无头常驻阶段根本无法调用。
3. **凭据消费边界必须比旧版更严格**：IM3 旧 Agent 曾通过 `AI_CHAT_USER_TOKEN` 在命令执行子进程中为技能脚本注入 IM Token（`I/doc/agent/工具与命令执行.md:72-79`），但绝不能把完整 `global.userInfo` / `global.config` 裸传给任意插件，也绝不能把 Token 混入 Cogent 技能正文模板展开（[技能座](../../模块/技能座.md)）、System Prompt、转录日志或渲染层 IPC。

### 1.2 核心目标

1. **最小权限白名单供给**：IM3 通过现有的「能力目录 + `pluginNativeApprovals` + `pluginGrants` + 清单声明」四重门禁，向受审第一方原生插件（Cogent）受控开放 **IM 身份凭据** 与 **精选 `global.config` 切片**，并支持**无头态 Main 侧直接拉取与变更订阅**。
2. **禁止裸透传与越权暴露**：严禁通过公共 `window.imHost` 向普通插件页面暴露任何 Token 或内部配置；严禁将完整 `global.userInfo` / `global.config` 直接抛给插件；严禁 Cogent 渲染进程（`window.cogent`）读取 IM `accessToken` 明文。
3. **动态刷新、切号吊销与安全消费**：打通 IM3 登录/用户信息更新/Token 续期/登出事件 → Cogent Main 内存 → Cogent Host 内存表（零 Host 盘面落盘）的实时单向同步；技能脚本消费 Token 时，只在子进程执行边界经受控环境变量注入，并保障切号即刻失效与日志脱敏。

---

## 2. 同主题源码对照与现状核查

### 2.1 `reference/` 同主题实读对照

实读版本对应仓库根 [reference.lock.json](../../../reference.lock.json) 锁定提交：

| 仓库与锁定提交 | 实读文件与行号 | 机制要点 | 对本方案的启示 |
| --- | --- | --- | --- |
| `deepseek-harness` (`841f76d3c`) | `packages/credentials/credentials/src/index.ts:1-40` | 凭据“引用”与“实际密文”彻底分离；消费者每次操作按需解析当前凭据值，凭据刷新后下一次调用立即生效而**无需重启插件或引擎**，配置界面永不见明文 | IM Token 刷新/续期走增量事件更新 Host 内存槽位，下一次接口调用或脚本执行直接读最新值，不触发 Host 重启 |
| `deepseek-harness` (`841f76d3c`) | `packages/host/authentication-desktop/src/index.ts:11-41` | 桌面主进程私有凭据只在 Main ↔ Host 内存私有通道流动，绝不进入浏览器 Cookie 或渲染页上下文 | IM `accessToken` 只在 IM3 Main → Cogent Main → Cogent Host（stdio）三条受信内存链路流动，**禁止回传给任何渲染进程** |
| `pi` (`b4afdddf4`) | `packages/coding-agent/src/core/tools/bash.ts:206-253` | `BashToolOptions.spawnHook` 在每次子进程启动前基于 `getShellEnv()` 构造独立的 `BashSpawnContext.env`，既能按本次执行动态叠加环境变量，又不污染 Host 全局 `process.env` | Cogent 的 [bash-execution.ts](../../../src/host/runtime/bash-execution.ts#L73-L106) 已接入 `spawnHook`，可直接在每次子进程启动前从内存态凭据表按需注入受控变量，避免写进 `process.env` 泄漏给无关子进程（如 MCP stdio、办公 worker） |

### 2.2 双仓现状精确核查

- **IM3 登录与配置真源**：
  - `I/electron/main/features/session/auth-flow.js:80-112`：`login` IPC 写入 `state.userInfo`（含 `accessToken: data.accessToken.access_token` 及用户基础字段）并同步 `global.userInfo`，执行 `mergeUserInfoConfig()` 将用户级 `base`/`pc` 配置合并进 `global.config`，随后调用 `publishAccount()`。
  - `I/electron/main/features/session/auth-flow.js:137-141`：`changeUserInfo` IPC 合并更新 `state.userInfo` / `global.userInfo`，随后调用 `publishAccount()`。
  - `I/electron/main/features/session/exit-flow.js:24,74`：退出登录时置空 `global.userInfo = null`，并调用 `publishAccount(null)` 撤销全部账号级授权与插件上下文。
  - `I/electron/main/core/config-loader.js:187`：远程配置拉取或断网重拉完成后更新 `global.config`（后续需确保重拉成功时也触发一次配置切片快照更新）。
- **Cogent Host 凭据注入既有纪律**：
  - [host-main.ts](../../../src/host/host-main.ts#L425-L439)：`handleInitialize` 明确拒绝网络传输门注入凭据（`if (transport !== 'stdio') throw InvalidParams`），只允许 Main 进程通过私有 stdio 通道灌入；
  - [credentials.ts](../../../src/host/runtime/credentials.ts#L1-L54)：`CredentialRegistry` 仅驻留内存、零 Host 盘面落盘，重启由宿主重新注入。

---

## 3. 架构与接口设计

### 3.1 安全门禁模型：第一方 Main 专属宿主能力

严格遵守 [跨仓接口与制品合同](跨仓接口与制品合同.md#21-main-适配模块的最小端口)（「内置能力只按需接通，不自动把宿主完整配置或登录对象交给插件」），不绕开能力网关，而是在 `capability-catalog.js` 中对宿主能力做显式分级：

| 能力分级 | 代表能力 | 允许调用入口 | 授权条件 | 是否需要存活 `WebContents` |
| --- | --- | --- | --- | --- |
| **标准 UI 宿主能力**（既有） | `files.pick@1`、`capture.screen@1`、`contacts.select@1`、`chat.open@1` | 公共 `window.imHost` 或受信 Main `ctx.imHost` | 清单声明 + `pluginGrants` | 是（绑定发起者 `WebContents` 导航/销毁代次） |
| **第一方 Main 专属能力**（新增） | `im.auth.get@1`、`im.config.get@1`、`im.context.subscribe@1` | **仅限受信 Main `ctx.imHost`**（公共 `window.imHost` 与 `page-bridge.js` 硬拒绝返回 `UNAUTHORIZED`） | 清单声明 + `pluginNativeApprovals`（本地受审第一方包）+ `pluginGrants`（显式逐项授权） | **否**（绑定插件实例 `record.generation` + `accountGeneration` + `lifecycle.signal`，无头态直接可用） |

> **为什么拆成 `im.auth.get@1` 与 `im.config.get@1` 两个独立能力，而不是一个大接口？**  
> 最小权限分离：未来若存在其他受审第一方插件只需要读取服务地址（`im.config.get@1`）而不需要用户登录令牌（`im.auth.get@1`），可单独授权，避免过度授信。

### 3.2 白名单字段投影契约

#### 3.2.1 `im.auth.get@1`（仅 Main 内存消费）

由 IM3 `host-capabilities.js` 从 `state.userInfo` 与当前 `accountSnapshot` 实时投影构造**新对象**（严禁返回原始引用，防止插件篡改宿主全局对象）：

```ts
export interface ImAuthSnapshot {
  /** 是否处于有效登录态；未登录或已吊销时为 false，其余敏感字段为空 */
  readonly authenticated: boolean
  /** 递增账号代次，与 ctx.lifecycle.accountSnapshot().accountGeneration 对齐 */
  readonly accountGeneration: number
  /** 账号隔离作用域键 */
  readonly scope: string
  /** 当前有效访问令牌（仅当 authenticated === true 时非空；严禁落盘与外泄至渲染层） */
  readonly accessToken: string | null
  /** 令牌可观测元信息（宿主若持有过期时间或版本号则透出，否则为 null） */
  readonly tokenVersion: number
  /** 最小脱敏用户/租户标识（仅保留业务必需键，剔除密码、原始登录凭据、内部私有配置） */
  readonly user: {
    readonly id: string
    readonly name: string | null
    readonly tenantId: string | null
    readonly account: string | null
  } | null
}
```

#### 3.2.2 `im.config.get@1`（精选只读配置切片）

严禁 `JSON.parse(JSON.stringify(global.config))` 全量透传。由 IM3 在 `host-capabilities.js` 维护显式白名单映射表，仅投影第一方 Agent 业务实际依赖且经安全审查的字段：

```ts
export interface ImConfigSlice {
  /** 配置快照递增修订号（配置合并或断网重拉后递增） */
  readonly configRevision: number
  /** 服务端点白名单切片（缺省为 null，不捏造默认值） */
  readonly endpoints: {
    readonly aiServer: string | null
    readonly websocketServer: string | null
    readonly apiServer: string | null
    readonly staticServer: string | null
    readonly fileServer: string | null
  }
  /** 客户端环境与设备标识（供远端注册/接口头使用，对齐 dreambot/index.js:55-64） */
  readonly client: {
    readonly deviceNo: string | null
    readonly appVersion: string | null
    readonly platform: NodeJS.Platform
  }
  /** 经审批开放的 Agent 业务功能开关/远端同步配置子集（显式键名白名单） */
  readonly agent: {
    readonly skillSyncEndpoint: string | null
    readonly featureFlags: Readonly<Record<string, boolean>>
  }
}
```

> **白名单演进纪律**：后续新增任意 `global.config` 透出键，必须同步更新 `@im3/plugin-sdk` 类型定义、IM3 `host-capabilities.js` 白名单映射与契约测试，禁止引入通配符（`*`）或任意键透传参数（如 `getConfig(anyKey)`）。

#### 3.2.3 `im.context.subscribe@1`（推拉结合的刷新与吊销机制）

在 `ctx.imHost` 端口上增加 Main 侧订阅方法（`@im3/plugin-sdk@1.4.0`）：

```ts
export interface ImContextChangeEvent {
  readonly kind: 'auth-changed' | 'auth-revoked' | 'config-changed'
  readonly accountGeneration: number
  readonly revision: number
}

// ctx.imHost 扩展：
subscribe(
  name: 'im.context.subscribe@1',
  listener: (event: ImContextChangeEvent) => void,
): () => void
```

**为什么采用「轻量通知 + 主动按需拉取（Signal + Pull）」而非直接在广播事件里塞 Token？**

1. **减少明文复制面**：事件总线、诊断跟踪器只经过 `{ kind, accountGeneration, revision }` 元信息，Token 明文永不出现在事件队列或日志中。
2. **避免乱序与过期覆盖**：Cogent Main 收到通知后，立即调用 `ctx.imHost.invoke('im.auth.get@1')` / `im.config.get@1`，并用 `accountGeneration` 与 `tokenVersion` 做单调序校验，确保旧请求不会覆盖新令牌；收到 `auth-revoked` 时先**同步清空**本地内存并通知 Host 吊销，不等异步拉取。
3. **支持 Token 续期无需重启插件**：如果只是同一账号（`scope` 未变）下的 `accessToken` 刷新（如 `changeUserInfo` 或未来独立续期接口），`plugin-manager.js` 不触发 `deactivatePlugin`，只发出 `auth-changed`，Cogent 在不中断正在运行的会话的前提下无缝替换 Host 内存中的 Token。

---

## 4. 数据流、内存同步与技能脚本消费边界

### 4.1 端到端数据与信任流向

```mermaid
flowchart LR
    subgraph IM3Main["IM3 Electron Main (信任根)"]
        AuthFlow["auth-flow / exit-flow / config-loader"]
        CapGate["host-capabilities (白名单投影 + 4 重门禁)"]
        AuthFlow -->|"state.userInfo & global.config"| CapGate
    end

    subgraph CogentMain["Cogent Main 适配 (同进程，受审第一方)"]
        Bridge["PlatformContextProvider (仅内存缓存)"]
        IPCGuard["window.cogent IPC (严禁暴露 accessToken)"]
    end

    subgraph CogentHost["Cogent Host (独立 Node 进程)"]
        InitRPC["stdio: initialize / platform.context.update"]
        MemReg["PlatformSessionRegistry (仅内存，零落盘)"]
        BashHook["bash-execution.ts spawnHook"]
        SkillPrompt["skill expandTemplateVars (纯非机密)"]
        FutureConsumers["技能同步 / IM API / 未来远端通道"]
    end

    CapGate -->|"im.auth.get@1 / im.config.get@1"| Bridge
    CapGate -.->|"im.context.subscribe@1 (仅元信息)"| Bridge
    Bridge -->|"仅脱敏状态: authenticated/userName"| IPCGuard
    Bridge -->|"仅 stdio 私有管道"| InitRPC
    InitRPC --> MemReg
    MemReg -->|"按策略注入子进程 env"| BashHook
    MemReg --> FutureConsumers
    MemReg -.->|"严禁流向"| SkillPrompt
```

### 4.2 Host 侧内存表与协议边界

1. **专用内存注册表 `PlatformSessionRegistry`**（与模型 API Key 的 `CredentialRegistry` 并列存放于 `src/host/runtime/platform/`，不混入 `providerId -> apiKey` 映射表，避免误暴露给模型列表或 pi `ModelRuntime`）：
   - 只在 Host 内存中持有当前 `accountGeneration`、`authenticated`、`accessToken`（内存字段，不参与 `JSON.stringify` 序列化）、脱敏 `user` 与 `endpoints` 切片；
   - **零 Host 盘面落盘**：绝不写入 `~/.cogent/` 或插件数据目录下的任何 JSON/JSONL/SQLite/缓存文件；
   - **传输门强守卫**：参照 [host-main.ts](../../../src/host/host-main.ts#L427-L439)，`initialize` 中的 `platformContext` 字段与运行期增量 RPC `platform.context.update` **只接受 `transport === 'stdio'`**，HTTP/WS 网络门一律拒绝返回 `InvalidParams` / `Forbidden`。
2. **渲染层零明文红线**：
   - `window.cogent` 只允许向渲染层提供**脱敏后的只读状态**（如 `{ authenticated: boolean, userName: string | null, mode: 'im3' | 'standalone' }`），用于设置页或顶栏展示当前登录态；
   - 任何 IPC 通道均禁止向渲染进程返回 `accessToken` 明文（也不向 `console`、`embedded`、`guest`、`MCP Apps` 沙箱暴露）。

### 4.3 技能脚本执行时的 Token 注入与隔离（继承并加固旧 Agent 纪律）

对比 IM3 旧实现（`I/doc/agent/工具与命令执行.md:72-79`）与 Cogent 现有技能座纪律（[技能座](../../模块/技能座.md)）：

| 位置 | 允许放 IM Token 吗？ | 说明与强制约束 |
| --- | --- | --- |
| 技能正文模板展开（`expandTemplateVars`） | **严禁** | 模板展开结果会进入模型上下文（System/User Prompt）和会话 JSONL 转录；`expandTemplateVars` 坚持只放非机密变量（如路径、项目信息、可选非敏感 `IM_API_BASE`）。 |
| Host 全局 `process.env` | **严禁** | 写进 `process.env` 会无差别遗传给第三方 MCP stdio Server、办公 LibreOffice Worker、归档 Worker 等所有子进程，造成凭据横向泄露。 |
| `bash-execution.ts` `spawnHook`（按需子进程 `env`） | **受控允许** | 仅在构造当前 Agent Bash 子进程环境时，由 `PlatformSessionRegistry` 按需读取最新内存 Token 注入，例如：`IM_ACCESS_TOKEN`（及兼容旧技能脚本的别名 `AI_CHAT_USER_TOKEN`，开关可控）与非敏感服务地址 `IM_API_BASE` / `IM_AI_SERVER`。 |
| 第三方插件/未授信技能或只读沙箱工具 | **默认不注入（进阶收紧项）** | 首批可按「用户主会话 + 已登录有效态」通过配置/策略控制是否向 Bash 子进程注入，同时在输出捕获与诊断日志侧叠加与 IM3 `diagnostics/uploader.js:156` 同款的 Token 正则脱敏守卫，防止命令意外 `echo` 泄露到诊断包。 |

> **注意一个关键安全权衡（须在评审时确认）**：  
> 当模型拥有任意 `bash` 执行权时，如果默认对**每一次** `bash` 命令都注入 `IM_ACCESS_TOKEN`，恶意的提示词注入（Prompt Injection）可能诱导模型运行 `env` 或 `echo $IM_ACCESS_TOKEN` 将令牌打印到工具输出中。因此本方案建议采用**两层防护**：
> 1. **输出脱敏护栏**：在 `bash-execution.ts` 或 `event-projector.ts` 对工具 stdout/stderr 返回给模型和转录前，对当前活跃 `accessToken` 做精确字符串替换（`[REDACTED_IM_TOKEN]`），使模型即便打印环境变量也无法在上下文中读出原文；
> 2. **按需作用域收紧（推荐选项）**：长远建议配合技能 Frontmatter 显式声明（如 `requires-im-auth: true`）或仅对企业授信技能目录触发注入，而非盲目对所有普通工作区命令常驻注入。首期先完成“内存注入 + 精确值脱敏 + 切号即清”，并在文档中明确声明该防护边界。

---

## 5. 双仓改动落点清单

### 5.1 IM3 宿主侧（`D:\Desktop\im3-plugin`）

1. **`packages/im3-plugin-sdk/`（`1.4.0`）**：
   - 新增 `ImAuthSnapshot`、`ImConfigSlice`、`ImContextChangeEvent` 类型与校验器；
   - `ctx.imHost` 扩展 `subscribe(name, listener)`。
2. **`electron/main/features/plugins/capability-catalog.js`**：
   - 登记 `im.auth.get@1`、`im.config.get@1`、`im.context.subscribe@1`，并附加元数据 `{ firstPartyOnly: true, requiresWebContents: false }`。
3. **`electron/main/features/plugins/host-capabilities.js`**：
   - `dispatch` 支持无 `WebContents` 的 Main 侧调用上下文（校验 `pluginId`、`record.generation`、`accountGeneration`、`lifecycle.signal`、`pluginNativeApprovals`、`pluginGrants`）；
   - 实现 `im.auth.get@1` 与 `im.config.get@1` 的白名单深拷贝投影；
   - 显式拦截来自公共 `window.imHost`（`page-bridge.js`）对 `firstPartyOnly` 能力的任何调用，返回 `UNAUTHORIZED`。
4. **`electron/main/features/plugins/platform.js`**：
   - 解耦 `imHost.has/status/invoke` 对 `primary()` 的依赖；
   - 实现 `imHost.subscribe('im.context.subscribe@1', listener)`；
   - 接入 `publishAccount()` 与 `config-loader.js` 的配置更新回调，驱动 `auth-changed` / `auth-revoked` / `config-changed` 通知。
5. **`electron/main/core/config-loader.js`**：
   - 在 `getConfig()` 成功写回 `global.config` 后，增加一行通知 `plugins/platform` 发布配置变更事件（保持对原登录与页面 `onConfigLoad` 零影响）。

### 5.2 Cogent 侧（`D:\Desktop\Cogent`）

1. **`src/protocol/`**：
   - `InitializeParams` 新增可选 `platformContext`（脱敏标识 + 端点切片 + 内存 Token）；
   - 新增 stdio 专属 RPC 方法 `platform.context.update`（全量替换或置空当前平台会话快照）。
2. **`src/host/runtime/platform/session-registry.ts`**（新文件，纯 Node，零 Electron 依赖）：
   - 实现 `PlatformSessionRegistry`：内存持有 + 单调 `accountGeneration` 校验 + 精确 Token 脱敏工具 `redactSecret(text)` + `dispose()` 退出清零。
3. **`src/host/host-main.ts`**：
   - 实例化 `PlatformSessionRegistry`；
   - `handleInitialize` 与 `platform.context.update` 强制校验 `transport === 'stdio'` 后同步至注册表；
   - 将受控环境提供器注入 `SessionManager` → `createCogentBashTool`。
4. **`src/host/runtime/bash-execution.ts`**：
   - 扩展 `createCogentBashTool(cwd, options?)` 在 `spawnHook` 中按策略注入受控 IM 环境变量（不污染 `process.env`），并在工具输出边界执行精确 Token 脱敏。
5. **`scripts/plugin/artifact.mjs`**：
   - 在清单 `optional`（或按产品要求 `requires`）中声明 `im.auth.get@1`、`im.config.get@1`、`im.context.subscribe@1`，并在 IM3 打包审批清单中显式授予第一方权限。

---

## 6. 边界、风险与明确排除项

### 6.1 异常与安全边界

| 场景 | 预期行为与守卫 |
| --- | --- |
| **普通第三方插件或页面尝试调用 `im.auth.get@1`** | 即使在清单中声明了该能力，因未通过 `pluginNativeApprovals` 或来自公共 `window.imHost`，网关直接拒绝返回 `UNAUTHORIZED`。 |
| **IM3 尚未完成 `getConfig()` 或字段缺失** | `im.config.get@1` 对缺失键返回 `null`，不抛出未处理异常；后续 `config-loader.js` 断网重拉成功后触发 `config-changed`，Cogent 自动增量刷新。 |
| **同一账号下 Token 刷新（`changeUserInfo` / 续期）** | 发出 `auth-changed`，Cogent 增量更新 Host 内存表，**不销毁 Host、不中断当前对话回合**，下一次接口调用或脚本执行立即用新 Token。 |
| **退出登录或切换账号** | `publishAccount(null)` 发出 `auth-revoked` 并撤销旧插件实例；Cogent Main 同步下发空快照清空 Host 内存并销毁旧 Host，确保绝无旧账号 Token 残留给新账号。 |
| **Host 异常崩溃后自动或手动重启** | Cogent Main 在 `HostManager` 下一次 `initialize` 握手时重新从内存中向新 Host 注入最新的 `PlatformContext`，无需重新登录 IM3。 |

### 6.2 明确排除项及理由

| 排除项 | 原因（依赖 / 安全 / 成本） |
| --- | --- |
| **不向插件开放完整 `global.userInfo` / `global.config` 对象** | 安全与演进耦合：裸传宿主内部大对象会让插件依赖未文档化字段，破坏 IM3 重构空间，且存在密码/Cookie/内部凭证泄漏风险。 |
| **不在 IM3 侧修改远程 static 页面来主动刷新 Token** | 违反 [总纲](../IM3插件化接入方案.md#2-已确认的产品要求)「远程 static 零改动」红线；若未来服务端新增独立无界面 Token 刷新机制，可平滑挂接到 IM3 Main 的 `auth-changed` 通知点，无需改本合同。 |
| **不在本方案内定义具体企业技能同步接口协议或远端 WS 协议** | 依赖约束：后端接口与统一 WS 协议待独立定稿；本方案只负责把合法的凭据与服务端点安全、实时地送到 Cogent Main 与 Host 内存。 |

---

## 7. 验收标准

1. **门禁与越权拒绝测试**：
   - 非第一方测试插件（无 `pluginNativeApprovals`）声明并调用 `im.auth.get@1` / `im.config.get@1`，返回 `UNAUTHORIZED`；
   - 普通页面经 `window.imHost` 调用上述能力，返回 `UNAUTHORIZED`；
   - Cogent 渲染进程经 `window.cogent` 无法获取 `accessToken` 明文。
2. **无头态拉取与投影完整性**：
   - Cogent 处于无头常驻态（`primaryContents === null`）时，可成功调用 `im.auth.get@1`、`im.config.get@1` 并订阅 `im.context.subscribe@1`；
   - 返回对象仅包含白名单字段，修改返回对象不会反向污染 IM3 `global.userInfo` / `global.config`。
3. **动态刷新与吊销闭环**：
   - 触发 IM3 `changeUserInfo` 更新 Token 后，Cogent Host 内存中的 Token 在 1 秒内更新为新值，且 Host PID 不变、在途会话不中断；
   - 触发 IM3 登出（`publishAccount(null)`）后，Cogent 内存 Token 立即清空且旧 Host 排空退出；
   - 网络门（HTTP/WS）直接发送 `platform.context.update` 或带 `platformContext` 的 `initialize` 被 Host 明确拒绝。
4. **磁盘零落盘与脚本脱敏回归**：
   - 全程检查插件数据目录与 `~/.cogent/`，磁盘任意文件（含 JSONL 会话转录、观测日志、配置文件）中均不得出现 `accessToken` 原文；
   - 在集成测试中通过 Bash 工具执行读取 `IM_ACCESS_TOKEN` 的脚本：脚本内部可拿到真实 Token 访问本地 mock HTTP 服务，但若脚本将 Token 打印到 stdout/stderr，返回给模型与写入转录的文本中被脱敏为 `[REDACTED_IM_TOKEN]`；
   - 确认 Host `process.env` 中不包含 `IM_ACCESS_TOKEN` / `AI_CHAT_USER_TOKEN`（不会泄漏给 MCP stdio 子进程或办公 worker）。
