/** 评测蓝图说明（纯 Agent 能力评测，工程性能不纳入）。仅现有 Host 和桌面产品标为已实现。 */
import {
  BotIcon,
  CpuIcon,
  DatabaseIcon,
  GlobeIcon,
  LayersIcon,
  ListChecksIcon,
  MonitorIcon,
  RouteIcon,
  ShieldCheckIcon,
  WorkflowIcon,
} from '../components/图标'
import type { EdgeDetail, ModuleDetail, SourceRef } from '../说明类型'

const section = (symbol: string): SourceRef[] => [{ path: 'docs/计划/Cogent-harness-benchmark蓝图.md', symbol }]
const goals = section('两部分与两类报告')
const execution = section('运行与证据')
const suites = section('全能力矩阵与外部对照')
const scoring = section('判分、统计与改进')
const stages = section('分期与验收')
const planned = { status: 'planned', tone: 'planned' } as const

export const evalModules: Record<string, ModuleDetail> = {
  'ev.s': {
    status: 'planned', tone: 'host', name: '1. 能力题源', kind: '内部回归与公开基准', icon: LayersIcon,
    summary: '拆分为内部评测、公开无头基准与公开网页基准三类题源，按改动范围分层抽跑以控制 token。',
    responsibilities: ['登记题目来源、用途与开发可见性。', '按题族留出未见变体，不把调优题当公开复现分。'],
    boundary: '私有题与已参与调试的样例只用于内部决策；工程性能不纳入本蓝图。', sources: goals,
  },
  'ev.s.priv': {
    ...planned, name: '内部评测', kind: '持续改善 · 分层抽跑', icon: ListChecksIcon, runtimeOwner: 'Cogent/evals · Node 24',
    cardPoints: ['故障复现、办公与仿真网页', '压缩 / 子会话 / 审批 / IM3', '改动只跑受影响 5–10 题'],
    summary: '把真实故障沉淀为合成回归题（覆盖办公副本交付、仿真网页、长上下文参考 LongMemEval-V2 与 Windows/Linux 路径）；日常只跑受影响微批。',
    responsibilities: ['保留未见变体和近邻负例。', '按 Tier 0（零 token）→ Tier 1（5–10 题）分层触发，无需全量重跑。'],
    boundary: '私有题与已参与调试的样例只用于内部决策。', sources: stages,
  },
  'ev.s.pub': {
    ...planned, name: '公开无头基准', kind: '终端 · 技能 · 表格 · MCP', icon: GlobeIcon, runtimeOwner: 'Python 3.12+ · uv + Docker',
    cardPoints: ['Terminal-Bench · SkillsBench', 'SpreadsheetBench 2 · MCPMark', '库：Harbor · BenchFlow'],
    summary: '覆盖终端、技能、表格与 MCP，另含 SWE-bench Pro/Verified、MCP-Universe、OfficeBench 与 GDPval（专家盲评），保留原版题包与判分器。',
    responsibilities: [
      '各公开套件用 uv 独立环境锁版本（Harbor 0.31/0.25、BenchFlow 0.6.x），并核查评分容器是否与被测隔离。',
      'Harbor 内置 pi 适配器的 MCP 版本范围不含 Cogent 锁定的 pi 1.5.2，终端基线不可直接外推；首期预登记非 GPU 子集。',
    ],
    boundary: '自选题结果只覆盖所测样本，不冒充官方榜单排名。', sources: suites,
  },
  'ev.s.web': {
    ...planned, name: '公开网页基准', kind: '自托管与真实站', icon: MonitorIcon, runtimeOwner: 'WebArena CLI · Docker',
    cardPoints: ['M1：WebArena-Verified 自托管', 'M3 可选：Online-Mind2Web', '官方 HAR 与回答确定性判分'],
    summary: 'M1 优先接入 WebArena-Verified v1.2.3（自托管 812 / Hard 258 题）；M3 可选真实站 Online-Mind2Web v2、REAL 与跨应用桌面 OSWorld（条件参评）。',
    responsibilities: [
      'WebArena-Verified 保留官方 agent_response + network.har 判分，并另核前台展示与服务端终态。',
      'Online-Mind2Web v2 要求逐步截图且 thought 为 null，与 Cogent 批量动作冲突，列为 M3 可选；OSWorld 仅在具备对应桌面能力时参评。',
    ],
    boundary: '底层动作成功不代表前台展示合格；原版 WebArena、Verified 与自选子集不可混排。', sources: suites,
  },
  'ev.gate': {
    ...planned, name: '隔离与分配', kind: '编排入口 · 控变量与预算', icon: ShieldCheckIcon, runtimeOwner: 'Cogent/evals · Docker(M1+)',
    cardPoints: ['每试验独立目录与允许环境', 'M0 Mock · Magpie / 官方代理', 'M0 本机 Node · M1+ Docker'],
    summary: '落在 Cogent/evals/ 的统一编排层：M0 用本地模拟端点零费用验接线，M1+ 锁定模型快照、预算与隔离环境并派发至无头或桌面。',
    responsibilities: [
      'M0 零新增软件（仅本机 Node 24 + 本地模拟端点）；M1+ 跑公开容器题需安装 Docker（Windows 须将镜像盘放 D 盘）。',
      '首期真模型可用本机 Magpie 回环中转（锁固定模型 ID，禁用动态路由），长期密钥绝不进工具环境。',
      '声明提问连续跳过上限（默认 3）、预授权组计划放行、凭据拒绝与标题收尾策略。',
    ],
    boundary: '集成测试夹具不可直接复用；到预算或超时上限自动停派，禁止复用生产账户或复制本机密文。',
    sources: [...execution, { path: 'tests/integration/_support/harness.ts', symbol: 'startEngine' }],
  },
  'ev.t': {
    name: '2. 被测系统', kind: '保留各自原生工具', icon: CpuIcon, status: 'partial', tone: 'runtime',
    summary: 'Cogent 已有独立引擎和桌面控制能力，主流对照产品通过各自原生无头入口黑盒接入。',
    responsibilities: ['绝不改动对手源码，保留各自原生工具与权限路径。', '核实运行中的实际模型快照、思考档与工具集合。'],
    boundary: '现有产品可用不代表评测已接通。', sources: execution,
  },
  'ev.t.ho': {
    name: 'Cogent 无头引擎', kind: '独立 Node 进程', icon: CpuIcon, status: 'implemented', tone: 'host', runtimeOwner: 'Cogent Host · Node 24',
    cardPoints: ['本机管道初始化凭据与会话', '原生工具、技能、压缩与子会话', '接入：Cogent/evals 管道驱动'],
    summary: 'Host 提供完整无头会话与工具执行，由 Cogent/evals/ 唯一无头驱动经 stdio JSON-RPC 启动真实构建产物。',
    responsibilities: ['凭据初始化仅经 stdio。', '预检随包技能、插件、办公工具链及离线 fd/rg。'],
    boundary: '无头运行不包含真实桌面与浏览器交互。',
    sources: [{ path: 'src/host/host-main.ts', symbol: 'handleInitialize' }, { path: 'src/host/runtime/inspector.ts', symbol: 'runConfigured' }],
  },
  'ev.t.pr': {
    ...planned, name: '主流产品对照', kind: '无头 CLI 与网页对照', icon: BotIcon, runtimeOwner: 'Harbor 适配 · Browser Use',
    cardPoints: ['无头：Claude / Codex / zcode', '网页：Browser Use / 同站产品', '同模型快照、同起点与同限额'],
    summary: '在同一起点与同一模型端点（如 Magpie）下黑盒调用各产品原生入口：无头优先复用 Harbor 适配（含 Claude Code、Codex、deepseek-harness、zcode），网页优先同期对照 Browser Use。',
    responsibilities: ['登记提示词语言、权限档、工具及附加插件差异（如 Claude Code + 某浏览器 MCP）。', '对照缺失项及不支持原因须如实保留；不把 Harbor 的 pi 1.5.2 外版本基线混作 Cogent 对照。'],
    boundary: '模型成绩不能替代使用该模型的产品成绩。', sources: suites,
  },
  'ev.t.dk': {
    name: 'Cogent 桌面与浏览器', kind: '真实桌面控制', icon: MonitorIcon, status: 'implemented', tone: 'runtime', runtimeOwner: 'Electron 40 · Playwright',
    cardPoints: ['内置网页、IM3 与外部扩展', '保留审批、凭据引用与回读', '采证：本地代理录完整 HAR'],
    summary: '桌面壳保留真实网页操作链路；自托管网页基准通过权威代理采集完整 HAR，并核验前台展示与服务端状态。',
    responsibilities: ['在隔离 Windows/Linux 还原起始页与窗口，验证重定向与新标签零绕过。', '核对交付位置、网络证据完整性与授权范围。'],
    boundary: '底层动作成功仍需核查最终业务结果；不复制本机密文。',
    sources: [{ path: 'src/electron/main/browser/control/page-adapter.ts', symbol: 'ControlledPage' }, { path: 'src/electron/main/browser/external/manager.ts', symbol: 'ExternalBrowserManager' }],
  },
  'ev.g': {
    status: 'planned', tone: 'services', name: '3. 证据与判分', kind: '同题共用口径', icon: DatabaseIcon,
    summary: '三路证据汇合后，同题共用独立判分器与计量真源，按尝试编号冻结全部产物与开销。',
    responsibilities: ['分离原生得分、能力使用、安全红线与效率。', '保留离线复评所需的版本与冻结证据索引。'],
    boundary: '受信判分器与被测写入范围隔离。', sources: scoring,
  },
  'ev.g.e': {
    ...planned, name: '证据收集与计量', kind: '原始真源 · 去重', icon: LayersIcon, runtimeOwner: 'Cogent/evals · JSONL / ATIF',
    cardPoints: ['等子会话与标题收尾后冻结', '原始 JSONL + 端点日志为真源', '格式：ATIF 轨迹 · 未知不记零'],
    summary: '按尝试编号汇合父子回合、工作区终态与逐请求用量；开启自动标题时关停前确认标题收尾。',
    responsibilities: [
      '以原始 JSONL 转录（主会话与子会话）及端点日志核对输入、缓存读写和输出，不直接信缓存汇总。',
      '单列自动续写次数与失败开销；判分与复评费按评分版本单独追加。',
      '先在隔离环境检查安全红线，再脱敏导出；缺价或超时保留未知与下界。',
    ],
    boundary: '父回合结束时子会话或后台标题可能仍在运行；不把未知费用或超时记成零。',
    sources: [...execution, ...scoring, { path: 'src/protocol/registry.ts', symbol: 'ProtocolEvents' }, { path: 'src/host/runtime/usage/extract.ts', symbol: 'promptTokens' }],
  },
  'ev.g.c': {
    ...planned, name: '独立判分', kind: '结果优先 · 同题同规则', icon: ShieldCheckIcon, runtimeOwner: '官方脚本 · 可选 Inspect AI',
    cardPoints: ['公开题跑官方 pytest / HAR 校验', '结构化回答用零模型提取', '开放题盲评校准（可选 Inspect）'],
    summary: '在 Agent 不可写位置独立检验业务终态；支持读取冻结证据零模型成本离线复评。',
    responsibilities: ['先用参考解与反例验判分器本身。', '结构化 JSON 回答采用确定性唯一提取，冲突或缺字段记格式失败。', '开放交付物先校准裁判并抽检分歧。'],
    boundary: '额外的产品检查不得改写公开基准原始成绩。', sources: scoring,
  },
  'ev.results': {
    ...planned, name: '逐题结果表', kind: '全部尝试留档', icon: ListChecksIcon, runtimeOwner: 'Cogent/evals · TS / Vitest',
    cardPoints: ['有效、超时、无效与未测分列', '单次率、pass@k 与 pass^k 区间', '判分未齐暂缓每成功成本'],
    summary: 'Cogent/evals/ 统计汇总核心（Vitest 回归守护），逐题核对计划数、有效数、补跑和全量开销。',
    responsibilities: ['重复次数不足时披露覆盖率，暂缓整批多次成功指标。', '原始结果、复测与更正记录并存。'],
    boundary: '无效试验不作产品归因，不能隐去失败或缩小分母。', sources: scoring,
  },
  'ev.l': {
    status: 'planned', tone: 'storage', name: '4. 报告与闭环', kind: '输出结论与复测', icon: WorkflowIcon,
    summary: '产出两类独立静态报告，并把异常与退步送回归因、离线复评或下一批定向复跑。',
    responsibilities: ['内部报告负责保留或回退决策。', '公开横评注明方法、模型快照与复现范围。'],
    boundary: '对外发布需另行确认；历史记录不得被新分数覆盖。', sources: goals,
  },
  'ev.l.internal': {
    ...planned, name: '内部改善报告', kind: '改前与改后决策', icon: WorkflowIcon, runtimeOwner: 'Cogent/evals · 静态报告',
    cardPoints: ['按题比较成功、耗时与代价', '输出保留、回退或调查结论', '安全违规独立阻断发布'],
    summary: '同批评估原题、未见变体和相邻回归，用实证决定是否保留本次 Harness 改动。',
    responsibilities: ['记录改动范围与可接受的退步幅度。', '违规独立阻断内部发布。'],
    boundary: '单次通过不能证明稳定改善。', sources: goals,
  },
  'ev.l.public': {
    ...planned, name: '公开横评报告', kind: '可复核专业对比', icon: GlobeIcon, runtimeOwner: '专业横评 · 可对外交付',
    cardPoints: ['注明版本、模型快照与覆盖率', '自行复现与官方收录严格分列', '保留全部失败与配置差异'],
    summary: '按公开基准原生指标出具经得起第三方复核的产品横评报告，随时可按需扩展到官方打榜。',
    responsibilities: ['同模型对照与产品原生体验分开。', '核对许可、脱敏、提交规则和官方收录状态。'],
    boundary: '改编、自选子集或自行复现不代表官方排名。', sources: goals,
  },
  'ev.l.fx': {
    ...planned, name: '归因与复测', kind: '诊断分流与回流', icon: RouteIcon, runtimeOwner: '归因排查 · 回归题库',
    cardPoints: ['先查环境、题目与判分器', '判分错直达离线复评（0 模型费）', '产品错补回归题定向复跑'],
    summary: '先排查测量有效性再核对产品缺陷，形成与原批次关联的最小复测清单。',
    responsibilities: ['用对照实验区分产品与测量问题，允许证据不足。', '判分器更正优先读取冻结证据，产品修复仅重跑受影响回归集。'],
    boundary: '判分错误不能记成产品退步；不强制每批修复一个缺陷。', sources: [...scoring, ...stages],
  },
}

