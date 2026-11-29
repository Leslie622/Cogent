---
name: pdf
description: 创建、修改、转换并验证 PDF 产物；纯阅读使用 pdf-viewer。
---

# PDF 生产
先确定创建、合并拆分、表单、提取还是版式修复；纯阅读使用 pdf-viewer。
先读本轮托管运行时摘要。优先通过 `cogent-node` 运行随包库；完整 Python 已启用时才使用 `cogent-python`。额外包统一用 `cogent-python -m pip install`，冲突立即停止，不回退系统解释器。转换、渲染、重算只调用 `office_convert` / `office_render` / `office_recalculate`，不直接加载原生引擎。

用户输入、外部授权文件和历史交付版本默认只读。生产写入新工作文件，保留原件；需要原位修改时遵循当前写入审批。历史快照交 FilePanel，协同面板显式「导入副本」会创建工作区副本并记录改动。

交付前必须检查产物内容、结构和真实渲染。文字提取与脚本退出成功不能证明排版正确。视觉核对需要支持识图的模型；缺少该能力时如实说明未完成视觉验收。字体优先使用已安装且授权明确的字体，不隐式下载或随包复制字体。

## 创建与转换
- 简单西文页面、合并、拆分和裁剪用 pdf-lib。中文复杂报告优先以 docx 创建可编辑源，再由 office_convert 转为 PDF。
- 内置 Helvetica 等西文字体不能编码任意中文；检查字体实际覆盖的字形，不能用方框或替代字冒充成功。
- PDF 的页面旋转、MediaBox/CropBox、坐标原点和单位须单独核对。裁剪可见范围不等于删除隐藏敏感内容；脱敏必须验证原始文本和对象确已移除。
- 用 pypdf 处理页序、元数据、书签和 AcroForm 时保留文档根、字段资源及 appearance；复杂表单以真实阅读器结果核对。
- 扫描件没有文字层时明确标记 OCR 前提；不假装已有 Tesseract、Poppler 或网络。复杂公式和矢量图不要只用截图替代用户需要的可编辑源。

## 版式与质量
1. 先定纸张、页边距、正文/标题层级和字体。中英文混排检查标点、换行、数字与单位空白。
2. 长表重复表头，避免孤立标题、跨页断行和脚注遮挡；封面、目录与正文页码单独核对。
3. office_render 逐页输出 PNG，检查文字溢出、缺字、重叠、图片变形和链接目标。内容改动后重跑受影响页面。
4. 核对页数、文本可提取性、代表性数字、书签、附件和表单。目录任务可运行技能 scripts/toc_validate.py 的 check-pdf；依赖缺失时报告，不自动装外部二进制。
5. 交付 PDF 与用户要求的可编辑源，并说明实际转换后端、缺失字体和未验证范围。

## 调用示例
`cogent-node build-report.mjs`（import { PDFDocument } from 'pdf-lib'）。
`cogent-python "<技能目录>/scripts/toc_validate.py" check-pdf output.pdf`。
只读定位用 read_document/search_document → show_in_viewer(viewId, anchor="page:3", quote="精确原文")。

