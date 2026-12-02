---
name: pptx-viewer
description: 仅当 PPTX 演示文稿已在当前会话的协同审阅面板打开、需要读取用户选区、高亮定位幻灯片或截取面板视图时使用；不注册办公生产工具。工作区普通 PPTX 文件的深度阅读、提取与制作请使用 pptx 技能。
license: MIT
---

# PPTX 协同审阅

用户从工作区或原生文件入口打开文档后，本技能只使用当前会话存活的面板租约，不要求生产技能或 Python。

1. 调用 get_view 确认 viewId、文档名称、版本与用户选区 reports。多个视图返回 ambiguous 时列出视图，根据上下文明确目标，不随意选最后一个。
2. 用 read_document(viewId, anchor, limit) 读取结构化块，沿返回的 cursor 翻页；cursor 只能用于相同文档版本与查询。锚点：slide:N[-M]、slide:N/shape:ID。
3. 用 search_document(viewId, query) 搜索（大小写无关、CJK NFKC 归一），命中返回 anchor 和 snippet；读取原块核实后再回答。未命中不要假装已读图中文字。
4. 向用户解释具体内容时调用 show_in_viewer(viewId, anchor, quote)。quote 必须是原文精确子串，不用宽松检索文本替代。它聚焦目标标签并高亮；重复定位也生效。
5. 需要看实际版式时在该标签活动后调用其页面 capture_view；图片须由支持识图的模型检查。get_selection 返回当前锚点、版本、文字或区域坐标。
6. 保真幻灯片、缩略图、页码与备注配合形状文本层；可点选元素或框选区域。分组或复杂变换的边界可能有偏差，必要时用真实像素核对。

用户点「引用选区」只把带来源和版本的可删引用加入输入区，不自动发送消息。后台面板不能向另一活动会话写上下文。get_view 的 reports 反映最新序号，缺报告不推断用户选区。

工作区外文件和原件只读，租约关闭/换版后立即失效；重新打开获取新视图，不能改成任意磁盘路径绕过。历史产物快照由 FilePanel 展示。需要编辑时明确「导入副本」，走写入审批并留 changes，再加载 pptx 生产技能。禁止把导入副本说成修改原件。