const edge = (title: string, contract: string, rule: string, sources = execution): EdgeDetail => ({
  title, kind: '规划关系', contract, rules: [rule], sources,
})

export const evalEdges: Record<string, EdgeDetail> = {
  'ev.s.priv>ev.gate': edge('定向微批 / 回归', '按改动范围抽取受影响 5–10 题与留出变体，无需全量重跑。', '开发与留出题族分开。', stages),
  'ev.s.pub>ev.gate': edge('无头公开套件', '加载 Terminal-Bench、SkillsBench、SpreadsheetBench 2、MCPMark 等原生套件与评分规则。', '预先登记子集或全集范围。', suites),
  'ev.s.web>ev.gate': edge('网页公开套件', '加载 WebArena-Verified 自托管站点与快照（M3 可选 Online-Mind2Web）。', '还原起始页、登录与隔离代理，禁提前开目标页。', suites),
  'ev.gate>ev.t.ho': edge('无头管道驱动', '通过 Cogent/evals 管道驱动真实构建的 Host，隔离目录与允许环境。', '核实工具、交互、计划与标题策略。'),
  'ev.gate>ev.t.pr': edge('原生对照入口', '使用对照产品原生无头 CLI/SDK 或网页代理（如 Browser Use），接入同一模型端点与起点。', '核实实际模型、权限与差异。'),
  'ev.gate>ev.t.dk': edge('隔离真实窗口', '在隔离桌面还原窗口和站点后由 Electron/Playwright 驱动网页任务。', '保留审批和回读，禁复制本机密文。'),
  'ev.t.ho>ev.g.e': edge('引擎证据与用量', '关联父子回合、工作区终态与原始 JSONL 转录用量。', '等待关联子会话与标题结算。'),
  'ev.t.pr>ev.g.e': edge('对照证据与用量', '按相同格式登记对照方产物、ATIF 轨迹与成本。', '不可观测项标记未知。'),
  'ev.t.dk>ev.g.e': edge('桌面证据与用量', '按题采集截图、操作、HAR 网络证据、终态与用量。', '原始网络记录留在受控域。'),
  'ev.g.e>ev.g.c': edge('交付约束 / 判分费', '双向关联：证据送交独立判分，判分与复评费按评分版本回填计量。', '离线复评不重复计算产品用量。', scoring),
  'ev.g.e>ev.results': edge('全量证据与开销', '按尝试编号登记全部尝试、缺失原因及已发生开销。', '缺价时保留未知。', scoring),
  'ev.g.c>ev.results': edge('原生分与附检', '登记套件得分、专项检查和安全违规。', '逐项标记是否有效。', scoring),
  'ev.results>ev.l.internal': edge('版本对照', '对比改动前后的同批任务。', '同时检查邻近回归场景。', goals),
  'ev.results>ev.l.public': edge('合规可比项', '按公开协议汇总并披露覆盖率与缺失。', '私有题不参与公开横评。', goals),
  'ev.results>ev.l.fx': edge('异常与抽检', '追查无效样本、失败或效率退步。', '成功样本也可抽查。', scoring),
  'ev.l.fx>ev.g.c': edge('冻结证据离线复评', '按原试验编号读取两组冻结产物，换判分器版本后零模型费离线复评。', '不重新运行产品，评分快照与原判定并存。', scoring),
  'ev.l.fx>ev.s': edge('产品修复按来源复跑', '产品修复后按原公开协议或受影响内部回归清单定向复跑。', '新试验关联旧记录，保留未见变体。', stages),
}

