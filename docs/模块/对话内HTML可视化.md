# 对话内 HTML 可视化

模型用 `html_preview` 在隐藏窗口里看自己写的页面，用 `html_render` 把自包含页面发布进对话：页面融入正文列，
能操作、跟随明暗与用户字体、全屏查看，重启后仍能打开已发布版本。Host 冻结页面并保存快照，引用随工具结果进入转录，
查看时另核归属。原理与 T3 Code 对照见[技术笔记](../技术笔记/能力与通道/对话内HTML可视化.md)，实测定案与各批证据见
[实施方案 §12](../计划/对话内HTML可视化实现.md#12-实施期定案按批次回填)，手测见[验收册](../测试用例/对话内HTML可视化.md)。

## 所有权与入口

| 职责 | 唯一 owner / 入口 |
| --- | --- |
| 工具与页面冻结 | Host `runtime/html-render/`：`tools.ts` 两个工具；`prepare.ts` 视口单位检查 → bootstrap 注入 → 图表库与图片内联；`libraries.ts` 随包图表库清单 |
| 快照、引用与回收 | `service.ts`（`HtmlRenderService`：暂存 → 最终确认 → 转录提交三道门）、`storage.ts`、`retention.ts` |
| 执行器桥 | `host-bridge.ts`：私有 stdio 控制帧 `html.preview.*` / `html.measure.*`；`handlers.ts` 收 `htmlRenders.*` |
| 隐藏预览执行器 | Main `html-render/executor.ts`（离屏窗口、截图与多宽测量）、`executor-policy.ts`（网络层放行规则） |
| 展示协议与授权 | Main `html-render/grants.ts`、`display-protocol.ts`、`fonts.ts`（受控字体） |
| 装配与资源 | 独立版与 IM3 插件共用 Main `application/runtime.ts`；`app-paths.ts` 根据实例定位图表库和已构建的字体，开发态优先取源字体目录 |
| 受信 IPC | Main `ipc/html-render.ts`（`html-render:*`：申请、释放、源码、另存、外链、主题；事件 lost） |
| 对话内呈现 | renderer `components/agent/html-render/`（块、全屏、源码、另存、图片放大、授权 hook）、`lib/html-render/`（frame 挂载与消息、主题投影、高度记忆） |
| 页面侧 | `shared/html-render/`：bootstrap、消息桥、主题合同、资源识别、视口单位检查；Host、Main 与 renderer 共用的纯逻辑 |

`htmlRenders.*` 与执行器回执只经受信 stdio，`html-render:*` IPC 只对主窗口当前文档开放，都不进 HTTP/WS 与 renderer 通用代理。
只有桌面壳在位（`COGENT_DESKTOP_USER_DATA`）才向模型声明这两个工具，无壳 Host 不让调用等待不存在的执行器。

```text
owner: Host = 快照、引用、提交与回收；pi = 转录；Main = 执行器与展示授权；renderer = 块与租约

html_render execute → 暂存候选（不落盘） → 完整 afterToolCall 通过 → 调用内多宽测量 → 原子发布快照 → 回执带引用
  → pi 把工具结果写入转录（提交回调） → 引用才算持久发布，才随 tool.completed 投影到对话
任一步失败、取消或转录未提交 → 不回成功引用，已发布而无人引用的字节回收

块挂载 → 专属 IPC → Main 向 Host 申请租约（核归属） → 为当前实例的 UI Session 签发随机 grant
```

## 边界

- **查看归属**：`html_render` 成功结果只保存引用。Host 核对当前转录确实含有该工具的成功结果。子会话还须在父会话目录里登记。
  对话回溯移出当前转录的引用后，便无法为这些引用新建展示授权。
  Main 把租约换成绑定所属 WebContents、文档代次与 Host 代次的随机 grant。主文档重载或崩溃、实例撤销和 Host 换代都会使旧授权失效。
- **独立版与 IM3 插件**：独立版装配 `cogent-html:`。IM3 插件复用宿主已有的 `cogent-sandbox:`，HTML 页面走 `<grant>.html-render` 域名，
  MCP Apps 仍走自己的 `shell-<id>` 路由。展示在当前实例的 UI Session 内，导航须匹配所属主文档。另存文件通过实例的原生模态框。
- **页面沙箱与 MCP Apps 同级**：对话里是一个 `sandbox="allow-scripts"` 的 iframe，来源不透明，无同源、Node、preload。
  策略真源是响应头：`sandbox allow-scripts`、`default-src 'none'`，只放开内联脚本与样式、`data:`/`blob:` 图片与媒体、
  `data:` 和展示协议审定的字体。子 frame 只能装载当前仍有效的 grant 页面，策略封锁外部请求、嵌套网页、Worker、插件、表单、弹窗与下载。
- **预览共用响应规则**：隐藏执行器在自己的非持久 Session 中使用当前运行模式的协议。
  网络层只放行本执行器仍然有效的 grant 页面、登记图片与清单字体。WebRTC 另设策略，出网探针是[待排队列](../计划/全局架构.md#5-路线与未完成队列)里的共用后续项。
- **扫描注入是有范围的例外**（[约定 §1.3](../约定.md#13-交付自检)）：bootstrap 是唯一在不可信 HTML 里找插入点的部分，
  CSP 与 sandbox 只走响应头；插入点找错或找不到时，页面只缺主题与高度上报。视口高度单位与根 `height:100%` 硬拒绝；
  扫描只识别资源与约束布局，不是净化器。
- **随包图表库与本地图片**：清单（`resources/html-render/`）里的库按字节数与摘要核验后内联，清单外、摘要不符或含 `</script`
  的一律不可用，失败原因列出可用库，不联网补取。本地图片按魔数核验后内嵌；动态拼接的路径推导不出来，要求可确定的引用或 data URI。
- **文件来源**：`html` 与 `path` 二选一，`path` 按工具 cwd 解析字面路径，走既有来源授权（主会话是自己加当轮，子会话是父会话加
  本次激活的改动回合）。发布后页面不随源文件变化，要改就再发布一个新版本。
- **子会话**：用自己的工具实例，工具面是父工具面与类型的交集；快照归父会话的树，生产者记子会话；引用在子转录提交之后才随
  `toolEnd` 放出。成果留在自己的过程页，父会话要交付须自己再发布。
- **保留**：按转录文件全文核对实际存在的 ID，涵盖旧分支、压缩前条目、子会话和回溯备份。启动对账回收孤儿目录与无引用快照。
  删除会话先封闭整棵树的新工作，仍被其他转录引用的快照继续保留。引用源读取不完整时保留全部。
- **预算**（`HTML_RENDER_LIMITS`）：内联 512K 码元、源文件 4 MiB、成品页 16 MiB、单图 8 MiB、单库 4 MiB、标题 200；每根会话树
  1 GiB，达到即拒绝新发布。预览并发 2、总期限 20 秒、每段截图 4000px；测量 9 档宽度、6 秒，失败只丢 `heights`。
  帧高 80–20000px，超限在帧内滚动；高度上报每秒 20 次。
- **阅读**：块排在最终答复之前、过程折叠之外，直播到终态是同一批实例，页面只装载一次；只在视口外 800px 内挂载，
  卸载后按最近真实高度占位；主题变化只投递消息、不重载，页面根不铺底色、取用明暗随 iframe 元素；全屏是同一快照的独立实例；滚动只有一个 owner（消息流）。
  网络查看器没有桌面壳，只显示标题占位。

验收：Host 侧 `tests/host/runtime/html-render/`（授权、限额、三道门、回收、快照存储、页面准备、消息桥）与
`child-bridge.test.ts`（子会话工具面与发布）；Main 侧 `tests/electron/main/html-render/`（含 `display.test.ts`）、
`tests/electron/main/ipc/html-render.test.ts`；渲染端 `tests/renderer/components/html-render/`、`tests/renderer/lib/html-render/`、
`tests/renderer/features/home/html-render-turn.render.test.tsx`；完整链路 `tests/integration/html-render.test.ts`（主/子会话发布、
压缩、重启对账、级联删除、迟到回执）与 `html-render-packaged-assets.test.ts`（受控字体对着真实构建产物解析）。
真壳证据四条：`npm run test:html-render-electron`（执行器、沙箱、出网拒绝）、`npm run test:html-render-reading`（阅读、主题、滚动、高度、全屏）、
`npm run test:html-render-perf`（滚动帧间隔的有无块对照）与 `npm run test:html-render-product`（产品完整链路：预览→改稿→发布、子会话、重启；
加 `-- --packaged` 对实包跑同一条），用法见[测试](测试.md#运行与验收)。
`npm run test:html-render-electron -- --plugin-session` 在独立 Electron 进程内验证插件 Session 的协议和执行器。完整 IM3 工作区联调见[验收册](../测试用例/对话内HTML可视化.md#im3-工作区验收)。
