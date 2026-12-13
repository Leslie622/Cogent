# IM3 插件接入的边界与取舍

当前接线见[模块页](../模块/IM3插件接入.md)，完整调研与方案比较见
[通用插件平台与接入选型](../计划/IM3通用插件平台与Cogent接入选型.md)。
本文整理已完成的同主题源码研究与当前实现，不把文档整理当成新的实机验证。

## 要解决的问题

Cogent 和 IM3 各自维护和构建；Cogent 最终成为 IM3 侧栏中的完整应用，并保留独立桌面形态。
客户远程 static 不允许改造，IM3 的既有业务和 Electron 运行环境也必须保持原有归属。
通用插件能力需要同时容纳网页、独立服务与受信原生应用，不能把 Cogent 业务变成宿主的特别分支。

这要求把应用业务装配与独立桌面壳分开：完整 Cogent renderer/Host 能力复用，
窗口归属、账号作用域、安装更新与宿主能力授权则由 IM3 明确供给。
若直接运行两个 Main 入口，重复托盘、退出、单实例和全局 IPC 会互相干扰；若把 Cogent 当远程网页，
其文件预览、可信 preload、浏览器租约和本地引擎又不能仅靠一个普通 iframe 获得原有能力。

## 为什么按实例传递环境

Electron `app`、Main 模块缓存和默认 session 是进程级对象。插件 Main 与宿主 Main 同进程，
靠 `app.setPath` 或临时修改 `process.env` 切换 Cogent 环境会污染并发业务。
当前实现用 `DesktopInstance` 和 AsyncLocalStorage 保持现有模块的实例访问，并经明确端口取得路径、窗口、session 和生命周期。
特权 IPC 直接属于插件 WebContents；文档、角色、frame 和代次共同证明调用者，而非仅按一个 URL 字符串放行。

实例上下文降低接入改造量，但不构成安全沙箱。受信原生代码仍与宿主共享 Main 的权限与故障影响范围。
若产品要求任意原生插件崩溃也不能影响宿主，需要另选独立进程架构，不能用更多 try/catch 宣称解决。
Cogent 的高负载 Agent 引擎已在独立 Node Host，UI 只是私有 preload 连接的客户端。

## 能力与数据为何分开

Cogent 页面不继承 IM3 的 `window.native`，而以命名能力调用宿主已授权的窄服务。
弹新网页窗口与打开系统文件选择框分别受窗口声明和原生能力约束；parent 容器不决定 preload 身份。
主页面移入独立窗后仍保有同一 WebContents，工具、草稿和浏览器租约的 owner 不随窗口装饰变化。

共享一个 Electron 安装不意味着资料应写到同一目录。IM3 注入专属账号业务根，Cogent 自己拥有业务存储与写锁。
运行时随 Cogent 包分发，Host、MCP 和工具子进程取得投影后的环境；不通过全局 PATH 或宿主 userData 寻找隐式依赖。
这样把共享限制在必要的窗口容器、Electron API 和明示能力上。

## 呈现事务与公共端口的修订

独立复审 R2 证明，原迁移事件先于 `finally` 清除 `migrating`，preload 保留该事件后，真实「收回 IM3」菜单
一直拒绝点击。修订将最终通知移到清标志之后；开始、成功、恢复和主窗缺失都以同一个 View owner 表达。
事件和应答的竞态仍由 preload 的操作号与事件修订号处理，不依赖延时重新拉状态。
弹出时另归还 IM 右侧显示权，避免本地壳继续隐藏业务 guest 而只剩空白。

SDK 1.2.0 将 `desktopUserData`、`getContainer`、`trackChild`、`withModal`、视图尺寸、chrome、contents
订阅和焦点端口纳入公共类型，完整工作区消费 `NativeWorkspaceContext`。Host API 1.2.0 的 preload 参数
改为 `--im3-plugin-presentation`。无关 inventory 原生插件与 Cogent 使用相同端口，并通过真实 IM3 Main
加载、模态拒迁移和普通副窗换父；这比只让 Cogent 自己重新声明一个可编译接口更能检验通用性。

