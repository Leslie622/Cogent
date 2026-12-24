# 子智能体脸谱

本项目原创素材，包含三套像素角色和通用脸谱。通用脸谱由身份色圆角方块、眼睛与状态徽标组成，完成态的右下角显示白底绿勾。

## 目录与规格

- `waiting.svg`、`running.svg`、`completed.svg`、`failed.svg`、`stopped.svg`：五枚透明叠加层，画布 20 × 20，只画眼睛与徽标。
- 机身（圆角方块与颜色）由消费组件的 CSS 给：圆角 28%，颜色取八种身份色，所以每种状态只存一份 SVG。
- 眼睛是一对竖圆角胶囊，2.8 × 5.8，圆心在 x = 6.6 与 12.6，顶端 y = 4.6；五种状态眼位不挪动，换状态时脸不跳。
- 徽标是白底圆，半径 4.3，圆心 (15.4, 15.4)，落在机身右下角内；标记用 1.7 px 圆头线条。
- [预览.html](预览.html)：自包含交互预览，可直接用浏览器打开，切换明暗，含对话行、浮窗、标签页、页头与设置页头像的实景模拟。

## 状态映射

| 文件 | 子会话状态 | 眼睛 | 徽标 |
| --- | --- | --- | --- |
| `waiting` | 排队中；运行中但正在等你裁决（审批或提问） | 半透明竖眼 | — |
| `running` | 运行中 | 左右看并周期眨眼 | — |
| `completed` | 已完成 | 笑眼（拱门） | 白底绿勾 |
| `failed` | 失败 | 愁眉（两眼上端向中间靠） | 白底红色感叹号 |
| `stopped` | 已中止、达轮数上限、失联 | 暗眼 | 白底灰色停止块 |

通用运行态的动画在 `running.svg` 内，系统开启「减少动态效果」时静止。明暗两套主题共用同一份状态文件。

## 像素角色

| 角色 | 子智能体类型 | 文件名前缀 | 帧数 | 一轮时长 |
| --- | --- | --- | --- | --- |
| 纸签 | `bundled:spreadsheets:sheet-agent` | `paper` | 54 | 1.6 秒 |
| 搭扣 | `general` | `buckle` | 43 | 1.44 秒 |
| 雾鲸 | `explore` | `whale` | 51 | 2 秒 |

`mascots/` 中的 `*-loading.png` 是 96 × 96 的透明循环 APNG 原稿，仅在对应子智能体运行时挂载。`*-still.png` 是同一动画的首帧，供开启「减少动态效果」时选用。更新动图时同步导出首帧。

## 使用与维护

`SubagentFace`（`src/renderer/src/components/agent/subagent/subagent-face.tsx`）在对话行、会话状态浮窗、标签页与过程页页头共用。设置页 40px 头像用浅色机身加同色眼睛，眼睛以 `waiting.svg` 作 mask 呈现。机身的调色板与缺省色求值在 `src/renderer/src/lib/subagents.ts`，与 `AGENT_COLORS` 八色预设同集。

通用脸谱的 SVG 与预览由生成器统一维护。在仓库根运行 `node scripts/maint/generate-agent-faces.mjs` 重新生成。 [generate-agent-faces.mjs](../../../scripts/maint/generate-agent-faces.mjs)

这套脸谱由本项目设计会话制作，未引入第三方素材。
