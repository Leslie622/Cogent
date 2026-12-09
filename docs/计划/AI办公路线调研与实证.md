# AI 办公路线调研与真实实证

> 建档：2026-12-09。状态：一手调研与本轮路线实验已收口，生产重构未实施。用户授权广泛互联网研究、允许为离线能力增加依赖与包体，并要求使用真实 Cogent 对比不同路线；本文保留实际失败、偏离及尚未验收的能力。
> 持续记录：[通用执行效率与默认工作区实施](通用执行效率与默认工作区实施.md)；既有候选方案：[办公套件重构方案](办公套件重构方案.md)。本次允许研究新增引擎，不沿用旧方案“零新增外部包”的选型前提。所有研究原型/下载依赖留 `tmp/office-research/`，不改发行工具链、用户配置或参照仓。

**决定：按格式/意图分路，保留原生能力，统一版本与质量证据。** DOCX 不做已无收益证据的整套替换，复杂原稿优先定位窄补丁；PPTX/XLSX 试点结构适配器并保留原生 SDK/计算核；PDF 增加 Typst 候选。短技能、声明式接口或一次终审都没有自动带来端到端提速；实际路线必须从调用和成品证明。具体范围与放行条件见 §10。

## 1. 研究问题与边界

目标是找到速度、产物质量与灵活性兼顾的本地办公架构。离线指文档读取、生成、编辑、排版、转换与校验无云端服务依赖；模型层可接用户现有远端模型，也应能更换为本地模型。此次真实 Agent 实验沿用用户指定 magpie / WorkBuddy，不把远端模型请求冒充全链路断网实验。

覆盖 DOCX、PDF、PPTX、XLSX 与常见中间格式；同时考虑读取/OCR、从零生成、模板填充、原稿局部修改、跨格式转换、公式计算、图表、分页/目录、质量检查与可编辑性。公开产品不披露的后端标为未知，产品宣传不作本地复现或质量证据；“所有主流”按可核实的代表产品/架构类别覆盖，不声称穷尽市场。

研究维度包括：代码生成＋原生库、薄组件复用、声明式结构、文档模板、Markdown/Pandoc、HTML/CSS、Typst/TeX、原生办公引擎及界面操作。没有单一引擎适合所有读写与转换，先比较场景适配再寻找统一路由与质量合同。

## 2. 预先登记的比较方法

- **相同模型配置**：精确 provider/model 双键，沿用当前用户思考档位与图像模态；记录实际生效值。使用隔离 Cogent main/preload/renderer/Host，经真实 IPC 提交，原用户资料只读。
- **相同交付要求**：同一场景固定输入、事实/数字、输出格式、原生可编辑要求和视觉验收要求；只改变路线说明及其可调用工具/参考。不能让某一路输出图片、另一路要求可编辑来直接比较快慢。
- **预先质量核验**：内容/数字/公式/表行/章节完整性、原生结构和指定编辑保留、最终渲染页与可读性分别判定；几何检查不代替实际读图。未通过质量的结果不参与“最快合格”排名。
- **测量口径**：用户回合墙钟、模型轮数与 tokens、工具及排版耗时、实际技能读取、错误/重试、返工和最后交付摘要。保留失败，不把超时、引擎不可用或最后一次人工修补隐藏。
- **实验范围**：首轮广筛多个路线与格式；对有希望的路线再补重复/边界样本。首次下载、准备通用原型、冷启动与单次任务时间分开记录。不能由单次或几个合成样本宣布普遍最优。
- **语义与安全**：保持零模型特判、零业务任务特例；基准的固定输入属于测试夹具，不能作为产品代码的特殊处理。新增依赖只用于隔离试验，生产部署另核许可、资源、版本、断网与更新边界。

## 3. 证据与实验登记

一手 Agent/产品资料、引擎文档/源码与公开评测分开采集，保留访问失败、版本、短摘与推断边界。原始 HTTP 材料、原型、输入、输出与逐回合证据位于 `tmp/office-research/`。来源清单分别为 `sources-agent.json`、`sources-engine.json`、`sources-evaluation.json`；它们包含重复访问及失败，条目数不能当作独立研究数量。

## 4. 主流产品实际提供了什么

以下为截至 2026-12-09 实际读取的官方资料/代码；“公开能力”不表示本轮购买或测试了该云产品，也不表示其后台实现已公开。

