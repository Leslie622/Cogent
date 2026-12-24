---
name: im3-guide
description: IM3（谙信）窗口结构与页面操作指南：区分主窗、消息、通讯录、抽屉和弹窗，指导先查 source:"im3" 再定位操作并避免误丢草稿。
when_to_use: 当用户在 IM3 插件态查看、查找、切换或操作 IM3 主窗口、聊天消息、通讯录、待办或各类业务页面时使用。
---

# IM3 页面操作指南

IM3（谙信）由**外层主窗口**和**内嵌业务页面**共同组成。不要只盯着右侧 Cogent 自己的工作区；涉及 IM3 页面时，始终按以下顺序工作：

## 核心工作流

1. **先查列表**：调用 `workspace_status({ source: "im3" })` 获取当前可操作的全部 IM3 页面清单（含 `target`、`title`、`url`、`container`、`active`、`lastActiveAt`）。
   - 如果返回 `disabled`，如实提示用户先在「设置 → 浏览器」开启「允许 AI 查看与操作 IM3 业务页」。
   - 清单超过 32 项时，按返回的 `nextCursor` 续页查询。
2. **认清页面角色**（不要混淆主窗和消息页）：
   - **主窗口**（`app/main/index.html`，`container: "main"`）：包含左侧边栏导航（消息、通讯录、工作台、待办、业务菜单等）、顶部用户头像与标题栏、标签栏。
   - **聊天页**（`#message` 对应的 `http(s)` 页面）：包含会话列表、服务号工作提醒、当前聊天记录与消息输入框。
   - **通讯录**（`#contact` 对应的 `http(s)` 页面）：组织架构、同事搜索与个人资料入口。
   - **浮层抽屉 / 独立标签窗 / 弹窗**：`container` 分别为 `"popup"`、`"tabs-window"`、`"dialog"`；内部业务页面可直接按 `target` 观察和操作。
3. **先判意图再选路**：
   - **只读查询**：直接对目标 `target` 调 `browser_observe`（无需切前台或点菜单）。
   - **无损露出（`display`）**：仅当目标页面为**独立窗**或主窗**当前活动标签（`active: true`）但被 Cogent 覆盖**时，用 `browser_act({ action: "display", target })` 无损露出。插件覆盖态下业务 `<webview>` 处于 `visibility: hidden`：只读观察可在后台直接完成，但对业务 `<webview>` 执行点击/填表前须先调用 `display` 露出该页。主窗内 `active: false` 的非活动标签无法靠 `display` 切出。
   - **明确切换/点击导航**：用户明确要求切换页面或点击菜单时，观察主窗口并用返回的控件编号直接操作导航项；仅在无需切换时避免对可能有未保存草稿的 `no-cache` 标签做无必要重复点击。
   - 优先使用 `browser_observe` 返回的控件编号操作；仅在列表缺失自定义组件且 `aria: true` 仍无法定位时，才考虑用 `browser_evaluate` 做只读排查。
4. **先核对再提交，达成即止**：
   - 存在多个同名/同址单据时，后台观察正文单号后再决定目标；仍分不清就问业务信息（不要让用户选标签 ID）。
   - 涉及表格/Excel 填单时，填写前和保存前都重新核对来源数据与金额；金额不一致立即停止。
   - 动作完成后优先依据回执或状态确认判断结果；若回执已确认达成用户请求（例如活动页已切过去），即停止汇报，**不要**再对目标页做多余的全量 `browser_observe`（除非用户要求读取或继续操作目标页内容）。
   - 若回执带 `externalOpened`（说明 IM3 已唤起系统外部浏览器打开链接），**严禁反复重复点击同一外链/「查看详情」按钮**：先调 `workspace_status({ source: "external" })` 查找带 `openedAfterClick: true` 的候选标签并只读观察核对单号（若仅要求查看，汇报后立即停止）；若返回 `disabled` 或未找到对应外部浏览器，则引导用户去「设置 → 浏览器」连接。若点击已成功派发但无 `externalOpened` 且 `workspace_status({ source: "im3" })` 无新页面时，同样禁止重复点击。
   - 若提示 `pendingUnconfirmedAction` 或回读失败，先重查页面或列表核实结果，**绝不盲目重复点击提交**。
5. **敏感信息与脚本世界**：
   - IM3 页面挂有宿主 `window.native`，`browser_evaluate` 默认走隔离世界（安全且够用）。不要尝试在回复中输出任何 `access_token` 或密码值。

## 按需参考

需要某类页面的详细结构时，再读取对应文档（不要一次全读）：
- `references/main-shell.md`：主窗口 `app/main/index.html` 的导航与切号/标签结构
- `references/message.md`：聊天页的会话列表、服务号卡片与搜索习惯
- `references/contacts.md`：通讯录与找人操作习惯
