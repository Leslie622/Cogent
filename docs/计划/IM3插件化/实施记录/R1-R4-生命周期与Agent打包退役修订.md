# R1 / R4 生命周期与旧 Agent 打包退役修订

2026-12-13。本文记录本轮实际落地的生命周期、关停与打包子集；最终候选与全量验收由本轮总交接记录统一给出。历史失败证据保留在 [Astra 独立复审](G0-G7-独立复审与真机验收.md)。旧 Agent 范围遵循 [修订后的 G6](../G6-旧Agent替代与退役.md)。

## 1. Cogent 实例拥有 Host 生命周期

`application/host-lifecycle.ts` 统一排序首次启动、普通重启、开发 Host 换代和最终销毁。原 `ipc/app.ts` 不再自行执行 `host.stop(); host.start()`，它委托应用实例的重启入口。插件停用、切号或退出先同步撤销实例，再等待已受理事务和实际进程停止；销毁期间的迟到重启不能创建下一代。

`HostManager` 收到实例的永久撤销信号。在等待旧 shutdown、终止确认或遗留进程后，生成新进程前重新检查信号。独立版也通过相同应用生命周期，普通 Host 停止仍允许该实例内的显式重启，整个应用销毁后拒绝复活。

插件返回的销毁函数自身撤销本地 lifetime，不依赖宿主先发 abort 的偶然顺序。所有页面注册和呈现订阅在销毁时回收。实例资源与 Host 全部排空成功后才交还 shell 资料锁；任何失败都向宿主报告，不能宣称可安全更新。

失败的停止 Promise 不永久缓存：显式重试可以重新确认进程和失败 owner；永久撤销信号保持不变。插件只重试上次失败的资源，已成功释放的订阅、协议和页面身份不会重复执行。真实 shell 锁回归覆盖“第一次停止失败仍持锁，第二次成功后可取得锁”，并断言 Host 未重新启动。

## 2. 关停失败与 MCP 凭据文件

`HostManager.stop()` 仍尽力确认进程退出，但 Host 主动报告的清理失败或超时会向上返回。进程已退出导致尚未返回的 RPC 被关闭，与活进程明确拒绝清理分别处理。

MCP 设置轮询停止入口可等待在途刷新。刷新和 HTTP exchange 绑定实例 lifetime；撤销后不写回迟到 token。应用先停止 Host，再等待刷新 owner，防止轮询等一个永远不结算的 RPC。最后删除对外 MCP 凭据；删除失败也进入清理错误。

IM3 的 `PluginManager` 增加实际原生 handler 工作集合。客户端请求因 abort 或超时结算，不代表 handler 已停止写盘。停止实例必须等待实际工作结束，之后才运行可能交锁的资源释放器；超时保留 owner、失败标志和再激活禁令。迟到激活清理不能清除失败标志，只有完整成功的显式停用能解除。激活超时后的再次打开也先等待旧 activate 函数排空。

应用退出入口同步冻结激活和普通服务调用，并撤销普通插件。DreamBot 已存在的外部服务通过只供宿主退出适配器使用的停止能力收尾，此入口不能激活新插件。失败仍继续清理其他插件和视图，再由应用关停 owner 阻止退出或安装。账户、退出日志展开 AggregateError 和 cause，保留具体失败 owner。

补充复核还修复了两项重试问题。IM3 最终排空已成功时，本轮仍报告此前的账号切换失败，随后清掉该历史 transition 的失败状态，避免每次显式退出都永久重报已解决错误。通用 sidecar `PluginHost.dispose()` 失败也释放本次 Promise 缓存，后续只允许重试真实终止；实例的 `stopping` 保持，不恢复业务。相关边界、平台、关停和 DreamBot 五文件共 77 项通过。

## 3. Agent 专属打包链退役

IM3 不再分发旧 Agent 引擎、页面、技能、依赖闭包或 Node/Python/pandoc 载荷。`pack/build` 和根 `package.json` 的载荷清单移除 Agent；打包选择明确拒绝 `agent`，避免残留旧目录被当成标准插件整根复制。历史 `bundlePython` 也明确报退休错误。原用户 `config.json` 没有自动改写。

`prepare-portable-runtime.js` 只保留清晰的退休错误，不再解压旧载荷。`prepare-sidecar-runtime.js` 默认只准备 automation，保留通用依赖扫描、peer 与可选依赖解析、目录收敛和复制逻辑。缺少传递硬依赖现在失败，不再静默跳过；可选依赖缺失仍允许。

automation 使用自己的 Node 目录和依赖闭包。准备脚本只从显式摘要输入、独立运行时根、构建 Node 缓存或 automation 自身取得运行时，核对目标与字节摘要，不读取 Agent 或系统 PATH。Linux 构建执行器同样独立于 Agent。旧 Agent 文件和用户历史资料由总修订工作保留或封存，本子步骤不删除它们。

根与模板移除了 11 个 Agent 专有开发依赖：六个 `@langchain/*`、`deepagents`、`langchain`、`langsmith`、`fast-glob` 和 `zod`。`axios` 保留，因为 DreamBot CLI 仍使用它。`openai`、`puppeteer-core`、`form-data`、`node-fetch` 和 `ws` 保留供 automation 及宿主共享能力使用。新抽取的 DreamBot `service-lifecycle.cjs` 同时进入兼容载荷清单。

## 4. 实际定向验证

