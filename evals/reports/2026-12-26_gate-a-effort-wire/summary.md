# Gate A: Effort Wire-Capture Proof (`2026-12-26_gate-a-effort-wire`)

- **Script**: [`evals/scripts/probe-effort-wire.py`](../../scripts/probe-effort-wire.py)（零付费 Token，本机 SSE mock 网关）
- **Protocol**: 首轮 `HTTP 500`（触发重试）→ 第 2 次首轮 `HTTP 200`（返回 shell 工具调用）→ 第 3 次次轮 `HTTP 200`（携带 `role: tool` 结果）
- **Target Model**: `workbuddy/deepseek-v4.1-flash`
- **Sanitized Scope**: 仅保存请求元数据（`seq`、`http_status`、`model`、`reasoning_effort`、`reasoning`、`thinking`、`enable_thinking`、`tool_count`），不保存凭据、提示正文或思考内容。
- **Raw data**: [`wire-records.json`](wire-records.json)

## Result Summary

| Adapter | Version / Ref | `off` (seq 1 / 2 / 3) | `low` (seq 1 / 2 / 3) | Tools | Status |
| --- | --- | --- | --- | ---: | --- |
| `cogent` (`CogentAgent`) | bundle `68b99a300ccb-pi1.5.2` | `none` / `none` / `none` | **`low` / `low` / `low`** | 28 | PASS |
| `pi` (`PiEvalAgent`) | `1.5.2` | `none` / `none` / `none` | **`low` / `low` / `low`** | 4 | PASS |
| `deepseek-harness` (built-in) | `0.3.0-rc.4` | `null` / `null` / `null`（省略字段） | **`low` / `low` / `low`** | 23 | **`low` PASS**（`off` 未透传） |
| `zcode` (`ZCodeEvalAgent`) | `0.18.4` (`82a618d4`, `providerModelRules`) | `none` / `none` / `none` | **`low` / `low` / `low`** | 20 | PASS（预构建缓存镜像 + `risk-scorer-replay` 全新非 root `setup()` 299.5s 复验通过） |

## Non-Root Verification (`risk-scorer-replay`, `uid=65534(nobody)`, `HOME=/tmp`)

- `cogent`（`CogentAgent`）：通过（root 安装 Node 24 + `/opt/cogent` `a+rX`）。
- `pi`（`PiEvalAgent`）：通过（仅 `chown` 上传的临时 `models.json`）。
- `deepseek-harness`：通过（`setup` 302.1s，`run` 2.5s，3 次请求均为 `reasoning_effort="low"`，`tools=23`；试水 YAML 已放宽 `override_setup_timeout_sec: 900`）。
- `zcode`（`ZCodeEvalAgent`）：通过（全新 `setup` 299.5s，`run` 5.3s，3 次请求均为 `reasoning_effort="low"`，`tools=20`）。

## Key Findings

1. **四组在 `low` 档上全部逐轮一致**：首轮、500 重试、工具结果回填次轮均发送 `reasoning_effort="low"`，`thinking` / `reasoning` / `enable_thinking` 均为空。
2. **旧 900s 探索批（`2026-12-25_tb41-cpu-10x4-900s`）差异根因已坐实**：
   - `cogent` 与 `pi` 旧版缺少 `reasoning: true` 与 `thinkingLevelMap`，请求 `off` 时实际省略字段；
   - `deepseek-harness` 请求 `off` 时省略 `reasoning_effort`（上表 `null`），因此**不能把 `off` 当四组同档基线**；
   - Harbor 原版 `zcode` 无 `providerModelRules` 覆盖，实测默认发送 `reasoning_effort="max"` 与 `thinking={"type":"enabled"}`。
3. **Magpie 模型元数据核对（2026-12-26）**：`GET /v1/models` 显示 `workbuddy/deepseek-v4.1-flash` 支持 `reasoning_levels: ["none","low","high","max"]`，`context_length: 1000000`，`max_output_tokens: 128000`，单价 `prompt=$0.15/1M`、`input_cache_read=$0.003/1M`、`completion=$0.60/1M`。
