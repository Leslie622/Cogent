# R2 呈现、SDK 与 View 生命周期修订

2026-12-13 · [独立复审原报告](G0-G7-独立复审与真机验收.md) · [跨仓合同](../跨仓接口与制品合同.md)

本记录只负责呈现、通用 SDK 与其直接相关资源生命周期。最终 Cogent ZIP、ASAR、安装器及整轮回归由总交接记录
统一记账，不能把这里的普通插件夹具当成最终 Cogent 制品验收。

## 1. 根因及代码

| 问题 | 修订与负责文件 |
| --- | --- |
| 迁移事件在 `finally` 清标志前发送，preload 保留 `migrating=true`，真实收回菜单拒绝操作 | IM3 `core/plugins/ui/view-manager.js` 统一在开始发处理中事件，最后先清标志再发终态；应答也为终态。失败恢复、主窗缺失同样收尾 |
| 弹出后 IM3 还把已搬走 View 当选中内容，原业务 guest 隐藏而右侧空白 | View manager 归还选中权；本地 `app/main/plugin-sidebar.js` 恢复原业务显示与 active 标记，同时保留收回动作；远程 static 不改 |
| 主视图移窗或容器最大化后，窗控图标未同步 | 容器 maximize/unmaximize 发呈现变化；Cogent 适配器向当前文档推原有 `windowState` 渠道。副窗使用同样通知 |
| 通用平台硬编码 Cogent argv，Main 端口类型在两仓重复声明 | SDK 1.2.0 / Host API 1.2.0，参数改 `--im3-plugin-presentation`；SDK 导出 `NativeWorkspaceContext` 和完整实际端口 |
| View 清理失败仍删记录，下一实例不能重试旧资源 | 按 record 去重；全部已登记页面与 tracked 原生副窗确认 destroyed 后才删记录，失败保留 owner，并阻止 prepare 重建同键 View |
| destroyed 等待超时遗留 listener，窗口 contents 订阅抛错能泄漏空副窗 | 所有等待结算后移除本次 listener；窗口在登记回收后才通知订阅者；所有分配后的失败均回收窗口与文档 |
| 账号清理只有日志，下一次发布直接抹掉失败 | platform 汇总失败，重试旧 View 和 broken/cleanupFailed 原生实例，只有实际排空才恢复插件访问，普通 IM 不依赖此访问门槛 |
| 真实 Electron 销毁后 `view.webContents` / `window.webContents` getter 失效 | 创建时保存稳定 WebContents 引用；销毁回调及清理重试均使用固定对象，避免删 undefined 或再次访问已失效 getter |

原生模态框未完成时仍拒绝迁移，迁移串行化，普通子窗随同改父。失败回挂同时恢复原选中页、遮罩与窗口归属；
撤销的账号不回挂已失效 View。preload 保留事件修订号和操作号，迟到响应不能覆盖较新呈现。

## 2. SDK 交付

归档为 IM3 `dist/sdk/im3-plugin-sdk-1.2.0.tgz`，SHA-256：

```text
7f1a12ec30fc779c1859583373edb4e0b3c6be36707c7b5ea6ad4f870b54b1d7
```

Cogent 使用自身 vendor 归档与锁文件消费，不通过源码路径或 alias 导入 IM3。
`scripts/check/check-im3-sdk.mjs` 在全新隔离目录完成 npm 安装、npm ci、TypeScript 严格编译、CJS/ESM 两例，
收据为 Cogent `tmp/im3-sdk-consumer/run-E4mdVg/result.json`。
编译样本另含无关 inventory 工作区，使用相同的 modal、tracked child、session、chrome、尺寸和 contents 订阅端口。

## 3. 已执行定向验证