- Cogent 应用、Host、适配器失败重试和启动恢复：12 个测试文件、86 项通过，含真实 Node 进程与内核锁、适配器失败保锁与重试。
- 真实进程回归在旧 A 的 shutdown 已进入且 PID 仍活着时撤销实例；确认 shell/host 锁仍不可抢，等待销毁后旧 PID 消失、锁可重取；随后 B 使用独立根和新 PID。它是操作系统进程测试，不冒充最终 Electron ASAR 验收。
- Cogent node 工程类型检查和本子步骤所改文件 ESLint 通过。
- IM3 平台、Host 帧边界、应用关停和 DreamBot 生命周期定向共 34 项通过，包含慢原生 handler、激活超时不提前交锁、失败闩、外部服务保留停止口和多次重试；再加入 UI 边界和受信端口后共 85 项通过。
- IM3 插件装配、独立 automation / build-node 回归 13 项通过；`pack/verify-render.js` 的 12 组渲染、备份恢复、WSL 清单及退休负例通过。
- automation 闭包重新准备为 104 个包目录，实际从该闭包 import `puppeteer-core`、`openai`、`node-fetch`、`form-data`、`ws` 成功；真实 lockfile 闭包审计通过。
- IM3 原配置 SHA256 仍为 `4B7040DB496F687C9B741AB4BEC7D70D6AA8EC0AFC5CF5951FF0E330113AC3F2`。

本页这些结果不包含最终 Windows 安装器、真实客户服务、Linux 桌面、会议或人工多屏验收。新制品的 PID、移窗、升级和性能证据以总交接为准。

## 5. 验收探针污染冻结 Python 缓存的恢复

第一次 `0.1.0-r1r7.1` 插件构建通过后，第二次新候选被严格办公审计拒绝。查得 71 个清单登记的 Python 字节码文件被改写，另有 67 个未登记字节码文件；其修改时间集中在本次全量测试阶段。`tests/integration/office-expanded-engines.test.ts` 的 PDF 文本提取直接调用随包 Python，缺少 `-B` 和 `PYTHONDONTWRITEBYTECODE`，是已确认的污染入口。

修复该探针为 `-B` 且显式无字节码环境，并在 `tests/run-tests.mjs` 为所有测试子进程固定 `PYTHONDONTWRITEBYTECODE=1`。恢复先核原候选外部 index 摘要，再将每份待恢复字节同时对照 runtime 清单和该 index。71 份通过双摘要的原字节恢复，67 份额外缓存先隔离保留再删除，15 个空缓存目录删除；未改 `runtime.json`，其 SHA256 保持 `546d41bde8f4612f41b79ba1f13db2d2b2e8ea87eb5d51939e151a390900df93`。

隔离收据在本机 `tmp/r1r7-python-cache-quarantine/receipt.json`。恢复后 19,475 个运行时文件逐项核对通过；正式安装布局的完整 `auditOfficeBundle` 通过；触发污染的真实引擎集成测试 7 项通过。旧失败构建目录没有修改，新产品仍须另目录重新完整构建。

临时运行时探针已推广为 `scripts/probes/runtime/check-im3-plugin-runtime.mjs <plugin-root> <index-sha256> <report-json>`。它先验证外部摘要，隔离 PATH 和资料目录，调用随包 Node/Python 与四个办公 MCP 的 initialize/tools.list，执行后再核完整制品未改写。探针始终使用 `-B` / 无字节码环境，不要求开发机 Python、Node 或临时脚本存在。

## 6. 最终双仓开发回归

真实 `dev:plugin` 使用隔离输出 `tmp/r1r7-live-dev`，显式授予 manifest 声明的四个宿主能力。IM3 使用隔离 Electron 入口和合成登录/模型服务，没有启动普通 `npm run dev`，未连接真实客户部署。

最终证据为 IM3 `.build-cache/cogent-electron-sCOghX/result.json`，8 项通过、`completed=true`、Electron 正常退出。CSS HMR 保持 IM3/Cogent 文档；preload 通过受信开发入口更新并只重载插件文档；Host 从 generation `1797133499638` 换至 `1797133499641`，端口 `49257→58693`，原会话消息、选择和交互快照恢复；Main 改动返回 `restart-im3`，不原地替换原生模块。恢复源码后分别发布恢复代次。

Host 会话快照中的 `eventWatermark` 是本进程内事件水位，本次真实重启 `34→0`。原 helper 对整个快照 deepEqual 曾错误失败；修订只排除该明确的运行代字段，保存两值，并继续完整比较其余消息、选择、交互字段。没有修改产品返回值或放宽持久历史要求。

helper 在 finally 恢复四个临时改动文件：`shell.css`、preload `index.ts`、Host `index.ts`、`plugin-entry.ts`。外层收据 `tmp/r1r7-live-dev-sources/after-5.json` 另外核这四份源码、`package-lock.json`、冻结 `runtime.json` 和 IM3 `config.json` 共七项，全部 SHA256 与本次开始前相同，`restoredExternally=false`。初始发布 generation 的 Main/Host/preload 三入口摘要也保持不变。

实际 Host PID `24604 / 32636 / 15356` 在客户端退出后全部不存在；shell 与 host 内核锁均重新取得成功。开发服务 PID `3340` 已结束，`development.lock` 消失，无本轮服务残留。早先耗时复制未使用开发制品、固定 5 秒 guest 等待及水位断言失败的夹具与日志均保留；开发更新入口现在跳过无用安装来源复制，专门执行四层更新，正式 ASAR 的窗口/文件/guest 验收仍由原完整入口执行。此次更改没有改变产品源码字节，不需要以旧产物冒充重新构建。
