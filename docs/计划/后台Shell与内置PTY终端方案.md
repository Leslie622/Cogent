# 后台 Shell 与内置 PTY 终端实施方案

> 2026-12-28 第一版，状态：**规划草案（待用户审阅，尚未批准实施）**。四仓源码均为 2026-12 实读，版本以 [reference.lock.json](../../reference.lock.json) 当前钉板为准：`pi` `b4afdddf44e0`（v1.5.2）、`deepseek-harness` `841f76d3c519`、`zcode` `a4b4445141eb`、`Pi-meme` `7df034c39985`，辅以 Claude Code 与 OpenAI Codex（`unified_exec`）公开资料。
> 本文区分「已核实事实」「拟议方案」「与参照仓不同的取舍」。审批依据：[AGENTS.md](../../AGENTS.md)。
> 路径缩写：`deepseek-harness` 相对仓库根；`zcode` 的 `core/`、`contracts/`、`adapters/`、`services/` 依次指 `apps/zcode-cli/packages/core/src/`、`apps/zcode-cli/packages/contracts/src/`、`apps/zcode-cli/packages/adapters/src/`、`packages/services/src/`；`pi` 的 `core/` 指 `packages/coding-agent/src/core/`；`Pi-meme` 相对仓库根；Cogent 的 `host/`、`protocol/`、`renderer/` 指 `src/host/`、`src/protocol/`、`src/renderer/src/`。

---

## 0. 目标与范围

解决 Cogent 当前**只有同步阻塞 `bash` 工具、且工作区缺少交互终端**的两项工程短板，同时严守 Windows + 国产 Linux（`GLIBC <= 2.28`）与 IM3 插件双入口的平台红线。

本方案将需求明确拆分为**两条解耦轨道**，避免原生 PTY 的跨平台打包风险拖慢高收益的 Agent 后台进程能力：

| 轨道 | 核心能力 | 原生模块依赖 | 交付阶段 |
| --- | --- | --- | --- |
| **轨道 A：Agent 后台 Shell 作业** | `bash` 支持 `run_in_background` 与超时自动转后台；配套 `shell_output` / `shell_list` / `shell_stop`；结束自动推送通知（复用子会话合成回合/合流机制）；进程树强隔离与环形缓冲/落盘 | **无原生依赖（零 glibc 风险）** | **M0（先行交付）** |
| **轨道 B1：工作区内置用户 PTY 终端** | 工作区新增 `terminal` 标签页（`xterm.js` + Host `node-pty` + `@xterm/headless`），支持多终端、保活切换、无损重连、背压与拖拽节流、缺失原生库时优雅降级 | `node-pty`（Host Node 22 N-API） | **M1** |
| **轨道 B2：Agent 交互式 PTY 与用户接管** | 面向需要真实 TTY 的交互程序（REPL/SSH/TUI/dev server 交互），允许 Agent 读写可控 PTY 并在工作区实时可见；用户键入即无缝接管 | 复用轨道 B1 | **M2（可选进阶）** |

---

## 1. 现状与硬约束

基于 Cogent 源码与打包链路已核实的事实：

