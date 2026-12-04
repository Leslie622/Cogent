# 能力图标

Cogent 原创 SVG，48×48px 画布，13px 圆角浅底与渐变主体；设置列表以 40px 展示。
静态资源由 `CapabilityIcon.tsx` 明确导入，不依赖网络，不随深色主题反相，也不因禁用整体褪色。

| 图标 | 配色 | 识别图形 |
| --- | --- | --- |
| `documents.svg` | 蓝色 | 折角文档与文本行 |
| `pdf.svg` | 珊瑚红 | 折角文档与 PDF 字形 |
| `presentations.svg` | 橙色 | 折角文档与演示屏 |
| `spreadsheets.svg` | 绿色 | 折角文档与表格 |
| `skill-creator.svg` | 紫色、青色 | 立方体与星光 |

同一内置插件的 MCP、技能复用对应 SVG。按完整 `bundled:*` 安装身份匹配，用户安装的同名包使用通用图标。
独立 `skill-creator` 仅在随包技能作用域使用专用图标。其余插件、MCP、技能使用现有 Tabler 图标配紫、蓝、青绿色底。
规格与源码就是生成来源，修改时直接编辑 SVG；明暗与 960 / 400px 验收见 `scripts/probes/check-capabilities-browser.mjs`。
