# Cogent Evals (`Cogent/evals/`)

Cogent-harness-benchmark 的独立评测工程，不打进 Electron 发行包。

## 目录说明

- `src/types.ts`：版本化任务、证据、计费、判分与预算数据契约
- `src/env-isolation.ts`：空环境白名单构造与合成标记泄露检测
- `src/cogent-runner.ts`：唯一无头管道驱动（经 stdio JSON-RPC 启动真实 `out/main/host.js`）
- `src/billing.ts`：原始 pi JSONL（主会话 + 子会话）计量真源与 `autoContinueCount` 解析
- `src/stats.ts`：确定性统计核（`pass@k`、`pass^k`、覆盖率门槛、耗时下界、每成功成本暂缓、离线复评快照、题族重采样区间）
- `src/json-extract.ts`：零 LLM 确定性 JSON 回答提取器
- `src/budget.ts`：派发前预算守卫
- `src/report.ts`：Markdown 与自包含离线 HTML 报告渲染
- `src/mock-endpoint.ts`：本地回环 OpenAI 兼容 SSE 模拟端点（M0 零 Token）
- `tests/`：M0 离线退出清单全部回归测试（不消耗 Token、无需 Docker）

## 常用命令（M0，仅需 Node 24）

```powershell
npm --prefix evals run typecheck
npm --prefix evals run build
npm --prefix evals test
```

单次无头试验驱动入口（构建后，配置 JSON 从 stdin 或 `--spec=<path>` 传入，敏感凭据只进内存握手）：

```powershell
node evals/dist/cogent-runner.js --spec=path/to/trial.json
```

## M1 公开无头基准准备（D 盘 Docker + Harbor）

本机 `C:` 盘仅余约 20 GB，`D:` 盘空余约 700 GB；CPU（i7-12650H）已开启硬件虚拟化，但当前非管理员会话无法直接启用 WSL2 与安装 Docker Desktop，需以**管理员 PowerShell**手动执行：

1. **启用 WSL2（完成后按提示重启电脑）**：
   ```powershell
   wsl --install --no-distribution
   ```
2. **安装 Docker Desktop 到 D 盘（避开 C 盘）**：
   先下载 Docker Desktop 安装包，然后在管理员 PowerShell 指定安装路径与 WSL 数据盘到 `D:\Docker`：
   ```powershell
   New-Item -ItemType Directory -Force -Path D:\Docker\app, D:\Docker\wsl, D:\Docker\data | Out-Null
   Start-Process -Wait -FilePath .\DockerDesktopInstaller.exe -ArgumentList `
     "install", "--accept-license", `
     "--installation-dir=D:\Docker\app", `
     "--wsl-default-data-root=D:\Docker\wsl"
   ```
   安装完成后在 Docker Desktop `Settings → Resources → Disk image location` 再次确认路径在 `D:\`。
3. **验证 Docker 与已预装的 Harbor 环境（`evals\.venv-harbor` 已装 `harbor==0.31.0`）**：
   ```powershell
   docker version
   .\evals\.venv-harbor\Scripts\harbor.exe --version
   ```
   表格基准（SpreadsheetBench 2 Verified）后续单独使用 `evals\.venv-spreadsheet`（Python 3.13 + `harbor==0.25.0`），技能基准（SkillsBench 1.1）单独使用 `evals\.venv-skills`（Python 3.12 + `benchflow>=0.6.3,<0.7`）。
4. **访问本机 Magpie 模型中转**：
   Docker 容器内通过 `http://host.docker.internal:<port>/v1` 访问宿主机回环上的 Magpie 固定模型 ID（禁用动态路由）。

大体积跑批证据与虚拟环境不入库（已由根目录 `.gitignore` 忽略 `evals/dist/`、`evals/runs/`）。