| 接缝 / 约束 | 已核实事实 | 对本方案的硬性影响 |
| --- | --- | --- |
| 现有 `bash` 执行链 | [bash-execution.ts](../../src/host/runtime/bash-execution.ts#L12-L108) 在 Windows 优先用随包 MSYS2 `usr/bin/bash.exe`，`>= 4 KiB` 命令走独占临时文件传输（[约定 §1.2 第 32 条](../约定.md#12-常见反模式)），剥离 `BASH_ENV`/`ENV`/`SHELLOPTS`/`BASHOPTS`/`CDPATH`/`GLOBIGNORE`/`BASH_FUNC_*`；[toolchain-env.ts](../../src/host/runtime/toolchain-env.ts#L104-L176) 与 [subprocess-environment.ts](../../src/node/subprocess-environment.ts#L2-L16) 维护严格环境白名单，防止 API Key 泄露给子进程 | 后台 Shell 与 PTY 必须复用同一环境净化与 MSYS2/工具链路径解析逻辑，不可绕开环境变量过滤 |
| 输出截断与落盘 | [tool-spill.ts](../../src/host/runtime/tool-spill.ts#L18-L37) + [artifact-retention.ts](../../src/host/runtime/artifact-retention.ts#L1-L86) 已实现按会话引用的临时产物管理与回收 | 后台 Shell 大输出文件直接落在会话受控产物目录，随会话删除自动回收，不留孤儿临时文件 |
| 审批与计划模式 | [tool-meta.ts](../../src/host/runtime/tool-meta.ts#L36-L49) + [approvals.ts](../../src/host/runtime/approvals.ts#L1-L128)：`bash` 归 `kind: 'exec'`，`ask`/`autonomous` 询问、`auto` 自动、Plan Mode 拦截 | `bash(run_in_background: true)` 必须沿用 `exec` 审批与 Plan Mode 拦截；`shell_list`/`shell_output` 归 `read` 只读，Plan Mode 可查看既有作业 |
| 子会话推送与合流先例 | [subagents/service.ts](../../src/host/runtime/subagents/service.ts) 与[决定 45](../决定.md)已打通：父忙时在下一步经 `steer(all)` 一次合流，父闲时起隐藏前缀的合成回合 | 后台 Shell 完成/异常退出通知直接复用同一条合流/合成回合通道，彻底杜绝模型 `sleep` 忙轮询 |
| 工作区标签与保活 | [workspace.ts](../../src/renderer/src/stores/workspace.ts#L13-L37) 定义 `WorkspaceTab` 判别联合；[WorkspaceSurface.tsx](../../src/renderer/src/features/workspace/WorkspaceSurface.tsx#L68-L90) 与 [L231-L241](../../src/renderer/src/features/workspace/WorkspaceSurface.tsx#L231-L241) 对非文件标签采用 `display: none` 保活挂载；入口在 [WorkspaceLauncher.tsx](../../src/renderer/src/features/workspace/WorkspaceLauncher.tsx#L22-L46) | `terminal` 标签天然复用 `WorkspaceSurface` 保活容器，切去预览/网页标签再切回不会销毁 xterm 实例和滚动历史 |
| **双 Node ABI 与打包禁重编** | Main 跑 **Electron 40.9.3**，Host 跑**自带独立 Node 22**；[packaging/build.mjs](../../packaging/build.mjs#L238-L239) 明确设 `npmRebuild: false, buildDependenciesFromSource: false`；[electron.vite.config.ts](../../electron.vite.config.ts#L119-L143) 管理 external 列表 | **`node-pty` 必须运行在 Host 进程并对齐 Node 22 N-API ABI（非 Electron ABI）**，纳入 external 且按三平台离线锁仓预置，不能依赖 `electron-builder` 现场重编 |
| **硬门禁：`GLIBC <= 2.28`** | [office-audit.mjs](../../packaging/lib/office-audit.mjs#L256-L318) 的 `auditElfAbi(resourcesDir, '2.28')` 递归扫描 `resources/` 下所有 ELF，任意二进制依赖 `> GLIBC_2.28` 即**构建失败**；[runtime-closure.mjs](../../packaging/lib/runtime-closure.mjs#L191-L237) 目前仅裁剪 `@earendil-works/pi-tui/native`；[决定 54](../决定.md) 确立了无兼容二进制时优雅降级先例 | `pty.node` 与 `spawn-helper` 必须满足 `GLIBC <= 2.28`（验证或使用 manylinux2014/Debian 10 容器预编），`spawn-helper` 保留 `0o755` 且放 `app.asar.unpacked`；加载失败时仅降级禁用终端标签，绝不阻断 Host 与轨道 A 启动 |
| **IM3 双入口与不分包约定** | [application/runtime.ts](../../src/electron/main/application/runtime.ts#L30-L140) 与 [plugin-entry.ts](../../src/electron/main/plugin/plugin-entry.ts#L62-L87) 共用同一 Host 引擎；[决定 41](../决定.md) 要求渲染层功能代码不分包（[no-feature-code-splitting.test.ts](../../tests/renderer/no-feature-code-splitting.test.ts) 守卫） | PTY 放在 Host 侧让独立版与 IM3 插件天然共享；`@xterm/xterm` 静态入包体积（未压缩约 350–450 KiB，远小于现存 14 MiB）需评估是否纳入常规入口或按 worker/addon 边界处理 |

---

## 2. 调研对照（四仓源码实读 + 主流产品）

### 2.1 四仓源码对照总表

| 维度 | `deepseek-harness` (`841f76d3c519`) | `zcode` (`a4b4445141eb`) | `pi` (`b4afdddf44e0`) | `Pi-meme` (`7df034c39985`) |
| --- | --- | --- | --- | --- |
| **Agent 后台 Shell 形态** | **统一 `bash` + `promoteOnTimeout` + `job_*`**：`tool-bash/src/index.ts:44-58, 304-480` 支持 `run_in_background`；前台超时不强杀、自动升格为后台作业；配套 `job_output`（支持 `wait` + 用户 steer 抢断）/ `job_list` / `job_kill`（`tool-jobs/src/index.ts:68-72, 346-614`） | **非 PTY `Bash(run_in_background)` + `auto_on_timeout`**：`contracts/tools/bash.ts:34-74`、`core/tool/handlers/bash.ts:116-247`、非 `sleep` 命令超时自动转后台；**`TaskOutput` 已标废弃**（`contracts/tools/task-output.ts:12-16`），引导模型直接 `Read` `outputFile`；仅保留 `TaskStop`（免审） | 仅同步前台 `bash`（`core/tools/bash.ts:267-458`）；`waitForChildProcess`（`core/utils/child-process.ts:43-137`）进程退出后设 100ms stdio 空闲收尾，防孤儿孙进程拉住管道卡死 | **专用 `manage_service` 工具**（`activities/src/agent/entry.ts:17-95`、`server/service.ts:47-297`）：`start\|list\|logs\|stop` 四动作，`256 KiB` 内存尾缓冲，自动经 `stripVTControlCharacters` 抽取监听 URL；Plan Mode 禁 `start`/`stop` 放 `list`/`logs` |
| **完成通知与防轮询** | 后台作业结束后主动经 `owner.followup`/`inject` 推送 `settled` 通知，输出 `<= 2048 B` 直接内联；受 `maxConsecutiveWakes` 限制；若模型先手工调了 `job_output` 则自动撤回收件箱重复通知 | 推送 `<task-notification>` XML（`core/runtime-task/notification.ts:127-140`）含 `outputFile` 路径与退出码 | 无 | 无主动推送（模型需显式 `logs` 查） |
| **输出缓冲与磁盘落盘** | 双层：`64 KiB` 内存尾 + 惰性 `0700` 目录 / `0600` `'wx'` 落盘上限 `64 MiB`（`subprocess-local/src/output.ts:42-312`），支持非消费式字节偏移 `readFrom`；作业环形缓冲 `256 KiB` 活态 → `16 KiB` 终态（`jobs-local/src/ring.ts:26-112`，UTF-8 边界安全） | `bash-file-output.ts:1-203` 直接 `stdio: [stdin, fd, fd]` 写 `0o600` 文件（**Windows 用 `"w"` 而非 `"a"`，因为 MSYS 拒绝仅追加句柄**）；上限 5 GiB，内存进度尾 4 KiB，工具内联上限 30 KB | `OutputAccumulator`（`core/tools/output-accumulator.ts:35-256`）：2000 行 / 50 KiB 尾 + 惰性临时文件落盘 | `256 KiB` 纯内存尾缓冲，无落盘 |
| **内置 PTY 与 Agent 关系** | **统一可见 PTY + 用户接管**：`terminal-controller/src/index.ts:62-547`、`terminal.ts:52-392`，Host 跑 `@xterm/headless` + `SerializeAddon`；提供 6 个实验 PTY 工具 + `user_terminal_list/read`；**250ms DOM 手势窗口 `TYPED_INPUT_WINDOW_MS`** 区分真实用户键入与 xterm DSR/DA/DECSET 1004 (`\x1b[I`/`\x1b[O`) 焦点回报，实现无缝接管 | **严格分离（PTY 仅给用户 UI）**：`services/terminal/terminalService.ts:31-508` 懒加载 `node-pty@^1.0.0`，`useConptyDll: true` 失败码 126 回退 `false`；优先 `pwsh.exe` 修复 PS 5.1 黑底（`terminalDataTransform.ts:30-40`）；`1 MiB` 订阅前回放；`TerminalSession.tsx:157-308` 做 300ms 拖拽 resize 节流与 Windows IME 兼容 | **无 `node-pty`** | **严格分离（PTY 仅给用户 UI）**：`host/src/terminal-service.ts:38-233` 用 `node-pty@^1.1.0` + `@xterm/headless`（scrollback 1000）+ `SerializeAddon` + DECSET `?25h/?25l` 光标态显式同步；每 Host 上限 16 |
| **OS 进程树回收** | Windows 普通子进程用 `koffi` Win32 Job Object（`KILL_ON_JOB_CLOSE`，`win32-process/src/process.ts:331-515`）；**ConPTY 明确排除在 Job Object 外**（避免 ConPTY 句柄挂死）并设 `useConptyDll: true`，杀进程轮询 `inspector.isAlive`；Linux 用 `systemd-run --user --scope` + `-pid` PGID + `/proc` 兜底；`process.prependListener('exit', terminateForHostExit)` | Windows 查 CIM `CreationDate` 防 PID 复用（`processTreeTerminator.ts:154-279`）；Linux `ps` 子树递归 + `-rootPid` `SIGTERM → 1500ms → SIGKILL`（`process-tree.ts:5-122`）；`shutdown()` `.ref()` 待清理句柄防进程提前退出 | `taskkill /F /T` / macOS `SIGSTOP→SIGKILL`（`core/utils/shell.ts:227-263`） | Windows 专用小型原生 helper 持内核 Job Object，监听 stdin 关闭实现 Host 崩溃即秒杀子进程树（`windows-native/src/process.ts:47-179`） |
| **并发上限与背压** | 每 owner 后台作业上限 `10`；终端总计 `8` / Agent 终端 `4`，2h 无人值守自动回收；**3 级背压**：PTY `pause()`/`drain` → `2 MiB` 慢订阅丢弃并触发整屏 resync → `xterm.write(data, () => ack)` | 终端与后台作业各自受控；`scripts/zcode-distribution/assets.mjs:178-219` 披露**高危踩坑**：`@lydell/node-pty-linux-*` 1.2.0-beta.10 的原生 `resize` 接 5 参数，与官方 JS 胶水（3 参数）存在 ABI 错配 | 无 | 后台服务每会话 `8` / 全局 `16`；终端全局 `16` |

### 2.2 主流产品公开资料对照（2026-12）

- **Claude Code**：`Bash` 支持 `run_in_background` + 超时自动转后台（约 2 分钟）；后台进程输出落盘、结束主动推送通知；旧 `TaskOutput` 演进为直接用 `Read` 读日志文件 + `TaskStop` 停止 + `/tasks` 面板查看管理。
- **OpenAI Codex CLI / App（`unified_exec`）**：以 `exec_command` + `write_stdin` 统一前台/后台/交互式 PTY 会话。社区 issue 暴露三项必须提前规避的工程教训：①用户点 Stop 或重启后 `ProcessStore` 残留孤儿 dev server 端口占用；②向已退出会话 `write_stdin` 缺乏清晰终态报错导致模型死循环重试；③缺少 `wake_on_output` / 结束推送时模型高频空轮询浪费步数。

### 2.3 分歧与 Cogent 的取舍

| 维度 | 参照仓分歧 | Cogent 采用 | 理由 |
| --- | --- | --- | --- |
| 后台 Shell 与 PTY 耦合度 | `deepseek-harness` M2 把两者融进同一终端面板；`zcode`/`Pi-meme` 严格分离 | **分轨解耦**：轨道 A（纯管道非 PTY 后台 Shell，零原生依赖）先行；轨道 B1（用户工作区 PTY）次之；轨道 B2（Agent PTY + 接管）按需演进 | 国产 Linux `GLIBC <= 2.28` 门禁对 `node-pty` 存在真实编译/发行风险，分轨确保后台 Shell 零阻塞落地且即便无 PTY 预编译的平台仍 100% 可用 |
| 后台作业读取工具 | `zcode` 废弃 `TaskOutput` 只让 `Read` 文件；`deepseek-harness` 保留 `job_output`（含 `wait` 与 steer 抢断） | **双轨兼容：保留轻量 `shell_output`（增量偏移 + 有界 `wait` + 监听 URL 抽取）并在超长时落盘给出 `outputPath` 可用 `read` 精查** | `shell_output({ job_id, wait_ms })` 让「起服务等端口就绪 / 等测试跑完」只需一次调用且可被用户 `steer` 立刻打断；超长日志落盘后交给 `read` 或 `grep` 搜索，两全其美 |
| 工具名风格 | `zcode` `TaskStop`；`deepseek-harness` `job_*`；`Pi-meme` `manage_service` | **`bash` 增量参数 `run_in_background?: boolean` + 三个小写工具：`shell_output`、`shell_list`、`shell_stop`** | 与 Cogent 现有 `bash`、`todo_write`、`ask_user`、`list_agents` 的小写下划线命名完全统一，不与 `subagent` 任务命名混淆 |
| PTY 主权与用户接管 | `zcode`/`Pi-meme` 仅用户用 PTY；`deepseek-harness` 允许 Agent 操作并做 250ms 手势接管 | **M1 交付只读可观测的用户终端（+ 可选 Agent 只读查看当前终端屏幕）；M2 再开放 Agent 写入 PTY 并强制配 250ms DOM 手势接管** | M1 风险极小、立即补齐 IDE/工作区核心体验；M2 涉及 Agent 往用户终端敲命令的安全审批与抢占细节，单阶段验证更稳妥 |

---

## 3. 核心设计

### 3.1 轨道 A：Agent 后台 Shell 作业体系（M0，零原生依赖）

#### A. 工具契约与防空转提示

1. **扩展现有 `bash` 工具**：
   - 新增可选入参 `run_in_background?: boolean`（默认 `false`）与 `background_timeout_ms?: number`（可选，单次覆盖前台自动转后台阈值，上限沿用现有 `bash` 超时约束）。
   - **前台超时自动升格（`promoteOnTimeout`，借鉴 `deepseek-harness` & `zcode`）**：
     - 普通前台 `bash` 若达到前台等待阈值（默认 `120_000ms` 或调用方 `timeout` 的受控模式，**排除纯 `sleep` 类命令**），且进程仍在运行，**不强杀进程**，而是自动升格为后台作业并返回：
       - `jobId`（短可读 ID，如 `sh-1`）、`pid`、`status: 'running'`、当前最后 4 KiB 尾部输出、`outputPath`（若已落盘），以及提示句：`命令仍在运行，已转入后台作业 sh-1。若只剩等待它完成，请直接结束本回合，完成后系统会自动通知你；勿用 sleep 轮询。`
     - 若模型显式传 `timeout` 意图硬超时（如 `timeout: 5` 秒跑快检），保留硬超时语义或由 `promoteOnTimeout` 默认仅在未显式传短超时或 `run_in_background: true` 时生效，避免破坏依赖硬超时中止卡死命令的既有习惯与单测。
   - **显式后台启动（`run_in_background: true`）**：立即返回 `{ jobId, pid, status: 'running', command, cwd, outputPath }`，同时将初始 300ms 内的快速崩溃错误直接同步回报（若命令 300ms 内就因语法错退出，免去额外往返）。
2. **配套三个控制工具**：
   - `shell_output({ job_id, offset?, max_bytes?, wait_ms? })`：
     - 非消费式按字节偏移读取输出（不破坏后续读取，借鉴 `deepseek-harness` `readFrom`），返回 `{ status, exitCode?, signal?, offset, nextOffset, truncated, text, outputPath?, detectedUrls? }`；
     - 支持 `wait_ms`（`0..60_000ms`，默认 `0`）：阻塞等待新输出或进程退出，**任何新用户 `steer` 注入或 `abort` 信号立刻唤醒返回**（防卡住用户纠偏）；
     - 若模型手动调用了 `shell_output` 读走已结束作业，自动撤回尚未投递的完成推送通知（去重）。
   - `shell_list()`：列出当前会话全部活跃及最近 20 条已结束后台作业（`jobId`、`command` 摘要、`status`、`elapsedMs`、`detectedUrls`、`outputPath`）。
   - `shell_stop({ job_id })`：按进程树优雅终止（`SIGTERM` → 1500ms → `SIGKILL` / Windows 进程树强杀），返回最终退出状态与尾部输出。

#### B. 完成通知与复用子会话推送链

- 后台作业进入终态（`exited` / `failed` / `stopped`）时，Host `BackgroundShellService` 向所属主会话推送一条结构化通知（带隐藏内部前缀 `[cogent:shell-event]`，历史投影/来源追踪同步过滤，仿 [reminders.ts](../../src/host/runtime/prompts/reminders.ts) 与子会话结算）：
  - **父会话正忙**：经 `steer(all)` 在下一步模型请求前一次合流；
  - **父会话空闲**：自动发起一次轻量合成回合（同[决定 45](../决定.md)），并设 `maxConsecutiveAutoWakes = 5` 防自激循环；
  - **通知体**：包含 `jobId`、命令摘要、退出码、耗时、`detectedUrls`（如 `http://localhost:5173`）；若总输出 `<= 2048 B` 直接内联全文，超过则附尾部 2048 B + `outputPath` 路径供模型按需 `read`。

#### C. 缓冲、落盘与跨平台进程树回收

1. **双层输出存储**：
   - 内存环形缓冲：活态 `256 KiB`（UTF-8 边界安全），进入终态后收缩为 `16 KiB` 尾部摘要（释放常驻内存，借鉴 `deepseek-harness` `jobs-local/src/ring.ts`）；
   - 惰性磁盘落盘：输出超过 `32 KiB`（或后台模式首字节）写入 `<sessionArtifactDir>/shells/<jobId>.log`（目录 `0o700`、文件 `0o600`、`wx` 防符号链接劫持，**Windows 使用 `'w'` 句柄流写以避开 MSYS `O_APPEND` 拒绝坑**），单作业落盘硬上限 `64 MiB`（超限截断并标注，防死循环日志打爆磁盘）；
   - 自动抽取本地监听地址：对增量输出用 `util.stripVTControlCharacters` 剥离 ANSI 后匹配 `http(s)://(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+`（借鉴 `Pi-meme` `manage_service`），在任务浮窗里提供一键打开工作区内置浏览器预览！
2. **OS 级进程树 Containment（彻底杜绝孤儿端口占用）**：
   - **Linux / macOS**：启动子进程设 `detached: true`（独立 PGID），若系统存在用户态 `systemd-run --user --scope` 则优先纳入 transient scope（借鉴 `deepseek-harness` `linux-scope.ts`）；终止时先对 `-pid` 进程组 + `/proc` 扫描子孙发 `SIGTERM`，`1500ms` 后 `SIGKILL`；子进程退出后沿用 `pi` `100ms` stdio 收尾计时防止孙进程持有管道挂死。
   - **Windows**：
     - 优先使用轻量 Win32 Job Object（设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），使 Host 即便被 `SIGKILL`/任务管理器强杀，OS 内核也能自动回收全部子孙进程（复用或评估零重原生依赖方案，或在 M0 用 `taskkill /F /T` + WMI/CIM `CreationDate` 防 PID 复用校验作为保底，并在 M1 若引入原生层一并升级为内核 Job Object）；
     - 注册 `process.prependListener('exit', syncKillAll)` 与 `SessionManager.shutdown` 异步排空（`.ref()` 清理句柄确保杀完才退，守住[约定 §1.2 第 21/23 条](../约定.md#12-常见反模式)）。
3. **生命周期与配额**：
   - 并发上限：单会话活跃后台作业上限 **`8`**，Host 全局上限 **`16`**，超限明确报错引导先 `shell_stop`；
   - **会话停止 vs 后台作业**：点击主对话框「停止当前回复」**只中止当前 LLM 回合与前台同步工具，不自动杀死已转入后台的常驻服务**（与 Claude Code / `deepseek-harness` 一致，防止中断对话时把正在跑的 `npm run dev` 杀掉）；会话彻底删除、切换工作目录交接或 Host 退出时全部强回收；对话头浮窗（复用[决定 47](../决定.md) 头部会话状态浮窗）提供每个后台作业的独立停止钮与实时日志抽屉。
   - **权限与安全**：`bash(run_in_background: true)` 走 `kind: 'exec'` 审批与 Plan Mode 拦截；`shell_stop` 仅允许停止当前会话归属的 `jobId`（禁跨会话操作）；复用 `subprocessEnvironment` 与 `BASH_ENV` 剥离，不泄露凭据。

---

### 3.2 轨道 B1：工作区内置用户 PTY 终端（M1）

#### A. Host 侧 `TerminalService` 架构（`src/host/runtime/terminal/`）

```text
Renderer (WorkspaceSurface → TerminalTab)
   │  xterm.js + FitAddon + WebLinksAddon (+ Unicode11)
   │  resize 防抖 300ms + 串行化队列 + write ack 背压
   │  RPC: terminal.create / write / resize / close / attach / detach
   │  Event: terminal.data / terminal.exit / terminal.resync / terminal.title
   ▼
HostApi (stdio / WS, 独立版与 IM3 插件共用同一实现)
   ▼
Host TerminalService (src/host/runtime/terminal/service.ts)
   ├── ManagedTerminal (per terminalId, bound to sessionId or workspace cwd)
   │     ├── node-pty IPty (懒加载，加载失败降级上报 capability.terminal = false)
   │     ├── @xterm/headless + SerializeAddon (scrollback: 2000, 无损重连快照)
   │     ├── 光标显隐态跟踪 (?25h / ?25l, 借鉴 Pi-meme)
   │     └── 3 级背压队列 (PTY pause/drain + 2 MiB 溢出触发整屏 resync)
   └── 进程回收与上限治理 (每会话 4 / 全局 8，空闲/关闭自动回收)
```

关键工程细节（全部来自四仓实读教训）：

1. **Shell 自动探测与 Windows 坑位处理**：
   - **Windows**：按用户偏好默认优先 `pwsh.exe`（PowerShell 7）→ `powershell.exe` → 随包 MSYS2 `bash.exe` → `cmd.exe`（允许用户在终端新建菜单下拉选择）；
   - **ConPTY 稳定性**：启用 `useConptyDll: true`，若加载 `conpty.dll` 报 Win32 错误 `126` 则自动回退 `useConptyDll: false` 并记诊断日志（借鉴 `zcode` `terminalService.ts:112-151`）；**严禁把 ConPTY 进程塞进 Win32 Job Object**（借鉴 `deepseek-harness` 实测，否则 ConPTY 关闭句柄死锁）；
   - **PS 5.1 黑底色修复**：针对 Windows PowerShell 5.1 PSReadLine 输出的 `\x1b[40m` 硬编码黑底在浅色主题下出现难看黑块的问题，引入 `zcode` `terminalDataTransform.ts:30-40` 同款可选清洗过滤；
   - **Linux / macOS**：取 `$SHELL`（校验存在且可执行），兜底 `/bin/bash` → `/bin/sh`，设置 `TERM=xterm-256color`、`COLORTERM=truecolor`，继承干净的用户交互环境（但**仍剥离 Cogent 内部私有凭据变量**）。
2. **无损重连与 3 级背压（借鉴 `deepseek-harness` + `Pi-meme`）**：
   - Host 侧同步将 PTY 输出喂入 `@xterm/headless`（`scrollback: 2000`）；前端刷新、切换窗口、IM3 视图延迟挂载恢复或慢订阅溢出时，调用 `terminal.attach` 即可一次性下发 `SerializeAddon.serialize()` 完整 VT100 状态 + 当前光标显隐态（`\x1b[?25h` / `\x1b[?25l`）+ 最新 `cols/rows`；
   - 针对 `cat` 几十 MB 日志导致 IPC/WS 阻塞主线程的经典故障，实施三层背压：
     1. Host 端按 `16ms` 帧合并小块 PTY 输出（单帧上限 `64 KiB`）再推事件；
     2. 每个订阅者维护未确认字节数（Renderer 经 `xterm.write(chunk, () => rpc('terminal.ack', { terminalId, seq }))` 确认）；超 `256 KiB` 暂停 PTY（`pty.pause()`），消费后 `pty.resume()`；
     3. 订阅队列超 `2 MiB` 时丢弃中间帧并下发一次 `terminal.resync`（由 `@xterm/headless` 生成最新全屏快照），保证浏览器 UI 永远不卡死。
3. **前端体验细节（`src/renderer/src/features/workspace/TerminalTab.tsx`）**：
   - 挂载到 [WorkspaceSurface.tsx](../../src/renderer/src/features/workspace/WorkspaceSurface.tsx) 新增 `kind: 'terminal'` 标签页，利用现有 `display: none` 保活机制；
   - 拖拽分栏宽度时对 `FitAddon.fit()` + `terminal.resize` 做 **`300ms` 节流与串行队列**（借鉴 `zcode` `TerminalSession.tsx:157-218`），防止 ConPTY 在高频 resize 下文字错乱重排；
   - 跟随 Cogent 明暗主题动态切换 xterm ANSI 调色板（复用现有 CSS 实色 token）；
   - 正确处理中文输入法（Windows IME / Linux IBus & Fcitx5）合成态，处理 `Ctrl+C`（有选区复制、无选区发 `\x03`）与 `Ctrl+V` 粘贴。

#### B. `node-pty` 原生模块与 `GLIBC <= 2.28` 发行方案（核心工程风险治理）

这是轨道 B 能否通过 Cogent CI 与国产 Linux 门禁的**决定性环节**，必须前置实测验证后再合并代码：

| 平台目标 | 运行时 ABI | 方案与门禁核验 |
| --- | --- | --- |
| `win32-x64` | 自带 Node 22 N-API | 锁定官方 `node-pty`（支持 N-API 的稳定版，如 `1.1.x`）预编译 `pty.node` + `conpty.node` + `conpty.dll` + `OpenConsole.exe`；接入 PE 闭包与第三方许可台账 |
| `linux-x64` & `linux-arm64` | 自带 Node 22 N-API + **`GLIBC <= 2.28`** | **绝不盲目混用社区魔改 prebuild**（汲取 `zcode` 踩坑：`@lydell/node-pty` 与官方 JS 层 `resize` 参数个数错配导致运行时崩溃）。做法：<br>① 先对官方 `node-pty` 预编译二进制跑 `auditElfAbi('2.28')` 实测；<br>② 若官方预编译依赖 `GLIBC > 2.28`（大概率在 Ubuntu 22.04/24.04 构建），则在 `packaging/` 复用现有 Docker 多架构构建方案（[IM3插件多平台Docker构建方案](IM3插件化/IM3插件多平台Docker构建方案.md)）以 `debian:10` / `manylinux2014`（glibc 2.28/2.17）构建并钉版校验 `pty.node` + `spawn-helper`（`0o755`），按平台随锁表入 `resources/runtime/<target>/`；<br>③ 扩展 [runtime-closure.mjs](../../packaging/lib/runtime-closure.mjs#L191-L237) 仅打包目标平台预编译文件，剔除无关架构与源码目录 |
| 打包路径与权限 | `app.asar.unpacked` | `node-pty` 及其 `prebuilds/`、`spawn-helper` 声明进 `electron.vite.config.ts` external 与 `packaging/build.mjs` `asarUnpack`；确保 POSIX 下 `spawn-helper` 保持 `chmod 0o755` |
| **优雅降级红线** | 任意平台加载失败 | Host 启动时**延迟加载** `node-pty`（不在启动临界路径同步 `require`，避免拖慢应用首屏遮罩退场）；首次创建终端或能力探测失败时捕获错误、记结构化诊断、对外报告 `capabilities.terminal = { available: false, reason }`，界面隐藏/灰显新建终端入口并提示原因，**绝不影响主对话与轨道 A 后台 Shell** |

---

### 3.3 轨道 B2：Agent 交互式 PTY 与用户接管（M2，可选进阶）

在 M1 终端底座经过 Windows 与国产 Linux 真机验证后，按需开启 Agent 受控交互终端能力：

1. **工具面（最小集，避免工具膨胀）**：
   - 仅增加 3 个核心原语（或折叠为 `terminal_open` / `terminal_send` / `terminal_read`）：
     - `terminal_open({ command?, cwd?, cols?, rows?, title? })`：过 `kind: 'exec'` 审批与 Plan Mode 拦截；在工作区侧栏自动出现只读实时终端标签；
     - `terminal_send({ terminal_id, input, wait_ms? })`：支持普通文本与命名控制键（`<Ctrl-C>`、`<Enter>`、`<Tab>`、`<Up>` 等），等待输出稳定后返回 `@xterm/headless` 纯文本屏幕快照（不含乱码 ANSI 转义）；
     - `terminal_read({ terminal_id, lines? })`：只读抓取当前视口与最近 scrollback（也可在用户显式允许时读取用户终端输出辅助排错）。
2. **无缝用户接管（借鉴 `deepseek-harness` `terminal-controller` + `ui-sidebar-terminal`）**：
   - 当用户在 Agent 打开的终端内真实敲击键盘或粘贴（前端用 **`250ms` DOM 手势窗口 `TYPED_INPUT_WINDOW_MS`** 识别真实用户动作，过滤 xterm 自动回发的 DSR/DA 终端查询应答与 DECSET 1004 焦点进出报告 `\x1b[I`/`\x1b[O`），终端状态立即切换为 `owner: 'user_taken_over'`；
   - Agent 侧后续 `terminal_send` 自动暂停并收到明确提示「用户已接管该终端」，直至用户点击终端顶部条「交还给 Agent」。

---

## 4. 协议、UI、IM3 适配与物理落位清单

### 4.1 协议清单（`src/protocol/`）

| 轨道 | 新增文件 / 方法 / 事件 | 访问控制（`METHOD_ACCESS`） |
| --- | --- | --- |
| 轨道 A | `src/protocol/shells.ts`：`ShellJobSummary`、`ShellOutputResult`<br>方法：`shell.list`、`shell.output`、`shell.stop`<br>事件：`shell.updated`（状态变化/监听 URL 发现）、`shell.output`（仅当用户打开实时日志抽屉订阅时推送） | `readonly` / `readonly` / `write` |
| 轨道 B1 | `src/protocol/terminal.ts`：`TerminalInfo`、`TerminalCapability`<br>方法：`terminal.capability`、`terminal.create`、`terminal.list`、`terminal.attach`、`terminal.detach`、`terminal.write`、`terminal.resize`、`terminal.ack`、`terminal.close`<br>事件：`terminal.data`、`terminal.resync`、`terminal.title`、`terminal.exit` | 探测与列举 `readonly`；创建/写入/缩放/关闭 `write`（仅限本机主 UI / 已授权会话，**不对未授权第三方 guest page 开放**） |

### 4.2 渲染层与包体影响评估

- **轨道 A UI**：复用[决定 47](../决定.md) 对话头「会话状态浮窗」，在现有「子智能体」「待办」旁增加「后台进程」分段，显示运行中命令、耗时、一键停止钮、一键打开探测到的 `localhost` URL，点击单行可打开工作区只读日志标签。
- **轨道 B1 UI**：
  - [workspace.ts](../../src/renderer/src/stores/workspace.ts) `WorkspaceTab` 联合新增 `{ kind: 'terminal'; id: string; terminalId: string; title: string; sessionId?: string; cwd: string }`；
  - [WorkspaceLauncher.tsx](../../src/renderer/src/features/workspace/WorkspaceLauncher.tsx) 增加「新建终端」快捷入口（仅当 `capabilities.terminal.available` 时展示）；
  - **包体与决定 41 检查**：引入 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links`（约 350–450 KiB 未压缩），遵守[决定 41](../决定.md) 随主入口静态加载并通过 [no-feature-code-splitting.test.ts](../../tests/renderer/no-feature-code-splitting.test.ts) 守卫；不引入重型 WebGL addon 以避免国产 Linux 老旧显卡/软件渲染崩溃（默认 DOM/Canvas 渲染器最稳）。
- **IM3 插件隔离**：终端 IPC 全部走 Host RPC/WS，不新增 Electron 全局 IPC；IM3 无头常驻阶段不自动创建任何 PTY，仅在用户可见视图主动点击新建时按需分配，切号/卸载实例时按 `sessionId` / Host 生命周期同步销毁全部关联 PTY。

### 4.3 物理落位

- `src/protocol/shells.ts`、`src/protocol/terminal.ts`
- `src/host/runtime/shells/`（`service.ts`、`ring-buffer.ts`、`process-tree.ts`、`url-detector.ts`、`tools.ts`）
- `src/host/runtime/terminal/`（`service.ts`、`pty-loader.ts`、`headless-screen.ts`、`shell-detect.ts`）
- `src/renderer/src/features/workspace/TerminalTab.tsx`、`src/renderer/src/features/workspace/terminal-theme.ts`
- `packaging/lib/runtime-closure.mjs` 与 `packaging/build.mjs`（仅在 M1 接入 `node-pty` 预编译与 `auditElfAbi` 验证）

---

## 5. 边界、风险与明确排除项

| 项 | 决策 | 真实约束与理由 |
| --- | --- | --- |
| 跨重启恢复活着的 PTY 或后台进程 | **排除** | Host 退出后子进程必须被全部回收以防孤儿进程泄漏资源；重启后历史作业仅保留只读日志与 `lost` 状态记录（与子会话重启对账一致） |
| 第三方不可信 webview guest page 直接调 `terminal.*` | **严禁** | 终端等价任意本机命令执行；`METHOD_ACCESS` 与 Host 身份边界必须拒绝 `guest` 令牌调用 `terminal.*` |
| 在 Electron Main 进程加载 `node-pty` | **排除** | 违反[决定 21](../决定.md)（main 只做壳、引擎归 Host），且双 ABI 会迫使同仓库维护两份 `node-pty` 编译产物 |
| 默认引入 `@xterm/addon-webgl` | **排除** | 国产 Linux（麒麟/统信）部分集显与虚拟机下 WebGL 上下文易丢失导致黑屏；默认渲染器配合 16ms 帧合并和 3 级背压已足够流畅 |
| 在轨道 A 首发就强行合并轨道 B | **排除** | 轨道 A 零原生依赖、100% 跨平台、立即解决 Agent 起 dev server / 跑长测试卡死问题；强行捆绑 `node-pty` 只会把高价值能力卡在 Linux glibc 2.28 预编译链路 |

---

## 6. 分批实施路线与验收标准

### M0：Agent 后台 Shell 作业（零原生依赖，独立完整交付）

- **范围**：`bash` 增 `run_in_background` + 非 `sleep` 命令超时自动转后台、`shell_output` / `shell_list` / `shell_stop`、环形缓冲 + `0o600` 惰性落盘 + `localhost` URL 探测、复用子会话推送合流机制、进程树强杀、头部浮窗「后台进程」分区。
- **验收**：
  - Node 单测：环形缓冲 UTF-8 截断安全、64 MiB 落盘上限、Windows `'w'` 句柄流写、`wait_ms` 被用户 `steer` 即时抢断、手工 `shell_output` 撤回重复推送、单会话 8 / 全局 16 配额限制、Plan Mode 拦截 `run_in_background` 但放行 `shell_list`/`shell_output`；
  - 真实子进程回归（Windows + Linux CI）：启动会派生孙进程的脚本，验证 `shell_stop` 与 Host `shutdown()` 后父子孙全部退出无端口残留；验证超时自动升格为后台并在结束后自动触发合成回合通知。

### M1：工作区内置用户 PTY 终端（`node-pty` + `xterm.js`）

- **范围**：`TerminalService`、`@xterm/headless` 重连快照、3 级背压、`TerminalTab` 工作区保活标签、Windows ConPTY `126` 回退与 PS 5.1 配色过滤、`node-pty` 三平台预编译 + `auditElfAbi('2.28')` 门禁 + 缺失降级。
- **验收**：
  - 单测与集成测试：模拟高速输出（50 MiB）验证背压不 OOM 且触发 `resync` 后终端仍可交互；模拟断连重连验证 `SerializeAddon` 恢复屏幕与光标态；模拟 `pty-loader` 加载失败验证 Host 正常启动且 `capabilities.terminal.available === false`；
  - 打包门禁：Windows 实包 + Linux `x64`/`arm64` `.deb` 通过 `auditElfAbi('2.28')` 与 `spawn-helper` 权限检查；
  - 真机手测：Windows（`pwsh`/`bash`、中文 IME、分栏拖拽 300ms resize、明暗主题切换）与国产 Linux（IBus/Fcitx5、IM3 插件实例切号释放 PTY）。

### M2：Agent 交互式 PTY 与无缝用户接管（按需推进）

- **范围**：`terminal_open` / `terminal_send` / `terminal_read`、250ms DOM 手势接管（过滤 DSR/DA 与 DECSET 1004）、交还给 Agent 控制条。
- **验收**：真机验证 Agent 启动交互式 REPL（如 Python/Node）发指令读屏，用户在终端直接敲键瞬间抢占控制权且点击焦点切换不误触发接管。

---

## 7. 待用户裁决项

1. **分阶段策略**：是否确认 **M0（后台 Shell，零原生依赖）先行落地**，M1（内置 PTY 终端，含 Linux glibc 2.28 预编译验证）紧随其后，M2（Agent 写 PTY）视 M1 真机反馈再排？
2. **后台超时自动升格阈值**：前台 `bash` 默认未显式传短 `timeout` 时，是否以 **`120 秒`** 作为自动转后台阈值（备选：`60 秒`）？
3. **内置终端默认 Shell（Windows）**：是否同意默认优先 `pwsh.exe` → `powershell.exe` → 随包 MSYS2 `bash.exe`（并在「新建终端」下拉菜单一键可选 MSYS2 Bash / PowerShell / CMD）？