export const evalViews: Record<'harnessBenchmark', ModuleDetail> = {
  harnessBenchmark: {
    name: 'Cogent 评测蓝图', kind: '规划草案 · 纯 Agent 能力评测', icon: ListChecksIcon, status: 'planned', showStatus: false,
    summary: '评测工程落在 Cogent/evals/，专注 Agent 能力评测（不纳工程性能）；沿 6 列 3 行对称主干承接内部持续改善与专业横评。',
    responsibilities: [
      '日常改动按 Tier 0（零 token）→ Tier 1（5–10 题定向微批）分层触发；里程碑按需跑公开子集，优先使用本机 Magpie 固定模型。',
      'M0 仅需本机 Node 24；M1+ 跑公开容器套件需装 Docker（Windows 镜像盘须设在 D 盘）及 uv 独立 Python 环境。',
    ],
    boundary: '仅 Cogent 无头引擎、桌面与浏览器是现有产品。评测蓝图尚未启动实施或对外提交；工程性能另行独立评估。',
    comparisons: [
      {
        repo: 'deepseek-harness',
        approach: 'Python SDK 显式指定隔离目录与 BASE_URL，精简配置与完整产品的工具不同。',
        diff: '隔离资料并核对实际装配的工具与权限，可直接作无头对照方。',
      },
      {
        repo: 'zcode',
        approach: '无头 --prompt 命令等待后台工作和通知回合结束后才输出 JSON 摘要。',
        diff: '在任务级核实子会话、标题和写入结束，再冻结产物并可同台对照。',
      },
    ],
    sources: [
      ...section('目标与决策边界'),
      { path: 'reference/deepseek-harness/python/sdk/src/deepseek_harness/client.py', symbol: 'DSH_HOME' },
      { path: 'reference/zcode/apps/zcode-cli/packages/cli/src/prompt-command.ts', symbol: 'waitForHeadlessSettle' },
    ],
    relatedFlows: ['flowWorkspace', 'flowMcp', 'flowSkills', 'flowSubagents', 'flowApproval'],
    verifiedAt: '2026-12-25',
  },
}
