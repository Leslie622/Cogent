# 工作区协同与浏览器操作实施总纲

2026-12-22 · P1 `1695968`、P3 `912e822`、P2 `c351ac4` 已提交。[P3 验收记录](../../测试用例/多标签工作区.md#p3-网页引用) · [P2 验收记录](../../测试用例/多标签工作区.md#p2-文件引用) · [交互对齐 T3 Code 方案（已实现）](P2-P3-交互对齐T3Code.md)

P2、P3 与 [P4 首版](../../测试用例/多标签工作区.md#p4-内置浏览器操作)通过 Windows 核心验收。P4 后续改动按版本分别验证。每次改进 P4、P5、P6 时更新[浏览器操作优化记录](浏览器操作优化记录.md)。

**2026-12-24 · P5（含 P5.4）与终态 A 内核统一收口已完成 Windows 实机与全量真实模型评测 / P6 待评审**　[P5 在 IM3 原业务页上继续工作](P5-IM3业务页面操作.md)（P5.0–P5.3 Windows 实机、P5.4 技能与预览墙、以及 10 场景仿真真实模型评测全部功能达成，零 `im3-plugin` 改动；客户现场复杂 OA、Linux 与 `n=5` 正式对标待验） · [P5.4 清单收紧、`im3-guide` Skill 与缩略图预览列表](P5.4-IM3主窗认知技能与预览图列表.md)（已实现并收口） · [浏览器控制内核统一收口方案（终态 A）](浏览器控制内核统一收口方案.md)（S1–S3 已落地，内置 14 场景 + IM3 10 场景实测修出并验证 5 处缺陷，Tier 1 单跑 9/9 通过） · [P6 继续使用 Chrome、Edge 和外部 Electron 页面](P6-外部浏览器操作.md)（待评审）。

## 1. 用户能做什么

| 用户的请求 | Cogent 应有的表现 |
| --- | --- |
| “右边打开了哪些网页？我正在看哪一张？” | Agent 知道发送消息时当前会话打开了哪些标签、哪一张可见。侧栏收起时能说明页面仍开着。问“现在呢”时重新查询。 |
| “搜索湖北。” “现在是网页，切换到图片。” | 先显示原词的网页结果，再显示同一搜索词的图片结果。原地切分类、原标签导航和网站另开页都能核实。只让读取后台内容时，保留当前前台。 |
| “比较我选中的这两处，带我回到第二处。” | 用户可以把文件选区、网页元素和局部截图放进同一条消息，分别加说明。点历史引用可看当时内容，原件仍可用时可跳回并高亮。 |
| “改掉这个按钮的样式，刷新原页看效果。” | A 和 B 是**同一聊天会话工作区里的两个网页标签**。用户在 A 页点选按钮，切到 B 页查看需求并发消息。Agent 按引用回到 A 页，修改源码后刷新 A 页，重新定位按钮并核对效果。 |
| “把表格这一行填进 IM3 的指定报销单，保存草稿。” | Agent 核对工作表、行、单号和金额，区分同名标签。保存后读回草稿号。用户中途接手改值时，Agent 暂停并保留人工修改。 |
| “用 Chrome 单独跑一遍”或“继续我在 Edge 填到一半的表单。” | 用户可以让 Agent 新开独立窗口，也可以指定已授权的现有标签。任务结束后，原有标签、登录状态和未提交内容留给用户。 |

目前 Cogent 已有多标签工作区、文件预览、普通网页和办公协同面板。产品开发要把这些界面里的对象交给同一个会话，让用户能指定对象、检查结果、随时接手。[多标签工作区](../../模块/多标签工作区.md) · [文件预览](../../模块/文件预览渲染.md) · [办公运行时](../../模块/办公运行时.md)

## 2. P1 至 P6 的技术选型与产品对比

对比依据为 2026-12 实读的 ZCode `a4b444514`、deepseek-harness `841f76d3c`、pi `b4afdddf4`、T3 Code `29643d54f`、Browser Use `68dd14f0b` 及微软官方文档。P0 的通过数来自 Cogent 的本机实验。[参照版本](../../../reference.lock.json)

### P1 工作区感知与通用引用

[P1 详细实施方案](P1-工作区感知与通用引用.md) · [P1 验收记录](../../测试用例/多标签工作区.md#p1-工作区感知与引用)

**发送时附简短摘要，随时可查最新状态，主动引用随消息保存。** 发送时从当前会话的工作区读取标签数量、类型、标题、加载状态和可见项。标签过多时优先保留可见和被引用的对象，注明省略数量。通过 pi 的上下文转换接口把摘要提供给本轮模型。自动摘要随本轮结束过期。正文和截图按需读取，IM3 与外部浏览器按授权范围另查。[工作区数据](../../../src/renderer/src/stores/workspace.ts#L13-L47) · [可见性判断](../../../src/renderer/src/features/workspace/WorkspaceSurface.tsx#L105-L116) · [pi 上下文转换](https://github.com/earendil-works/pi/blob/b4afdddf44e059c67ccf5097e5317d913521b470/packages/agent/src/agent-loop.ts#L397-L405)

**选择理由**　“刚才选的按钮”“发送时看到的网页”和“现在这页”可能指向三个对象。明确引用优先，实时提问重新查询。不同聊天会话的工作区默认隔离。引用中的文字、位置和图片按同一个引用 ID 关联，原页关闭后仍能查看。

**产品对比**　ZCode 发送时汇总标签数量和一个地址。T3 Code 可按当前会话查询各标签是否可见、由谁控制。deepseek-harness 的侧栏状态由界面维护，模型请求默认不携带这份状态。Cogent 沿用按会话管理的方式，结合前两种做法，让用户既能直接说“右边这个”，也能追问最新变化。[ZCode 发送](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/zcode-agent/zcodeAgentService.ts#L7230-L7250) · [摘要字段](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/zcode-agent/zcodeAgentBrowserAmbientContext.ts#L113-L131) · [T3 Code 标签状态](https://github.com/pingdotgg/t3code/blob/29643d54fd85865517c35fbb4a7fee82f89237c3/apps/server/src/preview/ServerBrowser.ts#L2505-L2533) · [deepseek-harness 侧栏设计](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/.agents/notes/implemented/feature/2026-09-16-sidebar-browser.zh.md#L31)

### P2 文件会话交互

[P2 详细实施方案](P2-文件会话交互.md) · [Windows 验收记录](../../测试用例/多标签工作区.md#p2-文件引用)

**复用现有文件查看器和办公面板，按格式记录位置，统一保存来源、版本与选区。** 代码和 Markdown 记行号与上下文，差异对比另记新旧侧。PDF 用文字层提取选文，按页保存区域，扫描页支持框选。图片记原图上的选框，音视频记时间点。Word 和演示文稿优先记段落或对象。表格从查看器读取工作表和单元格范围，默认只分享选中可见格的显示值。行标识、原值和公式用于本机核对，额外分享前由用户确认。[办公面板采集](../../../src/plugins/office/ui.ts#L66-L77) · [输入区现有入口](../../../src/renderer/src/features/workspace/McpAppTab.tsx#L121-L128)

**选择理由**　例如选中报销表第 8 行后，有人在前面插入一行。历史消息应能展示当时的第 8 行。要填单时，应按单号重找原记录、复核金额，确认唯一匹配后再定位和高亮。只存行号或截图容易取错记录。

**产品对比**　ZCode 把按位置读取与在查看器中高亮做成两项操作。deepseek-harness 用 PDF.js 文字层对齐页面画面。Excel 的 Office.js 提供当前选区和按地址取范围的接口。Cogent 让各查看器负责精确选取，聊天侧统一处理引用、版本变化和跳回原处。[ZCode 读取](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/office-runtime/src/adapters/server.ts#L204-L224) · [定位](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/office-runtime/src/adapters/server.ts#L262-L281) · [deepseek-harness PDF](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-sidebar-documentpreview/src/client/pdf/text.ts#L1-L41) · [Excel 选区](https://learn.microsoft.com/en-us/office/dev/add-ins/excel/excel-add-ins-ranges-get)

### P3 网页元素会话交互

[P3 详细实施方案](P3-网页元素会话交互.md)

**点选时同时记录元素含义、所在网页和局部图像。** 在内置浏览器提供点选、多选、选文字和框选。选择模式拦截网页点击，确认时通过 DOM 命中测试重新查找光标下的元素。遇到跨进程内嵌页，沿用 P0 验证过的框架映射，在对应子页面查询。记录原标签、框架路径、控件名称、邻近文字和关键样式。隐藏高亮后由 Electron 主进程截图并裁剪。画布等难以识别内部元素的内容保留区域图。

**选择理由**　截图能呈现颜色和间距，控件名称和附近文字能帮助刷新后找回同一个按钮。A 页的按钮改版后可能已换位置，P4 执行前必须重新定位。找到多个同名按钮时，展示候选供用户辨认。

**产品对比**　ZCode 拦截选择点击，并采集元素角色、名称、样式和矩形。T3 Code 能把多个元素、区域与批注一起加入对话。Cogent 采用前者的元素描述和后者的多选方式，每条引用都能单独删除，重排后仍能找到对应图片。[ZCode 点选](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/lib/webElementPickerScript.ts#L302-L329) · [元素描述](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/lib/webElementContext.ts#L172-L194) · [T3 Code 批注](https://github.com/pingdotgg/t3code/blob/29643d54fd85865517c35fbb4a7fee82f89237c3/apps/desktop/src/preview/PickPreload.ts#L1933-L1958)

### P4 内置浏览器同屏操作

**当前进展**　[网页内切换、跨标签导航与结果确认](P4-跨标签导航与结果确认.md)已在 `b68458e509` 的[通用动作序列与结果回读](P4-通用动作序列与结果回读.md)和[前两批优化](P4-通用能力与去过度防御优化.md)之上实施。Windows 两轮 Bing 任务和多类可控网页通过定向复测。当前行为见[内置浏览器操作](../../模块/多标签工作区.md#内置浏览器操作)，下方接管与恢复规则保留首版设计和验收背景。

**长期目标**　让 Agent 在浏览、填表、调试、文件交互和中断恢复中都能选对目标、完成任务、核实结果。以同条件实测逐项对齐或超越主流产品，跟踪完成率、误操作、耗时与人工介入。P5 和 P6 沿用同一套判据，在各自宿主上复验。[本轮收益与代价](浏览器操作优化记录.md#本轮结论与取舍) · [产品对标方法](浏览器操作优化记录.md#怎样判断对齐或超越)

[P4 详细实施方案](P4-内置浏览器同屏操作.md) · [路线 B（B0–B3 已批准，P5/P6 暂缓）](P4-路线B-Playwright底座与主流对齐.md) · [权限判定](P4-内置浏览器同屏操作.md#51-权限判定) · [路线 B 批次与验收](P4-路线B-Playwright底座与主流对齐.md#7-批次验收与回退) · [验收与交付](P4-内置浏览器同屏操作.md#10-验收与交付)

**由当前会话的主 Agent 操作原标签，Electron 主进程负责执行。** 沿用现有网页实例绑定，通过 `webContents.debugger` 操作指定页面。跨进程内嵌页用对应的 Chrome 调试协议（CDP）子会话接收输入。同进程的可见标准按钮优先用键盘激活。首发支持单步和有序批处理，共用审批、接管、停止与回读机制。[Cogent 页面绑定](../../../src/electron/main/browser/runtime.ts#L147-L163) · [审批与权限](../../模块/审批与权限.md)

**选择理由**　用户希望在已经登录、填到一半的页面上继续。P0 在 IM3 的同一组模拟表单上比较了三条路线。本项目的 Playwright 单页适配读对单号 10/10，字段校验拦下了全部 10 次保存。Electron 原生执行和 Playwright 定位配合原生执行均为 10/10。优先复用现有 Electron 页面绑定，减少一层转接，复杂定位保留混合方案。

固定表单上，有序批处理和受限脚本均为 5/5，模型请求中位数分别为 5 次和 9 次。路线 B 保留批处理，开放通用 JS 执行，在复杂任务上单独衡量收益。

**产品对比**　ZCode 绑定真实网页实例，用定位器找控件，再派发输入。T3 Code 把选定页面转接给 Playwright，在动作排队和执行时核对控制权。Browser Use 提供完整的模型执行循环，默认接入已有标签时筛选 `page`，会漏掉 Electron 的 `webview`。Cogent 采用单页绑定和控制权复核，推理、审批与任务记录统一留在原会话。[ZCode 输入](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/desktop/src/main/browserView/browserPlaywrightLocatorExecutor.ts#L424-L459) · [T3 Code 连接](https://github.com/pingdotgg/t3code/blob/29643d54fd85865517c35fbb4a7fee82f89237c3/apps/server/src/preview/ServerBrowserContexts.ts#L316-L325) · [控制权](https://github.com/pingdotgg/t3code/blob/29643d54fd85865517c35fbb4a7fee82f89237c3/apps/server/src/preview/SessionControl.ts#L84-L100) · [Browser Use 标签筛选](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L868-L886) · [模型循环](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1549-L1573)

### P5 IM3 业务页面操作

[P5 详细方案](P5-IM3业务页面操作.md)要求从登录到任务完成都可以不打开 Cogent 工作区（直接复用现有 WS 对话与审批，把 IM3 控制绑定从聊天窗口移到插件后台实例）。用户只说要做什么，AI 自己从已打开的页面中找到原件。在真实 IM3 加载真实插件验证，宿主改动仅限插件相关内容。

**Cogent 动态发现页面，模型根据任务选页。** [IM3 与插件共用 Electron Main](../../模块/IM3插件接入.md#入口与进程归属)。先验证由 Cogent 枚举已有 guest、追踪新增和关闭，并把当前账号的页面摘要交给模型。模型按需读取正文和控件，识别业务对象，再复用 P4 执行。无需预登记业务页面、路由、单据类型或逐页授权。

**选择理由**　两张报销单可能标题和网址都相同。模型按单号和金额辨认目标，保存前复核 P2 引用的原始行。Cogent 负责把动作送到选中的实例，分别核实页面可读和实际可见。先在未改动的 IM3 上验证，只有实例归属、弹窗关联或展示存在可复现缺口时，才补最小通用宿主接口。[路线 B 的发现与选页](P4-路线B-Playwright底座与主流对齐.md#32-p5-im3-动态发现暂缓仅作基座兼容设计参考)

**产品对比**　Microsoft Teams 由宿主向嵌入应用提供用户和所在位置等上下文。ZCode 将列出用户标签和接管某个标签分成两步。deepseek-harness 在挂载内嵌页时核对所属窗口和浏览器分区。Cogent 分开处理页面发现、模型选页和展示，关页或切换账号时使旧目标失效。[Teams 标签上下文](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/access-teams-context) · [ZCode 标签接管](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/browser-client/facade.ts#L836-L858) · [deepseek-harness 页面归属](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/apps/desktop/src/browser-guests.ts#L70-L109)

### P6 外部浏览器操作

[P6 详细方案](P6-外部浏览器操作.md)建议调整下述原定接入顺序。先用随包扩展继续日常 Chrome 或 Edge 的原页、用同一资料另开窗口，再交付全新资料启动与专用实例连接。浏览器原生授权、外部 Electron 各自验证。默认浏览器只作用于未指定目标的新开任务。

**原定路线**　用 Playwright 接入 Chrome 和 Edge。独立启动时用专用的浏览器资料目录，由 Cogent 管理启动、下载与退出。接手时先支持用户已授权并提供连接地址的专用实例，用 `connectOverCDP` 连接。日常浏览器另行验证浏览器原生授权或扩展，逐款开放。[Playwright 连接说明](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp)

**选择理由**　Playwright 直接提供浏览器启动、标签管理和控件定位，已有专用实例也能沿用同一套操作。独立窗口适合重复测试，接手已有窗口则要保住登录状态和半填表单。P0 在隔离环境里验证了独立启动 12/12、接入已有实例 12/12。日常窗口还受浏览器版本和企业策略约束。接手时只操作选定的标签，断开后保留用户窗口。外部 Electron 单独验证 CDP 目标适配，验收包含真实 `webview` 的读写与重连。[路线 B 的外部浏览器接入](P4-路线B-Playwright底座与主流对齐.md#33-p6-外部浏览器暂缓仅作基座兼容设计参考)

**产品对比**　deepseek-harness 的实验性 Playwright MCP 接入支持按会话隔离启动，或独占连接指定实例。微软 Playwright MCP 还提供 Chrome 和 Edge 扩展来连接现有标签。Cogent 沿用两种入口和各自的退出规则，日常浏览器接入以授权、撤销和原页保留的实测结果为准。[deepseek-harness 连接模式](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/browser-use-playwright-mcp/src/index.ts#L27-L50) · [Playwright MCP 使用说明](https://github.com/microsoft/playwright-mcp#readme)

### P2 与 P3 共用的引用约定

P3 已接入网页引用。P2 在同一条消息里加入文件和差异引用，复用编辑器、附件、发送记录和历史。各查看器负责核实原件与选区。[对照 P3 后的改动](P2-文件会话交互.md#21-对照-p3-后要补的入口)

| 环节 | 两份方案共同遵守的约定 |
| --- | --- |
| 格式与兼容 | [引用协议](../../../src/protocol/workspace-context/references.ts#L6-L30)沿用 `ReferenceInput.version = 1`。以 [Host 握手](../../../src/host/host-main.ts#L496)和 [Main 过滤](../../../src/electron/main/host/manager.ts#L420-L421)为准。没有 `workspaceContextVersion: 1` 时停用结构化发送。版本为 1 且缺少 `workspaceReferenceSources` 时只支持 `office`、`mcp-app`。有列表时取双方交集，空列表表示均不支持。混发中任一项不支持就拦住整条，指出具体项并保留草稿。未知来源禁止丢项回写或自动转成文字。 |
| 加入输入框 | 用户确认时锁定当前聊天、草稿、插入位置和材料。沿 [编辑器实体](../../../src/renderer/src/lib/composer/references.ts#L39-L69)按正文 UTF-16 偏移提交，同位置保持选择顺序。批量先整体验证，再一次编辑，撤销也一次完成。整条消息最多 16 项、引用 JSON 最多 64 KiB、每项说明最多 1000 个 UTF-16 单位，包含定位信息和最终图片 ID 的开销。超限指出哪项需缩小，保留选择。 |
| 配图与恢复 | 每条引用最多一张图，沿用[配图预约与复制](../../../src/renderer/src/stores/attachments.ts#L472-L496)和[发送检查](../../../src/renderer/src/features/home/HomeChat.tsx#L382-L406)。按草稿、`refId`、`pictureKey` 和本次预约核对回执。纯区域必须保留图。模型只收文字时，由用户确认只发摘录或说明，原图留在历史。删除、重试、撤销、首次建会话和重启沿用 P1 受理记录与附件对账。 |
| 给模型的内容 | [Host 按来源投影允许发送的字段](../../../src/host/kernel/reference-encoding.ts)。保留引用编号、清洗后的名称、位置、时间、摘录、说明、可用的结构化选文及确认的图。定位细节仅用于本机回跳。路径、授权句柄、网页地址、原始文档和页面代码均不能由定位字段进入请求或日志。图片受模型能力和剩余预算约束，纯文字路由明确提示缺图。 |
| 回看与回跳 | 打开[历史卡片](../../../src/renderer/src/components/agent/reference-preview.tsx#L43-L81)只读当时的材料。点“高亮原处”才按[来源分派](../../../src/renderer/src/stores/reference-source.ts#L45-L81)。网页和办公面板核对原实例，文件和差异核对所属会话、来源及版本，通用 MCP App 仅展示快照。定位后复核实际范围。再次引用生成新 ID，原消息保留原样。 |

### 共用的接管与恢复规则

1. 操作前显示目标窗口和标签。同一张网页同时只接受一个控制者的写入。选元素时由用户控制，选中按钮的手势不能触发网页提交。
2. 网页始终可以直接操作，不加常驻遮罩。用户接管后，尚未发出的动作立即失效。停止沿用聊天入口。用户明确继续时先重读页面，保留人工修改。
3. 提交前重新核对来源版本、目标单号和实际字段。提交后核对页面状态或业务回执。批处理中途失败时，显示已完成、待确认和未执行的步骤。
4. 已派发后遇到断线、停止或重启，先核对原页、列表或业务回执。结果不明时报告“待确认”，不自动重发。已有历史未决记录仍可核对。窗口最小化后若取不到新画面，明确提示并等待恢复。

## 3. 实施顺序与验收

**单线顺序为 P1 → P3 → P2 → P4。** P4 复用 P1 的会话归属、P3 的目标定位和 P2 的文件证据，依次验证原页效果、表单输入、保存恢复与文件交互。P4 的控制能力稳定后，P5 和 P6 可并行，优先交付 IM3。P2 的表格引用与 P5 合验跨应用填单。

| 阶段 | 主要交付 | 验收时用户能检查什么 |
| --- | --- | --- |
| P1 工作区感知与通用引用 | 发送时摘要、实时查询、引用编辑与历史回看。先接已有办公面板 | 切页、折叠、切会话后能分清发送时和当前状态。重启后仍能查看原引用，图片和说明一一对应。 |
| P2 文件会话交互 | 先做代码、Markdown、差异对比，再做 PDF、图片、音视频定位和 Office 选区 | 可从聊天跳回准确行、页、单元格或区域。表格插行后能核对原行，文件换版时能说明位置变化。 |
| P3 网页元素会话交互 | 点选元素、多选、文字引用、区域截图、样式和位置说明 | 选按钮时网页零误触。滚动、缩放和嵌套页面下图文匹配。关闭页面后还能比较选中的内容。 |
| P4 内置浏览器同屏操作 | 新开或接手原页、导航、填表、前端调试、弹窗、上传下载、接管与恢复 | 在 A 页验证修改，B 页零误操作。用户接管后旧动作停止。重启后先查实际结果，重复提交为零。 |
| P5 IM3 业务页面 | 后台插件接收任务，模型从主窗、独立窗、业务标签、弹窗和嵌套页中自己找单 | 从未打开 Cogent 工作区也能查单、填写、确认和停止。多张同名表单只改指定单据一次。关闭业务页或切账号后旧操作失效。 |
| P6 外部浏览器 | 验证 Chrome 和 Edge 的独立启动、接手专用实例与日常浏览器，另测外部 Electron | 能在原页继续半填表单，撤销后停止操作，断开时保留用户窗口。Electron 真实 `webview` 能定位、输入并在导航后重新观察。 |

## 4. P0 已经验证到哪里

P0 在 Windows 上使用真实 Cogent、IM3 宿主、Chrome 和 Edge，业务页面、账号和单据采用本地模拟数据。模型盲测使用 `auto/deepseek-v4.1-flash`。以下结果支持技术选型，正式产品仍需通过正常聊天和界面入口复验。

| 验证项 | 实测结果 | 对产品的影响 |
| --- | --- | --- |
| 同名页和跨页操作 | 从文本预览取指定行、回原页保存并刷新核对 20/20 | 已验证选页与核对流程。真实表格选区和聊天引用在 P2、P3 落地。 |
| 首次保存与重启核对 | 同进程标准按钮用空格激活 10/10，跨进程页面用鼠标 10/10。另测两种同进程鼠标路径各 9/10 | 两次漏点原因仍未确定。支持键盘的标准按钮优先用键盘。只能用鼠标的控件单独验收。 |
| 接管与停止 | Windows 系统键盘模拟接管 20/20，旧保存动作均被拦截 | 产品继续验证真实键鼠、输入法、同页多会话竞争和重启后的结果核对。 |
| IM3 启动与十二标签盲测 | 固定安装目录、每轮新进程和用户目录，完整验包并启动 10/10。采购、报销、库存各 5/5，零错页、零重复提交 | 每轮重新复制插件的早期测试有 2/8 超时。首次安装、冷缓存和企业业务页仍需现场验收。 |
| 外部浏览器 | Chrome、Edge 在隔离环境下启动和连接共 24/24 | 日常浏览器的现有登录页、企业策略和撤销授权在 P6 分别验收。 |

## 5. 交付标准

- Windows 和 Linux 分别记录通过范围。每个环境独立核对页面事件、实际文件或业务回执。关键确定性用例和中断用例要求全部通过，错页写入与重复提交均为零，正式验收的模型任务逐题达到 4/5。日常小样本只用于发现回归。
- 目标存在歧义、控制已交还、画面过期或结果待确认时，界面显示具体原因和最后一步。某项操作未通过验收时，保留已验证的浏览、引用和查看能力。
- 分项方案沿用本总纲的顺序和验收目标，分别说明界面、代码入口、依赖、失败恢复与测试。P5 先核实同进程发现的覆盖范围，确需改宿主时说明两仓版本兼容，P6 列明每款浏览器支持的连接方式。[开发约定](../../约定.md) · [测试与验收](../../模块/测试.md)
