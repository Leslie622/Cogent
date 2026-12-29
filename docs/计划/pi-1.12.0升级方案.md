# pi 内核 1.5.2 → 1.12.0 升级方案

> 2026-12-29 方案已复核，可独立实施。当前尚未升级。
>
> 目标版本：`@earendil-works/pi-{agent-core,ai,coding-agent,mcp}` `1.12.0`（上游 tag `v1.12.0`，`145f6b3a1f92`）
>
> 当前基线：`1.5.2`（`reference.lock.json` 钉 `pi` `v1.5.2`，`b4afdddf44e059c67ccf5097e5317d913521b470`；`reference/pi` 未改动）
>
> 调研依据：npm registry 与 GitHub `earendil-works/pi` `v1.12.0` 四包 `CHANGELOG.md` 及关键源码实读（`output-accumulator.ts`、`bash.ts`、`powershell.ts`、`shell.ts`、`path-utils.ts`、`utils/paths.ts`、`system-prompt.ts`、`agent-session.ts`、`stdio.ts`）。

## 1. 目标

将 Cogent 的四个 pi 内核依赖包从 `1.5.2` 统一升级至 `1.12.0`，保持现有审批边界、工具合同、打包闭包和回归测试稳定。本次单独升级内核，不加入主循环护栏、后台 Shell、PTY 或联网工具。

### 主要收益（仅列与 Cogent 相关的）

- **工具与内核**：修复超长末行 + 空行 `(no output)`（`1.6.0` #12062 / `1.6.1` #12350）、临时输出文件写失败崩溃（`1.6.1` #10585）、`bash` 超时耗时起点偏移（`1.12.0` #11613）；Windows 缓存 Shell 探测并给 `pwsh` 关闭启动遥测（`1.11.0`）；文件工具保留前导 `@` 并优先原样匹配 Unicode 空格（`1.11.0` #12758）；`read` 不再把无视觉能力提示写死进转录（`1.6.0` #12131）；同 tick 并发 `prompt()` 自动排队（`1.8.0` #12186）；批处理中途 abort 补齐 `"Operation aborted"` 结果（`1.6.0` #9986）；修复 `SKILL.md` 常驻内存、超长 diff/会话爆栈、SSE/RPC/MCP 及 `fetchModels` O(n²) 开销。
- **模型、缓存与观测**：新增 GPT-6.2/6.3、Claude Opus/Sonnet 5.6、Gemini Helium、Qwen4 Max、DeepSeek V4.1 Flash 等模型支持；`openai-completions` 仅对 `api.openai.com` 发 `developer` role（`1.6.0` #10741）；`strict: "prefer"` 非标准 schema 自动降级非 strict 重试（`1.6.0` / `1.11.0`）；补齐临时错误/限流/断连重试与 `isContextOverflow()` 误判修复（`1.6.0`–`1.8.0`）；修复 DeepSeek / Codex / Copilot 前缀缓存与 `reasoning_details` 签名；`system-prompt` 新增 `<model>` 段跟随模型切换（`1.9.1` / `1.10.0`）；`onResponse` 覆盖 4xx/5xx 与重试响应头（`1.6.1` #12376）。
- **MCP 与退出**：支持 MCP `2026-07-28` 无状态协议（默认仍先发 `initialize`，仅拒绝时切换，`1.8.0`）；`StdioTransport` 支持 Windows 进程树回收与 `close()` 2 s 兜底（`1.9.1` #12749）；修复字符串请求 ID 回显超时（`1.6.1` #12205）；包加载不再连带加载 `undici`（`1.11.0`）。
- **安全与依赖**：`cross-spawn` `7.0.6 → 7.1.2`（GHSA-ghv9-86vm-4v8m）、`minimatch` `11.0.3 → 11.0.13`（3 个 GHSA）、`undici` `8.12.3 → 8.12.4`（6 个 GHSA）、`semver` `7.8.5 → 7.8.6`（GHSA-rfgr-cjwv-66j6）。Node `engines` 仍为 `>=22.19.0`（当前开发机 `v24.23.0`）。

## 2. 兼容性对照

### 2.1 上游显式 Breaking Changes

