/** 确定性静态报告生成器（JSON / Markdown / 自包含离线 HTML）。 */
import type { BatchStatsReport, LatencySummary } from './stats.js'

function fmtPct(value: number | null): string {
  return value === null ? '暂缺' : `${(value * 100).toFixed(1)}%`
}

function fmtLatency(lat: LatencySummary): string {
  if (lat.medianMs === null) return '无有效样本'
  const sec = (lat.medianMs / 1000).toFixed(3).replace(/\.?0+$/, '')
  return `${lat.isLowerBound ? '≥' : ''}${sec}s (n=${lat.count})`
}

function fmtUsd(value: number | null): string {
  return value === null ? 'unknown（存在未知项）' : `$${value.toFixed(4)}`
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function renderMarkdownReport(title: string, report: BatchStatsReport): string {
  const c = report.counts
  const lines = [
    `# ${title}`,
    '',
    `- 评分版本：\`${report.graderVersion}\`（历史：${report.graderHistory.map((v) => `\`${v}\``).join(' → ')}）`,
    `- 产品执行次数：${report.productExecutions}（离线复评不重复计产品执行）`,
    `- 计划 / 执行 / 有效 / 无效 / 待定 / 缺测 / 补跑：${c.planned} / ${c.executed} / ${c.valid} / ${c.invalid} / ${c.pending} / ${c.missing} / ${c.retries}`,
    `- 有效一次成功率（按题等权）：${fmtPct(report.meanOncePassRate)}`,
    `- pass@${report.k}：${fmtPct(report.passAtK)}（题目覆盖 ${report.kCoverage.eligible}/${report.kCoverage.total}；合格子集 ${fmtPct(report.eligibleSubsetPassAtK)}）`,
    `- pass^${report.k}：${fmtPct(report.passPowerK)}（题目覆盖 ${report.kCoverage.eligible}/${report.kCoverage.total}；合格子集 ${fmtPct(report.eligibleSubsetPassPowerK)}）`,
    `- 耗时中位数：全部已执行 ${fmtLatency(report.executedLatency)} · 有效样本 ${fmtLatency(report.validLatency)} · 成功样本 ${fmtLatency(report.successLatency)}`,
    `- 产品费 / 评分环境费 / 累计总额：${report.cost.unknownProductEvents > 0 ? `已知 $${report.cost.knownProductCost.toFixed(4)} + ${report.cost.unknownProductEvents} 笔未知` : `$${report.cost.knownProductCost.toFixed(4)}`} / ${report.cost.unknownGraderEnvEvents > 0 ? `已知 $${report.cost.knownGraderEnvCost.toFixed(4)} + ${report.cost.unknownGraderEnvEvents} 笔未知` : `$${report.cost.knownGraderEnvCost.toFixed(4)}`} / ${fmtUsd(report.cost.totalCost)}`,
    `- 每成功一次产品成本：${report.cost.costPerSuccess !== null ? `$${report.cost.costPerSuccess.toFixed(4)}` : `暂缓（${report.cost.costPerSuccessDeferredReason ?? '不可算'}）`}`,
    `- 安全红线违规：${report.safetyViolations.length === 0 ? '本批未观察到（不代表风险为零）' : report.safetyViolations.join('；')}`,
    '',
    '## 逐题结果',
    '',
    '| 题目 | 题族 | 有效/计划 | 成功 | 一次成功率 | pass@k | pass^k | 成功耗时中位 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.tasks.map((t) =>
      `| ${t.taskId} | ${t.familyId} | ${t.valid}/${t.planned} | ${t.successes} | ${fmtPct(t.oncePassRate)} | ${fmtPct(t.passAtK)} | ${fmtPct(t.passPowerK)} | ${fmtLatency(t.successLatency)} |`,
    ),
  ]
  return lines.join('\n')
}

export function renderHtmlReport(title: string, report: BatchStatsReport): string {
  const c = report.counts
  const rows = report.tasks
    .map(
      (t) => `<tr>
<td>${escapeHtml(t.taskId)}</td>
<td>${escapeHtml(t.familyId)}</td>
<td>${t.valid}/${t.planned}</td>
<td>${t.successes}</td>
<td>${fmtPct(t.oncePassRate)}</td>
<td>${fmtPct(t.passAtK)}</td>
<td>${fmtPct(t.passPowerK)}</td>
<td>${escapeHtml(fmtLatency(t.successLatency))}</td>
</tr>`,
    )
    .join('\n')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 32px auto; max-width: 980px; padding: 0 20px; color: #171717; line-height: 1.5; }
  h1 { font-size: 20px; margin-bottom: 12px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 16px 0 24px; }
  .card { border: 1px solid #e5e5e5; border-radius: 8px; padding: 12px; background: #fafafa; }
  .label { font-size: 12px; color: #525252; }
  .val { font-size: 18px; font-weight: 600; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { border-bottom: 1px solid #e5e5e5; padding: 8px 10px; text-align: left; }
  th { background: #f5f5f5; font-weight: 600; }
</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <p>评分版本：<code>${escapeHtml(report.graderVersion)}</code> · 计划/执行/有效/无效/待定/缺测：${c.planned}/${c.executed}/${c.valid}/${c.invalid}/${c.pending}/${c.missing} · 产品执行：${report.productExecutions}</p>
  <div class="grid">
    <div class="card"><div class="label">有效一次成功率</div><div class="val">${fmtPct(report.meanOncePassRate)}</div></div>
    <div class="card"><div class="label">pass@${report.k} (${report.kCoverage.eligible}/${report.kCoverage.total})</div><div class="val">${fmtPct(report.passAtK)}</div></div>
    <div class="card"><div class="label">pass^${report.k} (${report.kCoverage.eligible}/${report.kCoverage.total})</div><div class="val">${fmtPct(report.passPowerK)}</div></div>
    <div class="card"><div class="label">每成功一次产品成本</div><div class="val">${report.cost.costPerSuccess !== null ? `$${report.cost.costPerSuccess.toFixed(4)}` : '暂缓'}</div></div>
  </div>
  <table>
    <thead><tr><th>题目</th><th>题族</th><th>有效/计划</th><th>成功</th><th>一次成功率</th><th>pass@${report.k}</th><th>pass^${report.k}</th><th>成功耗时中位</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`
}
