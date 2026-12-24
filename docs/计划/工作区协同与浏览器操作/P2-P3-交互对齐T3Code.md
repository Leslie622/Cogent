# P2 / P3 交互对齐 T3 Code 方案

2026-12-20 · 已实现（待真壳与手测复验） · 基线 `docs/workspace-browser-plan`（`75d4a65` + 本地未提交 W1 / 交互面板按钮清理）

目标：基于实读 `pingdotgg/t3code@29643d54fd85865517c35fbb4a7fee82f89237c3` 源码与本机对比截图，把 Cogent 的 **源码 / Diff 引用与多处评论**、**引用预览卡片**、**Markdown 预览态**、**PDF 框选入口**、**内置浏览器四模式浮窗标注** 对齐 T3 Code 的交互与视觉质感，同时保住 Cogent 既有的隐私遮盖、主进程安全截图与会话归属边界。

## 1. 源码与现状对照

| 领域 | T3 Code `29643d54f` 实读事实 | Cogent 当前现状与差距 |
| --- | --- | --- |
| 源码 / Diff 行内评论与 `+` | `apps/web/src/components/diffs/AnnotatableCodeView.tsx` 与 `StyledDiffCodeView.tsx` 基于 `@pierre/diffs`：`enableGutterUtility` + `onGutterUtilityClick` 在行号槽出 `+`；`lineAnnotations` + `renderAnnotation` 在行下渲染草稿/已存评论；`DiffCommentAnnotation.tsx` 底部为 `Ctrl + Enter 发送`、`Cancel`、`Quote`、`Comment` 主色按钮；已提交评论与输入框草稿双向同步，支持多处评论 | [TextPreview.tsx](../../../src/renderer/src/features/files/TextPreview.tsx) 与 [DiffPreview.tsx](../../../src/renderer/src/features/files/DiffPreview.tsx) 也在用 `@pierre/diffs`（`1.1.22`，已含 `enableGutterUtility` / `lineAnnotations` / `renderAnnotation`），但当前只在顶部铺了一行 `FileReferenceAction`（`引用到对话` / `引用差异行`），无行号 `+`、无选区浮动操作条、无行内评论框、无法在视图内看到多处已评论标记 |
| 引用高亮色与 `+` 重叠 | `StyledDiffCodeView.tsx` 用 `color-mix` 柔和蓝底 + 左侧 4px 指示条标示选中行；评论卡片为 `border-s-2 border-primary/55 bg-primary/[0.045]` | [TextPreview.tsx:96](../../../src/renderer/src/features/files/TextPreview.tsx#L96) 与 [DiffPreview.tsx:138](../../../src/renderer/src/features/files/DiffPreview.tsx#L138) 直接用系统色 `Highlight` / `HighlightText`；且 `@pierre/diffs` 默认 `[data-utility-button]` 的 `margin-right: calc(1ch - 1lh)` 会让 `+` 按钮压到代码首字符（如第 11 行 `}`） |
| 引用内容预览板 | 主按钮统一主色，操作同排整齐，代码按语言高亮 | [reference-preview.tsx](../../../src/renderer/src/components/agent/reference-preview.tsx) 存在三处问题：① 代码/MD 原文用无高亮 `<blockquote>` 纯文本；② 按钮文案为「回到原处」且全为 `variant="outline"`；③ [reference-history.tsx:43](../../../src/renderer/src/features/home/ReferenceHistory.tsx#L43)、[reference-history.tsx:81](../../../src/renderer/src/features/home/ReferenceHistory.tsx#L81) 各自包 `<div>` 导致「回到原处 / 一起查看 / 再次引用」竖排错乱 |
| Markdown 预览态 | `apps/web/src/components/files/filePreviewMode.ts` 区分渲染预览，行评论/引用（`fileCommentAnnotations.ts`）只挂在 `@pierre/diffs` 源码与 Diff 视图上，不挂在 MD 渲染预览态 | [DocumentMarkdown.tsx:77](../../../src/renderer/src/features/files/visual/DocumentMarkdown.tsx) 在渲染态顶部常驻一条「引用到对话」栏 |
| PDF / 视觉查看器引用入口 | 工具栏紧凑集成，无常驻堆叠条 | [PdfPreview.tsx:237-247](../../../src/renderer/src/features/files/PdfPreview.tsx#L237-L247) 在工具行下方堆了 3 个整行按钮（`引用所选文字`、`框选引用`、`引用文字和配图`）；而 [ImagePreview.tsx:236](../../../src/renderer/src/features/files/visual/image/ImagePreview.tsx#L236) 已有 `popover-glass` 浮动控制条可复用 |
| 浏览器标注浮窗 | `apps/desktop/src/preview/PickPreload.ts`：`toolbar` 为顶部居中悬浮胶囊（`Select` / `Region` / `Draw` / `Erase`，快捷键 `V/R/D/E`）；元素悬停/选中框带 `tag#id.class` 标签徽章；`editor` 为智能贴边浮窗（展开调样式按钮 + `Describe the change…` + 语音/拖拽 + `Attach` 主色钮），**不撑开或推动网页布局** | [picker.tsx:60-90](../../../src/renderer/src/features/workspace/browser-reference/picker.tsx#L60-L90) 通过 `createPortal(..., tools)` 往 [BrowserPane.tsx:280](../../../src/renderer/src/features/workspace/BrowserPane.tsx#L280) 的文档流插入多行工具栏与 `<details>` 列表，把整个网页往下挤；只有 `元素 / 文字 / 区域` 三模式，没有 `画笔 / 橡皮`；按钮与层级排版粗糙 |

## 2. 五项改造方案

### ① 源码与 Diff：行号 `+`、选区浮动 `引用 | 评论`、行内多处评论

- **启用 `@pierre/diffs` 原生能力**：
  - 在 `TextPreview`（`File`）与 `DiffPreview`（`MultiFileDiff`）开启 `enableGutterUtility`、`onGutterUtilityClick` 与 `lineAnnotations` / `renderAnnotation`。
  - 用 `unsafeCSS` 覆盖 `[data-utility-button]` 的负/偏移 margin 与尺寸，使 `+` 紧贴行号右侧且不遮挡代码首列；选中行底色对齐 T3 Code 的柔和 `color-mix` 蓝底 + 左侧细条（替换刺眼 `Highlight`/`HighlightText`）。
  - 删除两者顶部常驻的 `<FileReferenceAction>` 行。
- **选区浮动胶囊（`引用 | 评论`）**：
  - 当用户在 `TextPreview` 拖选文字（或 `DiffPreview` 选定差异行）并抬起指针后，在选区上方出现 `popover-glass` 紧凑浮条（不压出视口，边界自动翻转/夹紧）：
    - **引用**：直接按当前选区生成 `workspace-reference` 芯片插入输入框（无说明），不打断阅读；Diff 跨侧选区继续走简洁浮窗确认修改前/修改后两条。
    - **评论**：在选区末行下方打开行内草稿框（自动聚焦），点击行号 `+` 也直接打开该行草稿框。
- **共享行内评论组件（`InlineCommentAnnotation`）**：
  - 草稿态：`textarea`（placeholder `添加评论…`），底部单行：`Ctrl + Enter 发送` 提示 | `取消`（`ghost`）| `引用`（`outline`，允许留空）| `评论`（`default` 主色按钮，需非空）。`Escape`（非输入法组字）取消草稿。
  - 已提交态：柔和主色左边框 + `bg-primary/[0.045]` 底色，`MessageCircle` + 评论文本 + 悬停显示 `Trash2` 删除按钮。
  - **多处评论与输入框双向同步**：以当前草稿 `draftId` 的 `workspace-reference` 列表为单一事实源。提交评论同时向输入框插入芯片并回显在对应行下（支持同文件多处、同行多条）；从输入框删掉芯片或发送消息后，行内评论同步消失；点行内 `Trash2` 同步移除输入框对应芯片。

### ② 引用预览板统一与代码语法高亮

- 统一改造 [reference-preview.tsx](../../../src/renderer/src/components/agent/reference-preview.tsx)、[ComposerEntityNode.tsx](../../../src/renderer/src/features/home/composer/ComposerEntityNode.tsx)、[reference-history.tsx](../../../src/renderer/src/features/home/ReferenceHistory.tsx)：
  - 文案：**「回到原处」→「高亮原处」**（同步反馈文案与相关单测）。
  - 按钮层级与排布：所有底部动作收进同一行 `flex flex-wrap items-center gap-1.5` 容器（不再各自包 `<div>` 竖排）：
    - 主操作 `高亮原处` 使用 shadcn `<Button variant="default" size="xs">`（主色按钮）；
    - 次要操作 `一起查看`、`再次引用`、`选择原件`、`前移`、`后移` 统一 `size="xs" variant="outline"` 或 `ghost`；
    - `移除引用` 放右侧或与主操作分隔（`variant="ghost"` + `text-destructive` 悬停提示）。
  - **代码 / Markdown 语法高亮**：复用项目已有的 Shiki WASM 单例（`@streamdown/code` / `@pierre/diffs` 的 `codeToHtml`，零新增依赖）。按 `reference.label` 扩展名识别语言（如 `.ts`、`.md`、`.json`、`.py`、`.css` 等），跟随当前亮/暗主题（`github-light` / `github-dark`）；渲染在带边框圆角、`max-h-56 overflow-auto` 的等宽代码框中；加载中或未知扩展名回退纯等宽文本。

### ③ Markdown 预览态下线引用入口

- 从 [DocumentMarkdown.tsx](../../../src/renderer/src/features/files/visual/DocumentMarkdown.tsx) 移除顶部 `<FileReferenceAction>` 引用入口（与 T3 Code 一致：Markdown 的行级引用 / 评论统一在**源码态**完成，预览态专注阅读）。
- 保留历史 MD 引用回跳能力（若用户从历史点「高亮原处」定位 MD，可直接切到源码态或保留现有渲染态高亮逻辑，仅下线新增引用入口），避免已有历史消息失效。
- 同步更新 P2 测试用例与相关文档说明。

### ④ PDF（及其他非代码查看器）框选引用归位

- **PDF 工具栏集成**：在 [PdfPreview.tsx](../../../src/renderer/src/features/files/PdfPreview.tsx) 的 `[data-pdf-toolbar]` 中，缩放控制右侧加 `Separator` + 紧凑 **「框选引用」** 图标/文字按钮（`Hint` 提示）。
- **移除三行堆叠按钮**：不再在 PDF 工具栏下方常驻 `引用所选文字` / `框选引用` / `引用文字和配图` 三行。
- **PDF 选字浮条**：选中 PDF 文字后，在选区上方弹出 `popover-glass` 浮动操作条：`引用` | `引用并配图`；框选预览窗也改为悬浮在视口底部居中的 `popover-glass` 卡片（不撑开文档流）。
- **同域顺带收口**：`ImagePreview` 的「框选引用」移入它已有的底部 `popover-glass` 浮动控制条（[ImagePreview.tsx:236](../../../src/renderer/src/features/files/visual/image/ImagePreview.tsx#L236)）；`MediaPreview` 的时间/当前帧引用收成紧凑单行图标按钮。

### ⑤ 内置浏览器：浮窗化 + 四模式标注（选择 / 区域 / 画笔 / 橡皮）

- **关键架构原则（保留安全边界）**：继续把覆盖层渲染在 Cogent **主壳 Renderer**（`data-browser-body` 内的 `absolute inset-0` 层），不向目标网页注入 UI 脚本，继续复用 Main 进程 `capturePage` + 敏感区遮盖。
- **彻底取消布局推挤**：移除 [BrowserPane.tsx:280](../../../src/renderer/src/features/workspace/BrowserPane.tsx#L280) 的 `<div ref={pickerTools} className="shrink-0" />` portal 占位，全部 UI 改为绝对定位浮窗，确保进出标注模式和选元素期间网页零抖动、零偏移。
- **顶部居中悬浮胶囊**（复用 `popover-glass` 视觉语言）：
  - 四模式（含快捷键提示 `V / R / D / E`）：
    1. **选择**（Select）：悬停显示主题色描边 + `bg-primary text-primary-foreground` 语义标签徽章（如 `button · 保存草稿` 或安全化 `div#id.class`）；点击选中（Shift 多选），滚轮或「内层/外层」调整层级。
    2. **区域**（Region）：拖出框选矩形；先尝试框内元素语义命中，无合适元素时作为纯截图区域保留（并保留可选敏感遮盖能力）。
    3. **画笔**（Draw）：在透明 SVG 覆盖层自由手绘路径（主题色圆头笔触），支持在同一张网页截图上叠加批注；提交前由主壳 Canvas 把手绘笔触合成到 **Main 脱敏裁图之后** 的 PNG 上，既保留隐私遮盖，又让模型看见圈画。
    4. **橡皮**（Erase）：点击任意已选元素框、区域框或手绘笔触即可移除。
  - 右侧仅留紧凑关闭按钮（`X` / `Esc`）。
- **智能贴边浮窗编辑卡**（替代原来的 `<details>` 列表）：
  - 有选中项后在选区并集附近自动贴边弹出（视口夹紧，仿 `PickPreload.ts` 的 `positionCompactEditor`），样式对齐 T3 Code：
    - 左侧折叠/展开小钮（`SlidersHorizontal`）：默认收起，展开才显示「计算样式 / 附近文字 / 配图开关 / 遮盖 / 已选列表与排序移除」。
    - 中间单行自适应说明输入框（placeholder `描述要修改或引用的内容…`，`Enter` 加入对话）。
    - 右侧 shadcn **主色按钮** `加入对话`（带计数徽章）。

## 3. 需与用户确认的小决策

1. **浏览器四模式是否保留「文字」选取入口**：T3 Code 截图只有 `Select / Region / Draw / Erase` 4 个按钮；建议顶部胶囊严格保持这 4 个按钮，把现有的「引用网页已选文字」收进浮窗展开菜单（不丢失能力，同时保证主视觉严格 4 模式）。
2. **「画笔」标注范围**：首版画笔与元素/区域共用一张合成图（随本次 `加入对话` 打包成带笔触的 PNG，附到选区并集区域）；不做实时修改网页 CSS 的属性面板（避免把临时样式改动误当持久化代码修改，且 P4 已支持让 Agent 改源码验色）。
3. **Markdown 预览态**：确认直接下线 MD 渲染预览态的新增引用入口（仅留源码态），但保留历史引用回跳能力。

## 4. 验收要点

- **源码 / Diff**：悬停行号右侧出现不遮挡代码的 `+`；拖选文字出现 `引用 | 评论` 浮条；点评论行下展开草稿框，`Ctrl + Enter` 提交后留在行下且输入框出现芯片；支持同一文件多处评论与双向删除；柔和蓝底高亮清晰且无系统 `Highlight` 反色。
- **引用预览板**：`高亮原处` 为 shadcn 主色按钮，全部按钮同一行且大小风格统一；`.ts` / `.md` / `.diff` 等引用片段呈现与当前亮/暗主题一致的 Shiki 语法高亮。
- **Markdown**：预览态无引用按钮；切到源码态可正常使用 `+`、浮条与多处评论；历史 MD 引用仍可回跳。
- **PDF / 图片**：PDF 无堆叠引用栏；「框选引用」位于工具栏；选文字弹出 `引用 | 引用并配图` 浮条；框选预览为底部悬浮卡片。
- **浏览器标注**：点击工具栏标注后网页零下移；顶部浮现 4 模式胶囊（`选择 / 区域 / 画笔 / 橡皮`）；元素悬停带标签徽章；画笔自由绘制并可用橡皮擦除，加入对话后配图可见手绘笔触且敏感遮盖仍生效；浮窗 `加入对话` 后自动关闭。
- **回归**：运行受影响组件单测、`lint`、`typecheck`、`build`；涉及 P2/P3 真壳探针（`check-browser-reference-electron.mjs`）按改动同步复核。
