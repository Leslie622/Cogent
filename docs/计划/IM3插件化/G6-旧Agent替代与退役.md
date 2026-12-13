# G6 旧 Agent 退役

[总纲](../IM3插件化接入方案.md) · [验收手册](验收与审查手册.md) · [原兼容方案记录](实施记录/G6-兼容接管记录.md)

## 当前产品合同

用户在独立复审后明确：移除旧 Agent，侧栏使用 Cogent 自己的完整工作区。旧业务以后按实际需求增加。
本期没有旧聊天协议接管、提供者选择、自动回退或资料迁移。

Cogent 保留独立版、模型、会话、文件、工具、技能、MCP、Node/Python、浏览器及受控 IM3 宿主能力。
IM3 保留通用插件平台、独立后台服务、automation、DreamBot 和全部非 Agent 业务。远程 static 不改。

## 实施顺序

1. 追踪旧 Agent 的共享消费者。DreamBot 从混合的 features/agent 独立到 features/dreambot；automation 保留通用帧、错误处理、依赖闭包和自身 Node。
2. 删除 Cogent 的 assistant-service、Host im-assistant 域、协议及清单服务声明。工作区从侧栏首次使用才启动，旧调用不能隐式预热它。
3. 删除 IM3 旧引擎宿主模块、Agent 菜单、WS/HTTP 网关、技能同步、默认后端选择及专属构建依赖。
4. 未修改的远程页面可能探测 native.chat/native.call('chat')。本地只保留返回 AGENT_RETIRED 的薄响应；finished 一次拒绝，不保存请求、会话或事件订阅。native.call 的其他动作沿原实现。
5. 打包明确拒绝选中 agent，而运行时忽略旧 agent 配置，不覆盖用户 config。旧资料保留。旧仓内安装载荷移入忽略的构建归档供回退，不继续作为有效插件目录。
6. 原 Agent 测试随产品退役。测试入口显式列出退役负面、通用平台、DreamBot 和 automation 回归，旧 test:agent 给出错误说明，不能成为空跑绿灯。

## 验收

| 组合 | 证明 |
| --- | --- |
| 纯 IM3 | 能构建、启动，本地旧入口立即不可用，非 Agent IPC 与 preload 契约通过 |
| Cogent 独立版 | 仍独立构建及启动，不需要 IM3 工程 |
| 仅 automation | 自身 Node 和闭包真实装载，不读取 plugins/agent |
| 仅 Cogent | 侧栏冷启动真实工作区、Host 和完整工具链 |
| Cogent + automation | 独立服务、不同资料与退出 owner，不能依赖旧引擎 |
| 最终候选 | ASAR/外置 resources 无旧 Agent 载荷，不启动旧 Agent；用户旧资料不迁移、不删除 |

原始失败与旧方案保留在历史记录中，不回填成成功。修订结果以新增修复验收记录及新制品摘要为准。