| 产品族 | 一手公开事实 | 对离线 Cogent 的可借鉴部分与边界 |
| --- | --- | --- |
| [OpenAI ChatGPT agent](https://openai.com/index/introducing-chatgpt-agent/) / [Codex skills](https://developers.openai.com/codex/skills/) | 浏览器、终端、直接 API 混用；skills 渐进加载；本地文件技能要求渲染 | 格式技能、脚本环境和定向修改；本机专有 artifact 库不等于可再分发授权，全部生产后端未知 |
| [Claude 文件创建](https://www.anthropic.com/news/create-files) / [Cowork](https://claude.com/product/cowork) / [开放技能](https://github.com/anthropics/skills) | 在计算环境中运行代码；连接器优先，界面操作补位；开放 DOCX 技能有 OOXML 编辑及渲染 | 可复用公开技能和工具思路；开放样例不等于 Cowork 全部内部实现 |
| [Microsoft Copilot Cowork](https://learn.microsoft.com/en-us/copilot/cowork/) | 创建、预览和编辑 Office 文件，保留共享文件身份与权限 | 文件版本、授权和结构操作值得借鉴；不能把 M365 云服务直接当随包引擎 |
| [Google Docs](https://workspace.google.com/products/docs/) / [Sheets](https://workspace.google.com/products/sheets/) / [Slides](https://workspace.google.com/products/slides/) | 原生编辑器内的文本、公式、图表和样式操作；[batchUpdate](https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/batchUpdate) 有版本与原子批量合同 | 对象 ID、版本与批量编辑；编辑器离线不等于 Gemini 离线，内部 AI 是否用公开 API 未知 |
| [Manus](https://manus.im/docs/introduction/welcome) | 持久计算环境、文件、代码和浏览器；幻灯片模板/导出 | 状态外置和模板复用；没有公开足以重建其 Office 编译器的细节 |
| [Genspark GenOffice](https://github.com/genspark-ai/genoffice) | 可实际取得本地 CLI，结构 ops、原稿窄补丁、检查/渲染/转换 | 最直接的新候选；HEAD `d232aef6988e`，主引擎/CLI Apache-2.0，`ee/` 企业许可例外，第三方闭包另审 |
| [MiniMax Mini-Agent](https://github.com/MiniMax-AI/Mini-Agent) | 开放脚本/文件/skills/MCP 代理，商业 Agent 有更广宣传 | 可借鉴循环与状态管理；开放 demo 不是完整办公排版器 |
| [WPS AI](https://ai.wps.com/) | 文档、表格、演示和 PDF 内置 AI 与模板能力 | 编辑器内保留原文、模板化设计；专有引擎的随包授权不可推定 |
| [Canva Autofill](https://www.canva.dev/docs/connect/autofill-guide/) | 设计模板、数据字段、导入/导出和后续编辑 | 模板字段合同与设计组件；云端编辑服务不能离线移植 |
| [Gamma 开发文档](https://developers.gamma.app/) | 自有文档/卡片、主题/模板、生成和定向编辑、异步导出 | 内容与导出状态分离；PPTX 兼容和字体仍需核验，后台实现不公开 |
| [Notion Agent](https://www.notion.com/product/ai) | pages/databases 原生编辑及文件工作区 | 原生结构操作与文件脚本并存；不是随包 Office 引擎 |

另记录 Perplexity 官方入口访问受限，未以二手猜测补全实现。各项完整 URL、摘录与错误见原始索引。结论是**多种路径组合**，没有查到所有格式统一改写为 JSON 编译器的行业共识，也不能由厂商“可编辑”宣传推断其高级元素无损。

国内与开源 Agent 补充实读见 `agent-landscape-supplement.md` / `sources-agent-supplement.json`（含错误与固定 SHA，不以访问次数作独立来源数）：

| 产品 / 框架 | 实际读取的公开合同 | 能借鉴什么、仍未知什么 |
| --- | --- | --- |
| [Kimi PPT](https://www.kimi.com/features/slides) / [Docs](https://www.kimi.com/features/docs) / [Skills](https://www.kimi.com/features/skills) / [Office 加载项](https://www.kimi.com/products/kimi-for-office) | 模板/母版复用、原生可编辑元素、批注定点修改、每轮独立版本、SKILL.md 下载与跨工具使用 | 模板、对象定位与版本值得借鉴；未取得完整文档引擎源码或随包离线许可，技能可下载不等于资产任意再分发 |
| [腾讯 WorkBuddy 四格式技能](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/WorkBuddy-Zero-Cost-Skill-Top-10/Office-Document-Suite) | 授权目录读写、格式技能、模板套版、引用平移/公式试算；该页 PDF 技能条目明确只读，OCR 要本机引擎 | 能力合同要逐格式读；不能由产品“办公”宣传推所有功能或内部后端。**本轮 provider 中的 `workbuddy/...` 模型标签不是腾讯 WorkBuddy 产品实测** |
| [Qwen-Agent](https://github.com/QwenLM/Qwen-Agent/tree/31a4d36d123688581a9e9744427272b33ce940e0) / [夸克 PPT](https://www.quark.cn/documents/help/ai-ppt) | 前者有解析/分块、Docker 执行与本地模型端点；后者为大纲→模板→元素编辑→导出 | Apache-2.0 框架代码可研究，镜像/字体须预装；开源框架不是千问全部商业实现。夸克网盘 Skill 是云存储连接，不是本地 Office 核 |
| [百度文库](https://wenku.baidu.com/) / [秒哒](https://www.miaoda.cn/) | 可核上传/新建入口；秒哒公开为应用搭建平台 | 本轮未取得可读的 Office 生成/导出/QA/离线内核细节；用户案例不作官方后端证据 |
| [豆包](https://www.doubao.com/) / [扣子](https://www.coze.cn/) / [VeADK](https://github.com/volcengine/veadk-python/tree/0f942eabc3b4d55b1f72fe2fc84a478bc1a8c04e) | 桌面端实读：本地内置 Lark/Feishu office 运行时（docx/doc/xlsx/csv/pptx），原生导出 DLL + Go 编辑服务 + Slide 渲染器；VeADK 另有 Apache-2.0 编排代码 | 只读安装包静态证据，未启动或出产物；云端生成链、完整格式覆盖与质量未验证；VeADK 不等于豆包/扣子后端 |
| [OpenHands](https://github.com/OpenHands/OpenHands/tree/866c20e347267c5b05ecd728d549fd99e799a716) / [OpenClaw](https://github.com/openclaw/openclaw/tree/f7262e105bcf27fca9de780dbb422afd0e3f2f25) | 本地/隔离会话与状态，技能发现、依赖筛选及模型配置 | MIT 控制面/技能层可参考；能本地执行 shell 和本地保存状态不证明 Office 产物质量或整个请求不联网 |

补充资料进一步支持“按格式/意图分路、模板复用、局部编辑、同版本验收”。没有新证据支持照抄某家技能后免做本地端到端回归，也没有依据据此降低视觉或高级编辑要求。

## 5. 引擎路线：适用范围、质量上限和代价

| 路线 | 强项 | 必须守住的边界 | 离线与本轮准备 |
| --- | --- | --- | --- |
| 原生 OOXML：docx / python-docx / Open XML SDK | 自由生成、原生段落/表/图表/数学；包级窄修改可保留未知部件 | 生成 API 不是实际分页器；高层遍历可能漏修订/嵌套内容；整稿重建有损 | 当前 docx `9.5.1` 已有数学组件；候选 [docx `9.16.2`](https://github.com/dolanmiu/docx) 增加独立 charts/math/html/layout 等导出面，逐模块区分旧有与新增，不能把新版本能力整体归给旧版 |
| 薄助手＋原生 API | 复用页设置、列宽、重复表头等易错细节，保留逃逸通路 | 通用助手需要准备/维护；不能隐藏完整业务答案来制造提速 | 本轮只做 50 行研究模块，不进入产品发行 |
| [docxtpl](https://docxtpl.readthedocs.io/en/latest/) / [docxtemplater](https://docxtemplater.com/docs/) | 已有 Word 模板定义品牌/结构，循环数据填充 | 模板不覆盖的动态内容需扩展；仍需真实分页；模板可能含代码 | docxtpl `0.20.2`、Jinja2 本地隔离；前者 LGPL-2.1-only；docxtemplater 商业扩展另许可 |
| [Pandoc AST / reference-doc](https://pandoc.org/MANUAL.html) | 内容结构、脚注/引用/数学、多格式发布 | 官方明确中间表示少于输入格式表达力；reference-doc 忽略内容，不能替代原稿保真 | `3.14`，Windows 下载 43.61 MB，展开 241.44 MB；不是 PDF 排版核 |
| [GenOffice](https://github.com/genspark-ai/genoffice) 本地结构工具 | 编辑器对象模型、定向 ops、检查/渲染/转换，减少临时 API 拼装 | 成熟度、复杂原稿保留、公式及其渲染后端必须实测；CLI 是 private workspace，非独立 npm 公共包 | 解包 Windows `0.14.559`，下载 170.33 MB；不用运行安装器；本地与云 search/image/media 拆开 |
| [ONLYOFFICE DocumentBuilder](https://api.onlyoffice.com/docs/document-builder/get-started/overview/) | 独立本地 Office 内容/版式引擎，原生对象及 PDF | 当前公开 wheel 未授权会加水印；不能忽略 `license is invalid`；AGPL/额外条款/商业授权需核 | `10.0.0.170` wheel 86.88 MB，运行树约 191.10 MB；不同于 557 MB 的 DocumentServer |
| [LibreOffice UNO / Kit](https://api.libreoffice.org/) | 多格式读取/排版/转换、字段与公式计算 | Word/Excel 兼容不是完全相同；完整 UNO 能力不能算入裁剪 Kit 已有接口 | 当前 Kit `0.2.4` 已随包，原生树约 199 MB；本轮沿用实际产品链 |
| [Word COM](https://learn.microsoft.com/en-us/office/vba/api/word.document.exportasfixedformat) / 原生 Office | 已授权机器上的目标应用编辑/导出参照 | Windows、安装/激活、交互会话、模态窗口/挂起；微软不支持无人值守服务自动化 | 可选适配器，不做 Windows/Linux 共用离线基线；本轮未动用户 Office |
| [Aspose.Words](https://docs.aspose.com/words/net/product-overview/) / [Prince](https://www.princexml.com/) | 完整本地文档 DOM/分页，或专业 PDF 分页/表单等高能力路径 | 商业/OEM 授权，试用水印/限制；厂商高保真宣传仍须实测 | 保留正式候选，不在无许可时拿水印稿参与合格排名 |
| [Typst](https://typst.app/docs/) / TeX | PDF 专业排版、数学/脚注/交叉引用/长表 | PDF 精美不等于原生 DOCX；包、字体需预取 | Typst `0.15.1` 下载 22.46 MB、展开 52.53 MB；本轮不用在线包。TeX/Tectonic 需另算缓存闭包 |
| [Electron printToPDF](https://www.electronjs.org/docs/latest/api/web-contents#contentsprinttopdfoptions) / [WeasyPrint](https://doc.courtbouillon.org/weasyprint/stable/api_reference.html) | HTML/CSS、SVG、图表到 PDF；后者支持更多 Paged Media 场景 | 浏览器与专业分页 CSS 支持不同；PDF/UA 声明需验证；不是 Office 原稿编辑 | Cogent 已带 Electron，不能重复算一份浏览器增量。本轮打印 helper 禁网页 JS 和外部资源；WeasyPrint 原生闭包另测 |

上述大小分别是下载包、展开树或本地既有组件，**不能相加当成产品净增量**；源码、字体、DLL、第三方许可和 Windows/Linux 双平台闭包需在选型后核验。允许体积增加意味着可以选择更强引擎，不意味着把所有候选都装入默认包。

### 5.1 PPTX 与 XLSX 的特殊问题

- [PptxGenJS](https://gitbrent.github.io/PptxGenJS/) / [python-pptx](https://python-pptx.readthedocs.io/en/latest/) 能写可编辑文本、形状、表格和图表；它们不自动解决设计与实际字体换行。原生图表要验系列和嵌入数据，不只看一张图。
- [Marp](https://github.com/marp-team/marp-cli) 默认 PPTX 是整页图片，editable 是实验路线且有 notes/保真限制。当前 [Slidev](https://sli.dev/guide/exporting) 有 `pptx-editable`，当前 [PPTAgent](https://github.com/icip-cas/PPTAgent) 也已有 HTML→可编辑 PPTX，不能笼统说 HTML 只能导出图片；复杂 CSS/SVG/canvas/字体仍会局部栅格化或整页回退。该路线进入后续可编辑覆盖率评估，不凭“能导出”取代验证。
- [ExcelJS](https://github.com/exceljs/exceljs)、[openpyxl](https://openpyxl.readthedocs.io/)、[XlsxWriter](https://xlsxwriter.readthedocs.io/) 都不计算公式。`fullCalcOnLoad` 不是已有缓存；填入正确静态缓存也不证明改输入后能重算。XlsxWriter 不能编辑原稿，openpyxl 也明确警告某些未支持 shapes 会丢失。新建、重算、原稿保留必须分别验。

### 5.2 读取、OCR、转换与保真

| 输入与目标 | 合理默认方向 | 不能承诺 |
| --- | --- | --- |
| 文字 PDF / Office→供理解文本 | 原生读取、位置/页锚点、必要时 [MarkItDown](https://github.com/microsoft/markitdown) | Markdown 不是保真展示，也不能替代实际渲染 |
| 扫描/复杂布局 PDF→文字/表格 | 本地 [Docling](https://docling-project.github.io/docling/)、[PaddleOCR](https://www.paddleocr.ai/) 等，固定模型/字体与来源框 | OCR 置信度不是数字准确性；必须抽样/复核金额、阅读顺序、跨页表 |
| Office→PDF | 匹配内容模型的真实排版核、最终页码/字体/链接校验 | 所有引擎与 Word/Excel 完全一致 |
| PDF→可编辑 DOCX | 明确“语义重建”或“视觉重排”目标后选择本地转换/重建 | 从扫描像素恢复不存在的原始修订、内容控件、原生图表或源样式 |
| Markdown/HTML→Office | Pandoc/native OOXML 或可编辑 HTML 转换，检查降级 | 任意 CSS/交互/复杂对象无损变为 Office |

[MinerU](https://github.com/opendatalab/MinerU) 当前许可是 Apache-2.0 加额外条件，不能简化成纯 Apache；模型/遥测/商业规模条件另核。[pdf2docx](https://github.com/ArtifexSoftware/pdf2docx) 的包装许可也不消除 PyMuPDF 的 AGPL/商业边界。Docling 等需预取模型，轻量入口 wheel 大小不代表 OCR 安装闭包。本轮调研了提取器，尚未拿扫描件做其准确率排名。

### 5.3 桌面端私有引擎实读：WorkBuddy 与豆包（2026-12-09）

范围：本机 Windows x64 安装，只读解包与静态字符串/源码阅读；**未启动产品、未调用其工具、未出产物**，因此以下只作为架构与依赖证据，不是质量或速度排名。

**实读事实**

- WorkBuddy 5.8.3 的 `editor_sdk` 是 209 MB MSVC C++ 原生进程，由 `@tencent/tencent-docs-ai-engine` 启动，默认 `:39099`；单端口同时提供 `POST /mcp`（doc 68 / sheet 60 / slide 83 工具）、`/static/{doc,sheet,slide,pdf}/pc.html` 编辑器前端、`/localapi/editor/{status,save,close,open}` 文件池与 `/health`。二进制含 `docs::tencent::ooxml` 符号、OOXML 模型与内嵌字体；`save_file` 明说内核只写 OOXML，对真实 OLE 97-2003 `.doc/.xls` 拒绝保存。安装时从腾讯私有镜像的 `docx-online/tools/latest/editor` 下载，平台清单含 Windows/Linux/macOS/鸿蒙。
- WorkBuddy 的 `@tencent/slidep` 6.6.1（约 50 MB Node bundle，装在用户 binaries 目录）负责 PPT 的 DSL 编译：`start/stop/upsert-dsl/validate/lint/screenshot/export-images/template search/script`；后端固定 `TENCENT_DOCS_LOCAL_MCP`（默认 `:39099`，即 editor_sdk）。本地布局用 yoga-wasm、栅格化用 skia-canvas；包内含 OpenAI 兼容视觉调用路径与 `visual-vlm` 错误类型，`lint --visual` 失败时降级为 `visual-unavailable`。
- 依赖矩阵：DOCX 美化 = `create_doc`→`doc_insert_html_content`→`save_file`；PPT 全链 = slidep→editor_sdk；本地编辑 = 68/60/83 工具；既有 XLSX 的 SpreadsheetApp 运行时默认也代理到 editor_sdk；只有「新建 XLSX」用 openpyxl + 三层重算，不依赖该引擎。
- `present_files` 在 WorkBuddy 主进程，不在 editor_sdk；它触发前端 `/api/open`，与后台 `open_file` 的池实例是两套身份，孤儿实例问题由此而来。
- 豆包 2.38.20 内置 `doubao-office`：119 MB `doubao_office.pak`（Lark office web bundle，清单 12,055 项、226 个字体、CanvasKit 0.41.1 与 `ai-editor-sdk.js`，模块路径含 `lark/ccm/office/{docx,sheet}`、`module/ee/slide`、`module/ee/bear_web/sheet`）、52 MB `lark_export.dll`（导出 `LarkDocToDocx` / `LarkSheetToXlsx` / `LarkSlideToPptx` / `CsvToFile` / `TTOfficeExportPdf`，含 Skia PDF 与公式表模型）、`office-runtime-worker`（Go `editor-server.exe` + 5.9 MB Slide 渲染器）。版本表 `office_word 1.0.0.2544 / sheet 1.0.0.1494 / slide 1.0.0.966 / ttoffice 0.15.4`，清单支持 `.docx/.doc/.xlsx/.csv/.pptx`。
- 豆包运行时以 `executeTool`（suites `docs/sheets/slides`）暴露文档操作，并用本地副本 + `ai.patch_received` 的补丁/修订校验处理模型修改；同样没有统一 JSON IR。

**推断（未运行验证）**

- WorkBuddy 的 HTML→DOCX 成立，是因为编辑器内核原生解析 HTML 再写 OOXML；Cogent 用 LibreOffice 粘贴 HTML 不能等价复刻，这与 25 次实测中 HTML 路线落后一致。
- 豆包是「本地 Lark 编辑器 + 云端模型/工具调用」，不是纯云预览；导出与 PDF 渲染仍依赖私有 `lark_export.dll`。

**边界**

- 两家都未做运行期验证；豆包只覆盖 Windows x64。两套引擎均闭源，未发现可再分发的开源许可（WorkBuddy 外层 wrapper 的 MIT 不覆盖二进制），不能复用。
- 该证据加强「每格式原生 IR + 专用校验/导出」的判断；不能据此宣称任一产品优于本轮基线，也不改变当前离线与授权约束。

## 6. 公开基准能说明什么

- [OfficeBench](https://github.com/zlwang-cs/OfficeBench) 评估跨应用办公工作流；[OSWorld](https://os-world.github.io/) / [WorkArena](https://github.com/ServiceNow/WorkArena) 主要测应用操作，不能将榜单直接变成离线文件引擎的选择结论。
- DocBench 测 PDF 阅读问答，不等同于文档生成与排版。
- [SpreadsheetBench](https://github.com/RUCKBReasoning/SpreadsheetBench) 当前 checker 的字体/填充比较被注释；值通过不证明格式通过。
- SheetCopilot 原论文公开单次任务成功率约 44.3%，本轮没有找到“91.8%”的一手依据。PPTAgent 的 2025 论文版本和当前 main 执行路线不同，不能混用成一个实测系统。

因此本轮登记自己的验收合同：内容/数字、原生结构、实际页面、限定修改保留四类检查独立，失败样本保留；先做鉴别实验，不用几个合成报告代表所有办公任务。

## 7. 本机实验登记

### 7.1 已准备与非模型烟测

- 下载摘要核验、版本和体积留 `tools.json`；Pandoc/Typst 解包，不写系统安装区。GenOffice 仅作归档解包，不执行安装器。
- `thin_docx.py` 是通用可组合原型，直接返回 python-docx 原生对象；本轮没有把财务答案、业务场景或模型识别写入助手。
- `source.json` 是合成中英季度数据。预算合计 266,000.00、实际 259,560.00、差异 −6,440.00；交付 120、事件 9。模型收到的输入移除了 `expected`，这些答案只供独立核验。
- 四个 DOCX 路线同输入同交付：现有技能/原生库、精简技能/薄助手、Pandoc/reference-doc、docxtpl/模板。PDF 三路线同内容：ReportLab、Typst、HTML/Electron。定点改稿另比较，不能用新稿成功代替原稿保真。
- 模板由研究准备阶段创建，可循环 rows/sections/risks；它的准备成本单列，不能将“已有模板”的任务时间当作首次无模板自由创作时间。
- DocumentBuilder `CreateFile/SaveFile` 成功且中文可见，随包 Noto 字体显式配置也成功；**DOCX header 与 PDF 实际页面均有 `Unregistered Version` 水印**。普通文本提取会漏该水印。当前二进制不能参与无水印合格速度排名；这是许可分支未满足，不是证明其排版质量低。未申请或伪造授权，未删除水印。
- HTML/Electron helper 与薄助手极小样例已运行；这只证明入口可用，不证明复杂任务胜出。

### 7.2 真产品运行合同

`run-bench.mjs` 启动构建后的真实 Electron main/preload/renderer/Host，经 preload IPC 创建受管会话并提交；不是直接绕过产品调模型 API。仅复制所选 provider 的密文与独立加密状态以供同用户 safeStorage 解密，结束清除本次凭据/Local State；不改原用户资料。

模型双键固定为用户当前 magpie `custom/p-c6742a2c` / `workbuddy/deepseek-v4.1-flash`，档位 `max`，图像输入可用；每回合记录实际 `run.configured`。不同路线串行，独立会话与工作区；完整保留 prompt、路线 skill、inspect 摘要、工具结果、模型回答、源文件、输出摘要、超时/失败。

单场景统一 10 分钟模型回合期限，启动及收尾另记。新路线短技能通过隔离用户技能加载，不改生产插件；技能本身及助手可读性属于路线变量。当前轮是远端模型＋本地引擎，不是物理断网整机验收；生产离线发行仍需在禁网的新环境检查首次运行、所有字体/包/模型缓存和遥测。

### 7.3 独立验收与实测结果

`check-documents.py` 独立读取 DOCX/XML/PDF，检查段落、金额/总计、原生结构、页尺寸、越界字形及定点修改部件差异；PDFium 渲染全部页。早期全文/同行匹配漏报已修：DOCX 采用表头映射、完整有符号 Decimal 和逐 cell 对应，风险绑定同一行或编号块，并用换列、错符号、换负责人等负例验证。PDF 文本位置关联和实际读图仍独立复核；机器通过不等于完整语义或视觉通过。失败样本不会人工修补后冒充原回合成功；合格排名以独立复核及实际路线为准。

### 7.4 当前已经成立的反例

1. **现有路线并非只能产出差文档**：首个 DOCX 基线约 301.3 秒、47 模型轮、49 工具调用，产物三页；独立逐行核验预算/差异/说明、指标/总计、全部风险字段和六段正文通过，实际查看全部页无阻塞缺陷。该短报告可交付，但不代表复杂论文或原稿编辑已通过。
2. **精简技能不是充分条件**：首个短技能/可选薄助手样本达到 600 秒期限，原始会话复算 69 模型轮、70 工具调用、11 次 `office_render`，仍未交付终态（到期前 inspect 快照曾只含 66 轮/65 次，已以完整会话纠正）。留下的三页产物经独立内容/结构/视觉复核通过，但超时计失败；生成源码没有调用 `thin_docx`。因此只能说“提供可选助手与短说明”没有在此样本中奏效，不能据此宣布实际组件流水线无效。
3. **不能把 `api.request→api.stream` 摘要间隔当纯模型计算时间**：本产品在工具执行后才提交该回合聚合的 stream/turn 摘要，区间包含工具执行。时长归因分别记工具区间并集和其余墙钟，后者仍含网络、生成、调度与等待，不能强行分配给某模型或缓存。
4. **诊断采集错误不能掩盖终态**：首批驱动回合结束后读取早期 inspect detail 遭滚动淘汰。`run.completed`、完整摘要、聊天与产物已先保存；独立验收用真实终态，采证错误单列。后续驱动已逐项容忍缺失详情。

### 7.5 本轮真实结果

以下均为单次样本，不给稳定排名；startup 约 1.8–2.1 秒另计，下载/模板准备不计入回合。模型轮次取结束后的原始会话转录，不用可能尚未收齐的 inspect 快照。内容/字段关联由独立 QA，最终各页实际读图后才标通过。

| 任务 / 路线 | 回合耗时 | 模型轮 / 工具数 | 最终页数 | 已确认结果 |
| --- | ---: | ---: | ---: | --- |
| DOCX，现有技能 / docx-js | 301.292s | 47 / 49 | 3 | 正常完成；独立产物验收通过 |
| DOCX，现有技能 / 仅必要输入复测 | 320.261s | 40 / 45 | 3 | 正常完成；独立全部字段/逐格/全部页验收通过，输入干扰已移除 |
| DOCX，短技能 / 原生 Python，可选助手未使用 | 600.030s | 69 / 70 | 3 | 超时未交付；留下的成品经独立检查通过，仍计运行失败 |
| DOCX，Pandoc / reference-doc＋原生后处理 | 438.615s | 44 / 48 | 3 | 正常完成；独立产物验收通过 |
| DOCX，docxtpl / 现成模板＋原生补充 | 401.538s | 39 / 39 | 2 | 正常完成；独立产物验收通过；预制模板品牌与布局成本外置，不称从零优势 |
| DOCX，部分薄组件＋集中终审研究原型 | 436.124s | 68 / 69 | 3 | 正常完成，独立内容/全部页验收通过；实际用 new_document/save、表格仍自写；7 次终审冷重建，不认领提速 |
| DOCX，声明式 blocks＋原生局部后处理 | 375.841s | 59 / 63 | 2 | 156 项独立检查及全部页视觉通过；实际执行块编译器、原型未改，无整稿 fallback，仍未比现有基线更快 |
| DOCX，GenOffice 技能引导，实际原生生成 fallback | 448.068s | 53 / 57 | 3 | 132 项独立检查及三页视觉通过；**未调用 create/apply，不作为 GenOffice 生成器性能样本**，其实际能力用于读取/检查 |
| DOCX，明确实际 GenOffice create＋原生局部排版 | 350.615s | 44 / 47 | 2 | 147 项独立检查和全部页视觉通过，真实 create/apply 后局部后处理，无整稿重建；本次未比原生基线快 |
| DOCX，Windows Kit / HTML 导入＋原生后处理 | 599.579s | 54 / 56 | 2 | 达统一 10 分钟期限中止，未完成交付；留存成品 146 项独立检查及全部页视觉通过，仍不计最快合格 |
| PDF，ReportLab | 475.847s | 43 / 42 | 2 | 正常完成；独立逐格、正文、全部页验收通过 |
| PDF，Typst | 315.239s | 34 / 33 | 2 | 正常完成；独立逐格、正文、全部页验收通过 |
| PDF，HTML / Electron | 549.254s | 47 / 46 | 2 | 正常完成；独立逐格/风险块、正文与全部页验收通过 |
| DOCX，原生包级定点修改 | 82.452s | 24 / 29 | 1 | 正常完成；独立两目标变化、格式/未目标部件保留及实际页面验收通过 |
| DOCX，GenOffice apply 后原 ZIP fallback 定点修改 | 96.507s | 28 / 36 | 1 | 最终产物 13 项检查及视觉通过；direct apply 成功但被覆盖，路线不符合，不算 GenOffice 直接无损成绩 |
| PPTX，原生 python-pptx | 222.881s | 28 / 28 | 4 | 159 项独立结构/数据/备注检查与全部页实际视觉通过，实际路线符合 |
| PPTX，GenOffice 声明式 spec＋Cogent 排版 | 156.619s | 22 / 24 | 4 | 159 项独立检查与全部页实际视觉通过，确实调用 create，无原生重建 fallback；单次观察更快 |
| XLSX，原生生成＋真实 Calc 重算 | 223.928s | 34 / 35 | 3 | 170 项独立检查、全部页视觉通过；预算/月度变输入重算均过，公式和图表保留 |
| XLSX，GenOffice 结构操作＋Cogent 排版/重算 | 186.778s | 30 / 32 | 3 | 171 项独立检查、全部页视觉和两项变输入重算通过，实际 create/apply 无整稿 fallback |
| DOCX，复杂原稿原生窄补丁 | 125.606s | 28 / 31 | 1 | 独立结构/格式及实际页面通过，22 个非目标部件字节保持，未整稿重建 |
| DOCX，复杂 GenOffice apply 后原 ZIP fallback | 152.713s | 29 / 39 | 1 | 最终保持性通过；直接 apply 丢失目标跨 run 斜体/加粗，最终被原 ZIP 窄补丁覆盖，路线不符合 |

首批目录统一投递了其他任务的模板/助手，baseline/短技能确实额外检查过它们，但没有以这些模板作为输出基底。故不将本表当严格单因素实验；第二批修正为仅必要输入，并补清洁基线。模型响应/工具时间与返工证据见 `trace-analysis.md/json`，输入/模型/工具链摘要见 `environment.json` 与各回合记录。

集中终审原型实际使用的边界见 `pipeline-case-review.md`：builder 约 524 行，另自写约 139 行 verifier；并未按默认使用通用 table。7 次 `finalize_document` 对应 7 个不同摘要的 DOCX，每次都是冷构建，所以缓存没有带来端到端收益。标题字体/文本提取的真实问题与后期语言属性、未使用 Courier 样式等非阻塞改动分别记录。此次只能支持“批量工具可运行、产物合格，但自由脚本和改稿循环仍未被解决”，不能宣称统一终审已证明提速，也不能由该部分组件使用情况否定所有声明式路线。

字体也是实际路线差异：清洁基线使用 SimSun/SimHei/Times New Roman，部分新路线使用随包 Noto；本轮用户交付要求没有指定统一字体。因此能对比同等内容和可读性交付，不能称字体严格相同的消融实验。系统字体的可用性、授权与 Linux 替代分页仍未验证。`baseline-comparability.md` 保存该限制；最终发行应显式绑定字体包与真实 fallback，而不是复制本机专有字体。

**实际路线必须核轨迹**：GenOffice 技能样本的隔离 audit 仅出现 guide、read、check；最终约 18KB 的生成脚本调用原生 `Document()`，没有 create/apply。此样本记录 route_conformance=false，而不是因名字直接给 GenOffice 记成功。后续仅补一项明确要求实际 create、允许局部原生版式后处理的预登记样本，保留失败和本次偏离，不择优删除。

PPTX 两条实际路线均通过可编辑性门槛：原生表格、每页备注、图表及嵌入工作簿数据保留，独立查看全部 8 页图；GenOffice 实际创建两次成功，另一次因目标存在明确失败，失败也保留。该小样本 `156.619s` 对 `222.881s` 不能推出普遍最优；两份图表实际渲染还使用 Calibri/Calibri-Bold，主体为 Noto，干净系统字体闭包与 Linux 版式仍未验收。

声明式 blocks 样本使用了 6 次真实编译入口及 4 次终审，并另有约 6KB 的 spec 组织脚本、约 7KB 的原生后处理。它说明可复用的声明式/原生组合可保持这份短报告质量，但并非“一次传 JSON 就自动结束”。一个 shell 将中间后处理异常掩盖为总体退出 0，模型随后修复；这类失败传播与最终后置条件必须纳入通用执行合同，不能只统计命令退出码。

实验中断和服务故障分账：一份 XLSX 原生样本在约 69 秒时因父任务中断终止，标为 external_interruption；后续完整重跑另列。复杂 GenOffice 编辑、明确 create 与 Kit/HTML 三份回合遭 WorkBuddy `ECONNRESET / 502`，没有交付；原失败保留，各补一次同配置实验。不能将这几份算作对应文档引擎的质量失败，亦不能从统计中静默删除。所有实际 `run.configured` 的 `max` 档位与 provider/model 双键另由 `run-config-audit.json` 核对。

XLSX 独立动态复核对两份真实成品分别修改副本的预算输入和月度交付输入，共四次调用真实 Calc；预算汇总/差异正确变化、月度总计与图表缓存 `32→33`，16 条公式和其他输入保持，原件摘要不变。每次约 2.4–2.7 秒只是重算阶段，不是完整 Agent 耗时。两条最终路径共用 Calc，不能将计算正确性全归给 GenOffice；其图表使用系统 Calibri，native PDF 仅 Noto，仍需新系统禁网及平台字体验收。

明确 create 补测确实有一次真实创建、5 次 apply，并用原生 API 打开生成稿局部排版，没有空 Document 整稿替换；实际 PDF 字体为 Arial/Microsoft YaHei，不能称随包 Noto 闭包已过。复杂改稿的 direct apply 虽返回 2/2 成功，却合并了目标 run：姓名部分斜体、金额后段加粗丢失。最终模型从原始 ZIP 窄补丁重做，成品与原生路线摘要相同；故保留最终质量通过和 route_conformance=false。bookmark/core 的合法重编号/元数据变化不单独叫损坏，但目标格式真实丢失是本任务阻塞缺陷。证据在原始工具 XML diff 与 `complex-independent-review.md`，不以 exit0 掩盖。

Kit/HTML 最后样本实际 4 次导入、6 次终审，未把成品从空 Document 重建，属于符合的组合路线。但模型看完一版后又改稿，最新终审虽生成了绑定最终摘要的页图，模型未读取最新页就超时；更早的 Kit report 甚至仍指向三页中间稿。最终两页由本轮独立复核确认质量，通过不反向改变原回合未完成交付的事实。这进一步要求“实际看过的页图”和发布文件版本一致，而非只凭任意同名报告或生成过图片。

## 8. 与当前参照源码的具体对照

本轮实读，不将“对标某产品”当作端到端验收：

- pi `b4afdddf44e059c67ccf5097e5317d913521b470`：`packages/coding-agent/src/core/skills.ts:355–380` 只负责技能摘要/路径与按需正文加载。技能机制不负责 Office 排版、组件正确性或 QA 收敛；不能用 pi 的渐进披露证明技能内容足够高效。
- deepseek-harness `841f76d3c51966375ebed9b25512ebce4ac02079`：`docs/subsystems/office-kit.zh.md:5–44` 明确共享引擎、有界准入、按内容身份复用输出和来源 generation；`python/sdk/src/deepseek_harness/office.py:206–218` 明确重算不验证业务逻辑或 Excel 保真。可借鉴引擎与消费者分离、版本化证据复用，不能把裁剪接口当完整 UNO。
- ZCode `a4b4445141eb7d3b3e99eada9292775383bfc44e`：`apps/zcode-cli/packages/documents-plugin/skills/docx/SKILL.md:125–196` 有手工检查和脚本业务规则，`postcheck.py` 被要求修所有错误。对标其规则不等于覆盖了本地字体/版式引擎组合，也不证明模型会停止非阻塞返工；需要把通用检查与真实产物关联，再实测收敛。

这些参照提供的是机制和边界证据，不是本轮各候选的效果排名。上述仓库只读，未改参照实现。

## 9. 由证据约束的目标架构候选

本节是研究后收敛的设计方向，具体默认引擎仍需等待本轮对照。它不要求先建一个覆盖全部 Office 的新语言，也不把能力锁死在少数报告组件内。

### 9.1 统一的是任务、版本与质量合同

1. **任务合同**记录新建/模板/局部编辑/读取/转换、输入版本、目标格式、必须原生可编辑的对象、字体/纸张/模板及输出要求。按文件能力路由，不按模型名、供应商或业务名称写特判。质量要求来自用户和格式，不由速度预算降低。
2. **文档版本与证据**以源文件摘要、对象定位和内容来源为基础。可用段落/表格/单元格/页锚点交换内容，但不强制把修订、控件、宏、嵌入对象等塞进一个有损公共 AST。原始包与未知部件由原生适配器保留。
3. **作者接口**同时支持通用组件、模板填充、结构 ops、Pandoc 内容路径与原生 SDK。组件覆盖常见易错细节；复杂需求可直接调用原生 API/包级编辑，逃逸后仍经过同一验收合同。没有合适模板时不把一次性造模板成本隐藏起来。
4. **版式/计算引擎适配器**声明真实能力、版本、字体、格式、外部资源与失败范围。新稿生成、原稿保留、分页、公式计算是不同能力；某项缺失应报不可满足或显式切换经验证路径，不静默图片化、删内容或把缺缓存当正确。
5. **终审与发布**读取不可变候选快照，一次组织结构/字段/数字检查、实际分页或计算、全页图与视觉核验。机器结果含“通过/失败/不可判定/检查器失败”，视觉结果单列；发布的 DOCX/PDF/页图必须绑定同一版本。最后再改符号或转换也会使相关旧证据失效。

研究原型 `finalize_document.py` 只验证第 5 项的一小部分：通用 manifest 接受完整文字与按列数字表行，返回结构摘要、PDF/PNG 与摘要；它不读取本研究的 `source.json` 或私有答案，没有业务/模型分支，不能自动刷新目录，也不替代语义推理或视觉识别。完整生产候选/发布事务、权限和生命周期仍按原重构方案合同另实施。

### 9.2 格式分流，不压低上限

| 工作目标 | 默认方向候选 | 保留的高能力路径 |
| --- | --- | --- |
| 新建可编辑 DOCX | 通用组件或结构工具＋原生 OOXML＋真实分页核；已有模板优先尊重模板 | 原生图表/数学/脚注/修订/内容控件/复杂节与未知 XML；必要时完整本地 Office 或合适商业引擎 |
| 既有 DOCX 局部修改 | 稳定定位＋窄 patch，优先不重新序列化未知内容 | 目标超出结构工具时包级 OOXML / 完整引擎，验证非目标语义；仅合法元数据变化不等同内容损坏 |
| PDF 为最终目标 | 比较 Typst、HTML/Electron、ReportLab；出版要求再选专业 Paged Media/TeX | 数学、脚注、交叉引用、表单、嵌入字体、标准验证；不强迫经 PDF 再回 DOCX |
| 可编辑 PPTX | 原生文本/形状/表格/图表＋可验证布局组件；比较结构 spec 与 SDK | HTML 可编辑导出作为补充，必须报告局部/整页栅格回退、notes、图表数据与字体；不默认整页图片 |
| XLSX | 原生表/公式/图表生成＋真正计算引擎＋独立数值校验 | 动态数组/高级函数、外链/透视/宏与未知形状按能力选择完整引擎，改输入后再重算；不靠写静态答案缓存冒充计算 |
| 扫描/复杂文档输入 | 位置化提取、可选离线 OCR 模型包、原页可回看 | 数值/表格独立复核；抽取器不背书最终排版，不承诺恢复源文件不存在的编辑语义 |

### 9.3 快来自减少重复工作，而不是减少必要验收

- 同一快照、引擎/字体/选项下复用转换与页图；源文件、依赖身份、选项或缓存产物摘要改变即失效。不能仅凭路径、mtime 或“上一轮已看过”复用。
- 工具集中返回结构化问题、原生摘要、页身份和图像入口，减少模型手写临时验收器及反复裁图找页。实际缺字/溢出/错数必须修；自然换行、正常续表、合理留白、未要求配色或元数据不单独重启生成。
- 渐进加载短路由和被调用 API/schema，稳定助手一次维护；记录模型实际是否使用助手，不能拿提供过一个文件当组件已执行。
- 读取保留来源位置与可回看原页；生成图与参考证据的生命周期不同。不要为了压 token 删除尚未验收页、参考图或未知来源图；图片治理与引擎选型分开验收。
- 记录首份有效产物、实际失败、首次质量合格、后续返工和最终交付；上下文、API 等待、工具墙时采用不重叠口径。单纯缩文档或换库后的一次总耗时不能自动归因到缓存或推理。

### 9.4 离线交付与依赖治理

基础能力包必须带齐所需本地运行时、原生引擎、字体、格式模块和校验器。OCR/出版等可按能力做版本化包，但“可选”应能预装并断网使用，不能首次处理文档时偷偷取网络依赖。固定摘要、许可/源码映射、平台 DLL 闭包、字体授权和升级/回退；文档运行时禁止未经声明的外部资源。

模型接口保留远端与本地后端；本次远端 WorkBuddy 对照只测文档引擎路线，不能承诺替换为任意本地模型后能力/速度完全相同。全链离线验收需另外选择可在目标硬件运行的文本/视觉模型，禁网测首次运行及依赖缓存；这不影响将文档处理链设计为完全本地。

生产推进应先固化本轮有收益的通用合同和少量适配器，保留原生通路，再按真实样本扩展。不整包复制某家技能，不因新增一个引擎就删除已有高级能力；在证据不足的格式上保留旧路径并明确待验证。

### 9.5 现有 Kit 能力补核

本轮实读已安装 `@deepseek-ai/libreoffice-kit@0.2.4` 的 `editor.d.ts/editor-types.d.ts/editor.js`，并做无可见界面的真实编辑烟测，见 `current-kit-editing.md`：

- 已有 `openDocument → dispatch/input → exportSnapshot → close`，可向现成 DOCX 粘贴 HTML 得到原生段落/表格，XLSX 单格输入与公式缓存更新也成功。不能笼统称现有 Kit 只会预览。
- 公开接口是固定命令白名单、输入事件、选择/几何与快照；没有 GenOffice 式 block tree/稳定结构 ID/批量 CRUD 或完整 UNO 任意调用。未在白名单的 InsertTable 实测拒绝，多格 TSV 粘贴触发未带的 `textimportcsv.ui` 错误，失败/close 记录保留。
- **当前 Linux `openDocument` 明确不支持编辑**，只有转换/渲染；Windows 可用性不能直接算跨平台生产通路。
- 极小 HTML 导入中，head/style 的部分 CSS 丢失，inline 样式与 HTML 表格属性的受测子集可用；后者约 5.94 秒得到原生 DOCX/PDF/全部页图，已看一页。它不是完整浏览器 CSS 保真，也不是实际模型端到端性能证据。对应通用 helper 与待跑 case 留研究目录，不改产品接口。

### 9.6 转换往返的实际损失

对含修订、批注、SDT、书签、脚注、图片、未知扩展、自定义 XML/属性和页眉页脚的原稿，实际运行 Pandoc `3.14` DOCX→Markdown→DOCX，原稿摘要保持。完整命令/exit/字段对照在 `conversion-probe/conversion-evidence.md/json`：

- 默认参数两步均约 0.1 秒成功；正文、数字、原生表、PNG 内容和原生脚注仍在，但标题与修订/批注等受 reader/writer 默认选项影响，不能从 exit0 推原稿保持。
- 另测 `-s --track-changes=all`，标题、原生插入/删除/批注及作者/时间/文字可保留；仍丢失原 SDT、KeepAnchor、自定义 XML/属性、未知 AlternateContent/Fallback、页眉页脚。并非将所有差异都判坏，脚注/媒体合法改名未当成内容损失。
- 结论仅支持语义转换适用、严格保真改稿不适用；不能因简单正文往返通过就拿 AST 重建任意原稿。
- 当前 `cogent-office capabilities` 实际只声明已接入的有限转换边；本轮对 PDF→DOCX 仅尝试一次，约 1.26 秒明确 `Unsupported conversion`、无输出。没有以超时或外网问题代替实际错误，也不将上游完整 LibreOffice 宣传算成本产品已支持该方向。

PDF→可编辑稿仍须增加并实测合适的本地重建/转换适配器；离线包可增加依赖，但不能把该缺口写成目前已经解决。

## 10. 推荐落地路径与放行次序

**推荐按格式和编辑意图组合原生工具、少量结构适配器与同版本验收；不整体替换成一个万能编译器，也不以压缩技能为主要架构改造。** 这是目前证据支持的工程选择，速度收益仍应按每个生产节点验证，不能由研究小样本承诺普遍最优。

| 能力 | 首期选择 | 保留/新增范围与放行条件 |
| --- | --- | --- |
| DOCX 自由新建 | 保留已经合格的原生 OOXML 路径；常见易错的表宽/字体/节/页脚成为实际可调用 API | blocks 是可选新建接口，不能强迫全部需求塞入小 schema；模板用于已有用户模板。原生数学、脚注、目录、图表、修订等通路不删。短技能/统一终审没有实测速度优势，不能按“已提速”上线 |
| 既有 Office 局部编辑 | 对象定位/版本验证后的窄补丁，能少写的部件就少写 | 复杂 DOCX 已有跨 run、未知元素与保护结构样本通过；完整引擎规范化需按语义另判，字节合同不能无条件套所有保存操作。批量结构工具可增适配器，但不能静默吞控件/修订 |
| PDF 定稿 | 增加 Typst 本地排版能力作为 PDF 优先候选，保留 HTML/Electron 与 ReportLab | 本次 Typst 样本质量过且较另外两路快，单次不足固定速度承诺；所有字体/包预装。浏览器图表/设计与专业分页按实际需要分路，不经 PDF 逆转成唯一 DOCX 路径 |
| 原生 PPTX | 保留原生 SDK，试点引入 GenOffice 式声明式 spec/结构操作适配层 | 两路线在同任务通过可编辑数据/notes/全页质量，spec 样本观察更快；首发只接验过的能力，复杂效果/HTML 导出有显式栅格降级报告。先解决图表默认 Calibri 与双平台闭包，不直接复制整个 GenOffice App |
| XLSX | 原生工作簿/图表＋真实 Calc 重算；结构操作入口作为可选前端 | 保留公式而非静态答案；独立输入变更探针、数值与图表缓存核验。复杂函数/动态数组/外链/透视/宏按能力矩阵决定完整引擎路径，未验函数不宣称 Excel 等价 |
| 转换/OCR/完整排版核 | 作为可预装离线能力包补齐 | PDF→可编辑稿当前有明确缺口；OCR 模型要固定并预取，仍需扫描/多栏/表格准确率验收。DocumentBuilder/Aspose/Prince 等先解决有效授权与版本闭包，再作无水印高能力对照；不排除新增依赖来提高上限 |

### 10.1 先治理已被证据证明的问题

首个生产批次应做输入/候选/最终稿的版本与来源绑定、稳定页身份、格式能力声明、统一阻塞问题合同、失败传播及同稿证据复用。将工具检查器出错与文档缺陷分开；正常折行、续表、合理留白和未要求的元数据不自动启动重建。复用的前提是原稿、引擎、字体、选项和输出摘要一致，不能靠“上一轮看过”。

生成接口只承担通用原语：段落、表格、节、图片、公式、对象定位和补丁。测试数据、固定 sheet/金额 oracle 留在验收夹具，任何供应商、模型、合同/报销业务名都不进入产品路由。Agent 可以使用原生 API 补高级能力，最终仍经过同一质量与版本合同。

这批治理是为减少已证实的误报、重复布局实现和验收失配；目前没有因果实验能给它一个可靠提速百分比。每个节点先按原质量要求在真实产品复测，通过后再扩，不能用固定轮数或时间强行宣告成功。

### 10.2 质量上限与离线发布门槛

保留原生入口只保证架构没有主动封死能力，**不表示高级能力已经全部验收**。首发迁移矩阵须分别列脚注/数学/原生图表/目录与分节页码、修订/批注/控件/未知部件、公式/缓存/打印、PDF表单与转换，标明已验、候选、未测或不支持。未覆盖能力保留原路径，不能删除、静默图片化、删内容或无限缩字来“适配”。

离线验收必须在无现有缓存的新系统禁网运行，固定 Windows/Linux 原生依赖、字体、脚本、模型和 OCR/模板包，检查第一次任务、外部资源和遥测。现有 Kit 的 Windows 编辑入口不能算 Linux 已有能力；本机系统字体也不能打包复制后就算授权。用户允许增加体积，因此需要更强的本地引擎时应增加合适依赖，而不是为了包小降低质量。

本轮测试模型仍联网；本地文本/视觉模型在目标硬件上的完整断网、Word/WPS/Excel/PowerPoint 实际编辑兼容、Linux 视觉、OCR准确率、专业出版/表单/高级公式，以及商业授权引擎的无水印分支均未完成。本研究提供选型与原型证据，不宣称发行重构已经完成。

## 11. 最终证据与验证口径

本轮共 **25 次真实 Cogent 回合尝试**：19 次正常完成，其中 3 次最终交付偏离名义路线；另有 2 次超时、3 次供应商连接失败、1 次父任务外部中断。正常完成且产物质量通过、路线未偏离的比较样本为 16 次。失败与后备路径没有删除，也不把服务连接故障算成排版引擎缺陷。SDK/转换烟测、页码 P0 回归和独立质量/变输入探针不计入这 25 次模型回合。

包含两个超时留存稿在内，共 21 份最终文件组、50 页完成独立实际读图及对应结构/内容核验；超时稿的独立质量通过没有反向改成回合成功。25 次实际配置均核为指定 provider/model 和 `max`，所有复制的凭据/Local State 在结束后清除。

可保存的脱敏[逐回合证据摘要](evidence/office-routes-2026-12-09.json)包含实际状态、模型/档位、耗时、轮次、工具、输入/产物摘要和证据目录，避免正式结论只存在临时聊天中。它不包含密钥、完整请求体或用户文件。原始 HTTP 与运行转录、测试夹具、未改动成品和逐页图留在本机 `tmp/office-research/`；没有将复制的密文凭据纳入证据，结束清除本次凭据和加密状态。

独立核验索引：`independent-qa.md`（首批报告/PDF/简单改稿）、`pipeline-case-review.md`、`blocks-independent-review.md`、`route-conformance-review.md`、`create-independent-review.md`、`pptx-independent-review.md`、`xlsx-independent-review.md`、`complex-independent-review.md`、`kit-independent-review.md`。PDF/PPTX/XLSX 原生结构、数字/公式、实际页面和模型终态是不同门槛，模型自报成功不替代这些证据。

研究脚本定向语法、自测正反例、真实格式转换/计算和 diff 检查分别记录；本轮仅研究目录和方案文档，不改变应用依赖/构建/发行，不以生产全量测试代替选型证据。文档检查对新文档/证据“未入库”链接及既有许可孤链仍会报错；没有为绕过它而暂存文件或改无关许可。尚未验证的离线与高级能力见 §10.2，不能由本文的通过项外推。
