# 能力图标

Cogent 原创 SVG：带底板的为 48×48px 画布、13px 圆角浅底与渐变主体，设置列表与新标签页入口以 40px 展示。
静态资源由 `CapabilityIcon.tsx` 明确导入，不依赖网络，不随深色主题反相，也不因禁用整体褪色。

| 图标 | 配色 | 识别图形 |
| --- | --- | --- |
| `documents.svg` | 蓝色 | 折角文档与文本行 |
| `pdf.svg` | 珊瑚红 | 折角文档与 PDF 字形 |
| `presentations.svg` | 橙色 | 折角文档与演示屏 |
| `spreadsheets.svg` | 绿色 | 折角文档与表格 |
| `skill-creator.svg` | 紫色、青色 | 立方体与星光 |
| `files.svg` | 琥珀黄 | 深浅双层文件夹，露出带文本行的白纸 |
| `browser.svg` | 青蓝 | 带圆点与地址条的工具条，内嵌经纬线地球（线宽 1.25 与 1，圆内白色约占 55%） |
| `browser-mark.svg` | 青蓝、透明底 | `browser` 的窗口主体；浏览器空态 64px |
| `browser-globe.svg` | 青蓝、透明底 | 渐变圆面与经纬白线；浏览器标签 16px 兜底 |

同一内置插件的 MCP、技能复用对应 SVG。按完整 `bundled:*` 安装身份匹配，用户安装的同名包使用通用图标。
独立 `skill-creator` 仅在随包技能作用域使用专用图标。其余插件、MCP、技能使用现有 Tabler 图标配紫、蓝、青绿色底。
`files`、`browser` 只供新标签页的文件与浏览器入口（`WorkspaceLauncher.tsx`），不参与设置页身份匹配；两枚主体同占 7–41 × 10–38，纵向相邻时左右沿对齐。
两枚透明底标记不带圆角浅底：画布 48×48、`viewBox="4 4 40 40"` 把主体放大填满，尺寸由调用方 `className` 给出。`browser-mark` 供浏览器空态（`BrowserPane.tsx`，`size-16`），窗口路径与 `browser.svg` 逐行相同，改造型时两处同步。`browser-globe` 供浏览器标签无站点 favicon 时兜底（`WorkspaceTabs.tsx`，`size-4`）；标签页不用窗口造型，是因为它在 16px 下细节糊成一团，地球在这个尺寸仍可辨。
规格与源码就是生成来源，修改时直接编辑 SVG；设置页三页的明暗与 960 / 400px 验收见 `scripts/probes/check-capabilities-browser.mjs`，新标签页两枚的接线由 `tests/renderer/features/workspace/workspace-launcher.render.test.tsx` 锁定。