补充审查还发现，清理失败后删掉 View record 会丢失尚存文档的重试 owner，副窗容器关闭也不等于其
WebContents 已 destroyed。现在并发清理共享同一次任务，全部登记文档确认销毁后才移除 record；超时或
异常保留失败 owner、移除本次等待 listener，后续显式重试。账号清理结果向调用方汇总，不能只记录后换代。
真实 Electron 随后暴露另一层差异：容器或 View 销毁后，其 `webContents` getter 可能已经失效。
销毁回调和重试因此必须保留创建时的 WebContents 引用，不能在回调中重新从已销毁 View/BrowserWindow 读取。
本轮先留下失败诊断，再固定文档引用并加入模拟 getter 清空的确定性回归；新版真实 Electron 10 项和实际退出通过。

## 第二轮修订的实测边界

[第二轮复验](../计划/IM3插件化/实施记录/S1-S9-修订与整包验收.md)确认三个不同的完成条件。后台能回答请求不代表 View 已显示，
原生 View 可见也不代表 Chromium 正在绘制。测试要核父窗、布局、选中状态、渲染帧和实际输入，另留受遮挡及恢复的结果。
Electron 40.9.3 的 renderer 退出回调中立即恢复原 WebContents 会触发原生重复观察者断言，移窗恢复先让该事件返回再重新导航。

多层清理只有最内层仍保留失败步骤时才可重试。浏览器 Profile 退出按实际 Session 身份保留失败资源，防止同 ID 私密分区重建后重试到新实例。
插件在获锁前登记装配失败的释放入口。外层汇总所有错误，排空失败时继续拒绝重启和交锁。

## 旧 native 入口与产品退役

用户澄清后，Cogent 不接管旧 Agent 协议，使用自身完整工作区即可。先前增加的纯模型兼容域、
`im.assistant.*` / `imAssistant.*` 及新旧 provider 选择已移除。R3 的旧请求 pending 与 R7 的默认接管
由删除该兼容链消除，不把旧业务功能补齐作为本期验收目标。
原 static 无法修改，因此 IM3 保留最小停用响应，避免探测接口报错或永久等待；这些调用不激活 Cogent。
旧资料保持原字节，非 Agent native 分支、automation、DreamBot 及通用后台服务保留。
历史[兼容接管记录](../计划/IM3插件化/实施记录/G6-兼容接管记录.md)仅保留审查证据，
当前边界由[G6 退役执行单](../计划/IM3插件化/G6-旧Agent替代与退役.md)定义。

## 同主题 reference 源码对照

以下版本、路径和行号来自前期接入选型的实际阅读，保留原研究范围；当前代码差异以模块页为准。

| 来源与实读版本 | 源码入口 | 参照点与本项目取舍 |
| --- | --- | --- |
| pi `b4afdddf4` | [loader.ts:258](../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L258)、[loader.ts:542](../../reference/pi/packages/coding-agent/src/core/extensions/loader.ts#L542) | 扩展加载暂存、失败回滚。IM3 仍须拥有安装事务和版本目录，不能拿模块加载成功替代制品提交 |
| deepseek-harness `841f76d3c` | [peer.ts:26](../../reference/deepseek-harness/packages/client/connection/src/peer.ts#L26)、[gateway/index.ts:781](../../reference/deepseek-harness/packages/api/gateway/src/index.ts#L781) | 连接端固定调用身份、逐资源授予。Cogent 接入采用宿主身份及命名能力，避免页面自报来源或全量 native 暴露 |
| zcode `a4b444514` | [manifest.ts:43](../../reference/zcode/packages/shared/src/extension-host/manifest.ts#L43)、[扩展进程入口](../../reference/zcode/packages/desktop/src/extension-host/index.ts#L1)、[registry.ts:312](../../reference/zcode/packages/desktop/src/extension-host/registry.ts#L312) | 静态贡献、按需激活和实例去重。保留 IM3 每插件独立服务能力；受信应用 UI 才使用其明确的原生接入合同 |

Electron 40.9.3 的 [WebContentsView](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents-view.md#L40-L46)
和[页面专属 IPC](https://github.com/electron/electron/blob/v40.9.3/docs/api/web-contents.md#L2297-L2322)
为主页面容器迁移和页面私有路由提供具体 API。它们不自动处理账号、模态父窗、数据归属或退出排空，
这些约束必须由插件合同、实例 owner 与行为验收共同承担。