| 命令或入口 | 实际结果 |
| --- | --- |
| IM3 `node --test electron/tests/plugin-ui-boundary-test.js electron/tests/plugin-native-ports-test.js electron/tests/plugin-host-capabilities-test.js` | 68 通过，0 失败；其中 UI/原生端口51项，宿主能力17项 |
| Cogent `npx vitest run tests/electron/preload/host-bridge.test.ts tests/renderer/features/shell/host-presentation.render.test.tsx --maxWorkers=2` | 2文件、9项通过，覆盖迁移事件先于应答、禁用中菜单及恢复后可再操作 |
| Cogent 变更 TS/TSX 定向 ESLint | 0错误；SDK检查脚本被现有 ignore 规则跳过并有1条提示，未称该脚本经过 ESLint |
| IM3 `node electron/tests/plugin-ui-electron.js` | Electron40.9.3、Windows x64真实10项、实际退出0；`.build-cache/plugin-electron-xRYIcY/result.json` 与同目录 `electron.log` |

真实通用插件夹具包含 manual/calendar 独立 sidecar 与 inventory 原生工作区。inventory 使用自己的私有 preload，
不含 `window.cogent` 或 `window.native`，实际调用 SDK 的路径、UI Session、私有IPC、原生 modal、tracked child，
移窗后父窗改变、文档不重载。切号后全部旧页面与子窗销毁，随后整个客户端成功退出。
原壳既有 `switchDrag is not defined` 仍留在结果中；没有屏蔽或计为本轮新回归。

真实 Cogent 菜单辅助入口为 IM3 `electron/tests/cogent-presentation-helper.js`：用 `sendInputEvent` 点击生产 React
「视图→弹出到独立窗口→收回 IM3」两轮，并用真正输入动作保留中文未发送草稿；核相同 WebContents、timeOrigin、
迁移终态和弹出时 IM 内容恢复。已接入最终 Cogent 集成入口，最终制品实际结果由整轮交接记录提供。
本记录不把辅助脚本存在当作最终制品已经通过。

追加一次中间候选实跑：`0.1.0-r1r7.1` 的完整插件副本经当前 IM3 Main 跑 11 项、Electron 实际退出0，
证据为 IM3 `.build-cache/cogent-electron-xsDJlq/result.json`、
`.build-cache/r1r7-interim-ui-presentation-hit-test.log`。两轮均为 WebContents7、同一 timeOrigin，
每轮 `migrating=false` 且中文草稿保留。合成模型在 FIRST 后显式暂停，两个菜单往返全部结束后才调用
测试回环 release 入口；断言此前没有 run.completed，release 实际释放1个响应后收到 SECOND/THIRD 和唯一终态。
该次还通过文件/浏览器租约、选人、控制台、普通 Host 重启与重启交错切号；记录旧 PID18104在撤销时仍存活，
确认其退出后才启动 B 的35628。它是中间候选诊断，不能替代最终 `r1r7.2` ASAR 验收。

菜单夹具修订没有调用业务 attach/detach：locator 等真正 hit-test 命中且坐标稳定再发鼠标输入，隐藏窗口首次
仅聚焦菜单时使用正常 ArrowDown 菜单键。草稿通过真实 insertText 和 Lexical 提交，未改 store。
原旧入口负例也纠正了测试层假设：Electron contextBridge 不保证保留 Error 自定义 `code`，真实页面验证明确的
退役 message 及立即结算、不激活 Cogent；Main 停用响应和纯 Node 契约仍保留结构化 code。

最终脚本继续补入原生系统 X 收回、实际 header 最大化/还原、提前打开控制台后逐次核其 parent、
IM message guest 的实际 computed visibility/display，以及 IM 主窗聚焦/失焦和内嵌时的 readable 状态。
这里验证客户端显示/已读门槛，不声称合成服务证明真实客户消息已读正确。
账号用例补 B 列表不含 A、B 新建标记、回 A 恢复原会话/消息且看不到 B 标记。
父进程在 Electron 真正退出后才核全部记录 PID 已不存在，并按实际资料根的宿主/Host 两种端点
逐个取得与释放存储独占，结果写 `postExit`。中间候选的独立退出后复查收据位于
`cogent-electron-xsDJlq/post-exit-standalone-check.json`，三PID均退出且两资料根的四个锁均可取得。
以上新增最终脚本覆盖由根任务在最终候选上执行，不能用该中间候选已有11项冒充新增项目已通过。

