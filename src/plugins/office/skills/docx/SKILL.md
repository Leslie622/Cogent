---
name: docx
description: 创建、编辑、转换并验证 Word 文档，保留样式与 OOXML；纯阅读使用 docx-viewer。
---

# Word 文档生产
先区分新建、编辑、批注修订或格式转换。纯阅读使用 docx-viewer，保留模板和既有样式。
先读本轮托管运行时摘要。优先通过 `cogent-node` 运行随包库；完整 Python 已启用时才使用 `cogent-python`。额外包统一用 `cogent-python -m pip install`，冲突立即停止，不回退系统解释器。转换、渲染、重算只调用 `office_convert` / `office_render` / `office_recalculate`，不直接加载原生引擎。

用户输入、外部授权文件和历史交付版本默认只读。生产写入新工作文件，保留原件；需要原位修改时遵循当前写入审批。历史快照交 FilePanel，协同面板显式「导入副本」会创建工作区副本并记录改动。

交付前必须检查产物内容、结构和真实渲染。文字提取与脚本退出成功不能证明排版正确。视觉核对需要支持识图的模型；缺少该能力时如实说明未完成视觉验收。字体优先使用已安装且授权明确的字体，不隐式下载或随包复制字体。

## 文档结构与排版
- 新建优先 docx 库；Python 路径使用 python-docx。统一定义标题样式和多级编号，避免手工敲空格、制表符或字符作为目录/列表。
- A4 为 11906 × 16838 twip，1 inch=1440 twip；docx 的字号通常以半点，python-docx 使用 Pt。不要把不同库的单位混用。
- 中文字体设 East Asia 字体槽，西文另设 ascii/hAnsi；首行缩进、行距、段前段后统一按样式定义，标题与下一段保持同页。
- 表格指定可用宽度和列宽、重复表头、单元格内边距；跨页表格检查行拆分。图片保持纵横比并限制在页内可用宽度。
- 页眉页脚与页码按节控制；分节符、奇偶页/首页差异不能用空白段落模拟。目录用标准 Heading 样式及 TOC 域，不交付占位提示文字。

## 编辑与 OOXML 往返
1. 先列出必须保留的批注、修订、内容控件、书签、域、图表、页眉页脚与嵌入对象。
2. python-docx 直接给 paragraph.text 赋值会重建 runs，可能丢格式；在最小 run/节点范围修改。未支持的 OOXML 元素不整段重建。
3. ZIP/XML 编辑保留命名空间、关系 ID、Content_Types、媒体和自定义 XML；先检查归档路径和展开量。不要用全文件字符串替换跨 XML run 的句子。
4. 批注/修订不能只改显示文字：同步对应范围节点、作者与关系；按用户需要保留或接受修订，不自行清除。
5. 转换为新 PDF 用 office_convert；office_render 检查每页分页、表格、缺字、目录与图片。重新保存可能改变页数，必须再次检查。

## 自检
`cogent-node create-document.mjs`（import { Document, Packer } from 'docx'）。
`cogent-python "<技能目录>/scripts/postcheck.py" output.docx --json`。
脚本只是结构/排版规则检查，不是视觉验收；不要对原件使用 --fix。核对标题连续性、列表、目录与空白页，改完再渲染。
面板锚点 p:N 为正文顶层段落，t:N/rRcC 为表格单元格；精确引用交给 docx-viewer。