| 上游变更（版本） | Cogent 核对 | 结论 |
| --- | --- | --- |
| `getShellConfig()` 返回 `commandTransport: "env"` + `SHELL_COMMAND_ENV_VAR`（`1.8.0`） | 未直接调用 `getShellConfig()`，走 `createLocalBashOperations({ shellPath })`（[bash-execution.ts](../../src/host/runtime/bash-execution.ts#L15)） | 兼容；暂留临时文件传输 |
| `SessionManager.open(path)` 省 `sessionDir` 改用 cwd 默认目录（`1.8.0`） | 显式传入 `sessionDir`（[pi-session-factory.ts](../../src/host/kernel/pi-session-factory.ts#L241)） | 安全 |
| `codemode` 的 `reachesTools` 返回空（`1.10.0`） | 未接入 pi `codemode` 工具，仅将配置枚举归一到 `deferred` | 安全 |
| 移除 `enableInstallTelemetry` / `PI_TELEMETRY`（`1.7.0`） | 零引用 | 安全 |
| `openrouter-images` 改名 `openrouter-chat-images`（`1.8.0`）、移除 `mapStopReasonString`（`1.6.0`）、拆分 `showCacheMissNotices`（`1.6.1`）、TUI `render()` 返回 `readonly string[]`（`1.6.0`） | 零引用 | 安全 |
| `cross-spawn 7.1.2`（`1.8.0`）收紧 Windows 批处理参数 | MCP stdio 的 `command` 若内嵌参数（如 `"npx -y foo"`）会失败，参数必须在 `args`；经 `cmd.exe` 的参数含换行符抛错 | 核对配置与测试样本 |

### 2.2 Cogent 侧必改与必核项

1. **本地补丁需重做**。现有 `patches/@earendil-works+pi-coding-agent+1.5.2.patch` 的上下文已变化。根据 `pi@v1.12.0` `output-accumulator.ts` 核对以下两项。
   - `tempFilePath` / `tempFileStream` 已重构为 `tempFile`，`snapshot()` 返回 `fullOutputFile`；`bash.ts:337-341, 392` 仍对外映射回 `fullOutputPath`，Cogent 的 MCP spill（[pi-session-factory.ts](../../src/host/kernel/pi-session-factory.ts#L520)）不受影响。
   - `getRetainedText()`（`:217-220`）已修 `(no output)`；**但 `getLastLineBytes()`（`:159-162`）在末尾带 `\n` 时仍返回 `currentLineBytes`（即 `0`）**，会导致 [bash-execution.test.ts](../../tests/host/runtime/bash-execution.test.ts#L99) 断言的 `line is XX.0KB` 失败。
2. **文件工具路径解析语义分叉（安全与审批一致性）**：
   - `pi@v1.12.0` `core/tools/path-utils.ts` 改为保留前导 `@`、先试原拼写再按 macOS 变体 → Unicode 空格转普通空格变体回退；`write` 只认原拼写。
   - `pi@v1.12.0` `utils/paths.ts:127-129` **仍只识别小写 `file://`**。
   - Cogent 当前 `resolveToolFilePath`（[paths.ts](../../src/host/runtime/files/paths.ts#L40-L57)）仍无条件 `.replace(/[\u00A0...]/g, ' ').replace(/^@/, '')`，被审批入口（[interaction-broker.ts](../../src/host/runtime/session/interaction-broker.ts#L270)）、写边界（[write-boundary.ts](../../src/host/runtime/write-boundary.ts#L43)）、改动采集（[service.ts](../../src/host/runtime/changes/service.ts#L218) / [service.ts](../../src/host/runtime/changes/service.ts#L269)）及引用提取（[pi-session-factory.ts](../../src/host/kernel/pi-session-factory.ts#L272)）共用。不对齐会导致**审批目标与 pi 实际读写目标不一致**。
3. **系统提示自动多出 `<model>` 段**：实读 `pi@v1.12.0` `core/system-prompt.ts:171-202`，`customPrompt` 只替换 `preamble`，不会跳过 `promptSections.model`；升级后将自动注入模型身份段并随模型切换更新，需核对提示快照与前缀缓存预期。
4. **`onResponse` 触发扩大**：[event-projector.ts](../../src/host/runtime/session/event-projector.ts#L97-L130) 挂载的 `apiResponse` / `subagentApiResponse`（[inspector.ts](../../src/host/runtime/inspector.ts#L422-L429)、[inspector.ts](../../src/host/runtime/inspector.ts#L498-L504)）将多记录 4xx/5xx 与重试响应头，需核对时序与观测断言。
5. **依赖与打包增量**：`pi-ai` 新增直连依赖 `@aws-sdk/credential-provider-node@3.972.82`、`@google/genai` 升至 `3.6.1`、`openai` 升至 `7.59.0`；`pi-coding-agent` 与 `pi-mcp` 新增直连依赖 `@earendil-works/pi-schema@1.12.0`。需复核 `out/main/host.js` 构建产物与打包外置清单/测试。

## 3. 实施方案（6 步）

### 步骤 1：升级四包依赖与锁文件

- 建议将 [package.json](../../package.json#L63-L66) 的四个直接依赖全部精确锁为 `"1.12.0"`，保持补丁与参照版本一致。
- 先移除旧 `patches/@earendil-works+pi-coding-agent+1.5.2.patch` 后安装依赖并更新 `package-lock.json`（期间暂缓依赖 `postinstall` 直到步骤 2 生成新补丁并验证 `npm ci`）。
- 记录实际解析的新增/变更依赖，核对无额外原生 addon 或 `engines` 冲突。

### 步骤 2：重做最小 `output-accumulator` 补丁

- 基于安装后的 `node_modules/@earendil-works/pi-coding-agent/dist/core/tools/output-accumulator.js` 核实 `getLastLineBytes()` 行为。
- 仅保留 `lastClosedLineBytes` 最小改动以修复末尾带 `\n` 时 `getLastLineBytes()` 返回 `0`，生成 `patches/@earendil-works+pi-coding-agent+1.12.0.patch`。
- 不再携带原 `getSnapshotText()` hunk（`v1.12.0` 的 `getRetainedText()` 已覆盖 `(no output)`）；若 `bash-execution.test.ts` 实跑暴露 `tailText` 唯一换行在末尾且含非空前序等残留边界，再按最小范围补回并记录证据。
- 生成补丁后正常执行 `npm ci`，让 `postinstall` 在干净依赖上重放补丁，随后跑 Bash 定向回归。核对旧补丁链接随文件更新。

### 步骤 3：对齐文件工具路径解析与审批/采集入口

按 `pi@v1.12.0` `core/tools/path-utils.ts` 与 `utils/paths.ts` 对齐，确保**审批判定、写边界、本轮改动采集、产物引用**与 pi 实际 I/O 指向同一目标：

1. [src/host/runtime/files/paths.ts](../../src/host/runtime/files/paths.ts#L40-L79)：
   - `resolveToolFilePath(raw, context)` 改为保留前导 `@` 与原始 Unicode 空格（删除 `.replace(/[\u00A0...]/g, ' ').replace(/^@/, '')`）；保留 Windows MSYS/WSL 盘符归一、`~` 展开与「仅接受小写 `file://` URI」。更新第 53 行版本注释为 `1.12.0`。
   - 抽取现有文件候选解析辅助函数（供 `read` / `edit` 共用，对齐 `readCandidates` + `findExisting` 顺序）：原拼写 → macOS 变体（`U+202F`、NFD、弯引号）→ 仅对输入拼写把 Unicode 空格转为普通空格后的变体；用 `lstatSync` 检查真实条目存在性（悬空链接/目录/非 `ENOENT` 错误即停，原拼写存在则永远优先，不回退到其他拼写）。`write` 保持仅认原拼写，不做变体回退。
   - 小写 `file://` 同样参与 `read` / `edit` 候选解析。按 [pi 1.12.0 的 urlForms](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/src/core/tools/path-utils.ts#L61-L78) 逐段解码路径、生成同序变体、逐段编码，保留主机与盘符，避免二次解码。
2. [src/host/runtime/write-boundary.ts](../../src/host/runtime/write-boundary.ts#L43)、[src/host/runtime/session/interaction-broker.ts](../../src/host/runtime/session/interaction-broker.ts#L270)、[src/host/runtime/changes/service.ts](../../src/host/runtime/changes/service.ts#L218) 与 [service.ts](../../src/host/runtime/changes/service.ts#L269)：
   - `write` 继续走 `resolveToolFilePath`（原拼写）；`edit` 统一走上述现有文件候选解析，确保审批与改动采集覆盖的正是 pi `edit` 命中的文件（防止原拼写不存在而 pi 实际改写了普通空格变体文件）。
   - 审批挂起时记录操作类型和实际候选，裁决前按同一规则重新解析。若等待期间出现更优先的原拼写文件、已选文件消失或真实位置改变，拒绝沿用旧授权。
   - `toolFileReferences`（`read` / `edit`）复用同一候选解析，消除 `paths.ts` 内两份重复逻辑。
3. [tests/host/runtime/files/paths.test.ts](../../tests/host/runtime/files/paths.test.ts#L15-L49)：
   - `:15` 移除 `'@FILE'`（不再剥 `@`，`@FILE:///...` 在 pi `1.12.0` 中是字面相对路径），保留 `'FILE'` / `'FiLe'` 拒绝用例并新增 `@FILE://...` 字面路径用例；
   - `:45` 更新 `@C:/my\u00a0files/app.ts` 断言；新增 `@types/global.d.ts`、`会議　メモ.md` 原拼写优先、原拼写缺失时普通空格变体回退、`write` 不回退、以及 `edit` 审批与采集一致性的回归用例。
   - 补 `file://` 编码空格的原拼写优先、原拼写缺失时 `edit` 回退与 `write` 不回退。用真实文件核对审批显示、最终写入、改动采集及引用指向同一目标，并覆盖挂起期间候选变化。

### 步骤 4：复核隐式行为变化、注释与文档

- **系统提示 `<model>` 段**：运行涉及系统提示词的集成测试，确认无快照断言冲突；核对模型切换后 `<model>` 段内容与前缀缓存行为符合预期。
- **`onResponse` 4xx/5xx 与重试观测**：核对 `inspector.ts` 与控制台/观测相关测试，确认重试响应头入流不污染 `streamAgg` 归属且不破坏既有断言。
- **`developer` role**：核对 [model-presets.ts](../../src/shared/model-presets.ts#L334-L421)（DeepSeek/Qwen/ZAI 已显式 `false`）、自定义 provider 配置及 `tests/integration/model-thinking-compat.test.ts`。
- **MCP 兼容与 `cross-spawn 7.1.2`**：复核 [runtime.ts](../../src/host/runtime/mcp/runtime.ts#L603) 的 `CallToolResult` 兼容合同并更新 `1.5.2` 注释；确认仓库内置/插件/测试 MCP 配置无 Windows `command` 内嵌参数写法。
- **Deep import 冒烟测试**：更新 [ps-utf8.test.ts](../../tests/integration/ps-utf8.test.ts#L10-L17) 版本注释并实跑（已确认 `pi@v1.12.0` `powershell.ts:43` 在 `createLocalPowerShellOperations()` 内调用 `cacheShellConfig`，不污染测试 2 的 `vi.stubEnv` 隔离）。
- **打包闭包检查**：复核 [packaging.test.ts](../../tests/packaging/packaging.test.ts) 与 [pack-staging-notice.test.ts](../../tests/shared/pack-staging-notice.test.ts)，检查 `out/main/host.js` 产物及外置包清单是否受新依赖（`@earendil-works/pi-schema`、`@aws-sdk/credential-provider-node` 等）影响。
- **同步负责事实的文档**：实现落地后更新涉及 `1.5.2` 或旧钉板 `b4afdddf4` 的事实句（[工具系统.md](../../docs/模块/工具系统.md)、[工具系统与审批.md](../../docs/技术笔记/能力与通道/工具系统与审批.md)、[MCP座.md](../../docs/模块/MCP座.md)、[MCP座技术笔记](../../docs/技术笔记/能力与通道/MCP座.md)、[钩子座.md](../../docs/模块/钩子座.md) 等；历史实读按 [约定.md §4](../../docs/约定.md#4-文档纪律写任何-docs-文档前) 标注年月）。

### 步骤 5：更新参照仓钉板

- 建议先在 [reference.lock.json](../../reference.lock.json) 的 `pi.sparse` 加入 `packages/mcp`，同步[参照说明](../架构.md#reference-源码参照)。
- 安装完成后按仓库维护流程执行 `npm run reference:update -- pi`，仅同步 pi 到 `v1.12.0`。核对实际 tag 与提交，不手改 `reference/` 内源码，不更新其他仓。
- 若调整了 `pi.sparse`，再执行 `npm run reference:sync -- pi` 并确认 `packages/mcp` 已检出。已有克隆的 [update](../../scripts/maint/sync-reference.mjs#L233) 只切换提交，[sync](../../scripts/maint/sync-reference.mjs#L178) 才应用目录清单。最后执行 `npm run reference:check` 确认已安装版本、清单与本地参照一致。

### 步骤 6：验证与验收

本改动属于应用依赖与锁文件升级，按 [约定.md §1.4](../../docs/约定.md#14-验证范围) **必须执行完整四关**。

实施前记录文档检查基线。当前四份计划尚未被 Git 跟踪，[当前队列](全局架构.md#5-路线与未完成队列) 的链接会触发「未入库」。可用临时 Git 索引纳入这些计划复核，单列实际 `lint` 结果和临时索引结果，不改用户暂存区。

1. **先跑定向高风险回归**（快定位）：
   - `tests/host/runtime/bash-execution.test.ts`
   - `tests/host/runtime/files/paths.test.ts`、`tests/host/runtime/session/session-approvals.test.ts`、`tests/host/runtime/changes/`
   - `tests/host/runtime/mcp/`（`mcp-runtime.test.ts`、`mcp-config.test.ts`、`mcp-apps-owner.test.ts`）
   - `tests/host/runtime/models/`、`tests/integration/{model-thinking-compat,media-request,tools,bash-runtime,ps-utf8,mcp,approval-upgrade,host-cold-startup,pi-bin-domain}.test.ts`
   - `tests/packaging/packaging.test.ts`、`tests/shared/pack-staging-notice.test.ts`
2. **完整四关**：`npm run lint && npm run typecheck && npm run build && npm test`
3. **钉板校验**：`npm run reference:check`
4. **真壳手测（不以单测替代）**：
   - Windows 含前导 `@` 文件（如 `@types/global.d.ts`）和全角空格文件名（`会議　メモ.md`）的 `read` / `edit` / `write` 及 `ask` 档审批弹窗目标；
   - Bash 输出 >50 KiB 末尾带换行与 >8 KiB 长命令；
   - 真实模型对话触发一次 4xx/重试，观察控制台 `api.response` / `api.stream` 记录与顺序；
   - 真实 MCP stdio（含 `npx` / `.cmd` 包装器）连接、调用与退出无残留进程。

## 4. 明确排除项与理由

| 排除项 | 理由 |
| --- | --- |
| 不删除 [bash-execution.ts](../../src/host/runtime/bash-execution.ts#L11-L38) 的 ≥4 KiB 临时文件传输 | 上游 `commandTransport: "env"` 虽修 8 KB 截断，但 Windows 环境变量受 ~32 KB 上限约束；现有回归覆盖 `70_000` 字符 heredoc，删除会丢超长命令能力 |
| 不简化 [transports.ts](../../src/host/runtime/mcp/transports.ts#L25-L45) 的 `OwnedStdioTransport` | 上游 `1.9.1` 已补 Windows 进程树回收与 2 s 关闭超时，但本轮聚焦等价升级；待升级稳定并经真进程验收后另行评估减法 |
| 不在本轮接入 `ModelRuntime.dispose()`、`pi.appendUsage()`、`isMcpInputSchemaDeclarable()`、MCP `2026-07-28` 配置项 | 属新能力接线而非升级必需；避免与内核版本升级混入行为变量 |
| 不移除 [ps-utf8.test.ts](../../tests/integration/ps-utf8.test.ts#L10-L17) 的深路径导入 | 保留兼容较旧运行时 Node 的现状，不在本次升级中扩大改动 |
| 不修改 `src/protocol/`、UI、其他参照仓钉板，不自动执行 `npm run pack` | 无升级依赖；打包验收按发布节点单列 |

## 5. 风险与回退

| 风险 | 缓解与回退 |
| --- | --- |
| `output-accumulator` 补丁上下文变动或边缘回归 | 按 `bash-execution.test.ts` 与 `bash-runtime.test.ts` 实测为准，只保留最小 hunk |
| 路径审批与 pi 实际目标分叉 | 步骤 3 共用一套解析入口，覆盖 `read` / `edit` / `write` 单测与真壳手测 |
| `<model>` 段影响提示快照或缓存 | 跑全量集成测试并核对真实模型请求体载荷 |
| 新依赖增加包体或引入外置/许可变更 | 核对 `packaging.test.ts` / `pack-staging-notice.test.ts` 及 `out/main/host.js` 依赖图；打包前复核 `licenses/` |
| `cross-spawn 7.1.2` 拒收内嵌参数 `command` | 排查内置/测试 MCP 配置并在验收时实测 `.cmd` / `npx` 服务 |
| 整体回退 | 本升级单独成一次改动（不与业务改动混放）；回退 `package.json`、`package-lock.json`、`patches/`、`reference.lock.json` 与步骤 3 改动后重跑 `npm ci` 即可恢复 |

## 6. 实施前预检

2026-12-29，在内存中加载 npm 发布的 `1.12.0` 系列 pi 类型声明，使用 [Node 工程配置](../../tsconfig.node.json) 和 `--noEmit --composite false` 检查，未发现类型错误。其他依赖仍是当前安装版本。依赖安装、补丁重放、运行时行为、完整四关和真壳手测按步骤 6 验收。