## 4. 本轮失败证据与恢复

更严格的真实关停先在 `.build-cache/plugin-electron-J17JMu`、`plugin-electron-juHFHC` 暴露资源回收失败，
后者的 `cleanup-diagnostics.json` 保留 destroyed 超时和失效 getter 重试堆栈。
修复固定文档引用后，新增确定性测试模拟 Electron 清空 `view.webContents`，再跑真实夹具得到上述 xRYIcY 通过。
另一次 `plugin-electron-97cxie` 等待首个 manual 文档超过夹具15秒预算，结果保留；未取得足够证据归因，
没有用修改产品预期或删除失败结果使其变成通过。曾阻断退出的测试进程由实施者核对精确命令行后终止；未终止用户进程。

没有修改客户 config、remote static 或 reference。IM3 `config.json` 复核 SHA-256 仍为
`4b7040db496f687c9b741ab4bec7d70d6aa8ec0afc5cf5951ff0e330113ac3f2`。
客户登录/会议、多屏 DPI、真实输入法、实际安装器和 Linux 桌面仍须目标环境验收。

## 5. 新正式布局 ZIP 的离线实物验收补充

本代理按根任务分工另验 `0.1.0-r1r7.2` 新ZIP，SHA-256 为
`ad38394d675f7a80b662c1a6d0baf7c9f26fcf2722e73fba9a94260a9ac05333`，616,290,573字节；
外部索引 `a5522b0b7fcdec15eac92e40b94caf93a09eb14aedbe6ef75916005e80020eed`。
由 IM3 `electron/tests/plugin-zip-acceptance.js` 参数化入口完成11步、退出0，收据为
IM3 `.build-cache/r1r7-final-zip-SVktMt/acceptance-receipt.json`，日志为 `.build-cache/r1r7-final-zip-acceptance.log`。
真实ZIP安装、同版本重装及回退后每次全树与包外审批一致；隔离副本改单字节被拒，恢复后通过；
两次recover与最终外部ZIP未改核验通过。业务sentinel SHA每步保持
`5019dd1519676036eadccaaf4e44639967fb20cf4c0caf76d8cd7366d2f0e30e`，无journal/lock，子进程创建尝试0。
审批固定四项宿主能力及五个既定scheme，并绑定精确版本/target/index摘要，未读取插件自报权限来授予。
详情与复跑入口见 IM3 `doc/方案/IM3插件平台-G5开发与G7发行.md` 开头修订段。
这不代替跨版本原生激活、真实安装器或客户业务；同版本重装和回退没有被写成跨版本通过。

## 6. Windows Host 退出码的验收解释

组合夹具 `combinations-electron-TpAHh4` 的 Cogent Host36136退出1，automation22920退出0；最终D的完整13项
`cogent-electron-N7ZcN8` 的四个Host也退出1，Electron本身退出0、全部PID已不存在、四个存储锁实际可重新取得。
源码路径为 `HostManager.stop()` 等 `host.shutdown` 后调用 `terminate(null)`，Windows `endProcess()` 使用
`taskkill /PID /T /F`；Host 的 `host.shutdown` 完成资源排空/交锁后仅返回成功，stdin关闭或SIGTERM才自然退出。
因此退出1符合当前平台终止方式，不能直接当作启动或清理失败，也不能描述成Host自然退出0。
旧日志没有记录shutdown逐帧ACK和taskkill参数，上述具体原因最初是源码路径与行为的推导。
组合验收脚本已补只旁观的 `hostShutdownTrace`：记录shutdown请求/应答、taskkill PID/参数和exit顺序，
父进程要求成功ACK先于强制进程树终止且最后确认exit；不修改动作、帧、回调或增加等待。
新增的直接收据由根任务在空闲性能采样结束后另跑，不能用旧退出码记录冒充已采到ACK。
