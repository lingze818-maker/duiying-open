#!/usr/bin/env node
/**
 * scripts/weekly-report.mjs — 周报（规格 2.4 / 交付基准 D2）。
 *
 * 只做组装，不另算数字：评测段全部取自 evaluate() 的返回（同一批跑批、同一套口径），
 * 逐例差异表直接用 renderDiffTable()，候选与归因直接用 runDoctor() 的 candidates/gaps。
 * 自己算的只有两类盘点——知识条目的审核状态分布、体检项按类型计数，都是读语料现算的库存。
 *
 *   node scripts/weekly-report.mjs --root <运行根> --truth <真值根> --runs <跑批.json>
 *        --version '{"workflow":"…","knowledge":"…","product":"…","run_at":"…"}'
 *        [--decisions <决策.json>] [--failures <失败例.json>] [--report 周报.md]
 *
 * 同一个 --runs 与 --truth 跑两次，周报逐字节一致（没有时间戳，版本由 --version 定）。
 */
import fs from "node:fs";
import { evaluate, renderDiffTable, pct } from "./acceptance-dry-run.mjs";
import { runDoctor } from "../engine/core.mjs";
import { walkMarkdown, readMemoryFile, resolvedRoot, SKIP_DIRS } from "../engine/scan.mjs";
import { reviewStatusOf, REVIEW_STATUSES, isInactiveRelation } from "../engine/lib.mjs";

/** 盘点语料里的知识条目：总数、审核状态分布、关系条目数（含不上检索面的）。 */
export function scanKnowledge({ root, exclude } = {}) {
  const skip = exclude ? new Set([...SKIP_DIRS, ...exclude]) : SKIP_DIRS;
  const rootFwd = resolvedRoot(root);
  const statuses = { draft: 0, pending: 0, approved: 0, rejected: 0, expired: 0 };
  let knowledgeTotal = 0;
  let unknown = 0;
  let relationEntries = 0;
  let inactiveRelations = 0;
  for (const file of walkMarkdown(rootFwd, skip)) {
    const doc = readMemoryFile(rootFwd, file);
    if (!doc) continue;
    if (String(doc.fm.get("entry_kind") ?? "").trim().toLowerCase() !== "knowledge") continue;
    knowledgeTotal += 1;
    const status = reviewStatusOf(doc.fm);
    if (REVIEW_STATUSES.has(status)) statuses[status] += 1;
    else unknown += 1; // 状态值写错的条目：不进 statuses，单独计入 unknown
    if (String(doc.fm.get("relation_type") ?? "").trim()) {
      relationEntries += 1;
      if (isInactiveRelation(doc.fm)) inactiveRelations += 1;
    }
  }
  return { knowledgeTotal, statuses, unknown, relationEntries, inactiveRelations };
}

/** 失败分层：从评测的 rows 统计「没中的原因」。编码命中的行不算失败。 */
export function failureBreakdown(rows) {
  const counts = new Map();
  for (const r of rows || []) {
    if (r.diff_reason === null || r.diff_reason === undefined) continue;
    const key = String(r.diff_reason);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([reason, count]) => ({ reason, count }));
}

/** 体检项按类型计数（doctor 的 report 与两类追加行一起数）。 */
export function doctorSummary(report) {
  const counts = new Map();
  for (const row of report || []) {
    counts.set(row.type, (counts.get(row.type) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([type, count]) => ({ type, count }));
}

/** 候选按四类计数。 */
export function candidateSummary(candidates) {
  const byType = new Map();
  for (const c of candidates || []) byType.set(c.type, (byType.get(c.type) || 0) + 1);
  return {
    total: (candidates || []).length,
    byType: [...byType.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([type, count]) => ({ type, count })),
  };
}

/** 组装周报数据。评测段一次 evaluate、体检段一次 runDoctor，不重复计算。 */
export function buildWeekly({ root, truthRoot, runs, version, decisions, failures, exclude } = {}) {
  const evaluation = evaluate({ truthRoot, runs, version });
  const knowledge = scanKnowledge({ root, exclude });
  const doctor = runDoctor([root], exclude, {
    ...(Array.isArray(decisions) && decisions.length ? { decisions } : {}),
    ...(Array.isArray(failures) && failures.length ? { failures } : {}),
  });
  return {
    version: evaluation.version,
    evaluation,
    knowledge,
    doctorReport: doctor.report,
    doctorSummary: doctorSummary(doctor.report),
    failures: failureBreakdown(evaluation.rows),
    candidates: doctor.candidates ? candidateSummary(doctor.candidates) : null,
    gaps: doctor.gaps ?? null,
  };
}

const GAP_LABELS = {
  miss_all_channels: "任一路都没召回",
  ranked_below_cut: "进了通道、没进池",
  in_pool_not_ranked: "进了池、没排上",
  insufficient_evidence: "证据不足",
  hit: "已经展示",
};

/** 周报 markdown。所有评测数字取自 data.evaluation.metrics，不在这里重算。 */
export function renderWeekly(data) {
  const m = data.evaluation.metrics;
  const v = data.version;
  const k = data.knowledge;
  const lines = [
    "# 周报",
    "",
    `- 版本：workflow=${v.workflow} · knowledge=${v.knowledge} · product=${v.product} · run_at=${v.run_at}`,
    `- 用例数：${data.evaluation.total}（严格口径 ${m.code.top5.total}；剔除 ${data.evaluation.total - m.code.top5.total}）`,
    "",
    "## 一、评测",
    "",
    "| 口径 | Top1 | Top5 |",
    "|---|---:|---:|",
    `| 编码 | ${m.code.top1.hit}/${m.code.top1.total}（${pct(m.code.top1.hit, m.code.top1.total)}） | ${m.code.top5.hit}/${m.code.top5.total}（${pct(m.code.top5.hit, m.code.top5.total)}） |`,
    `| 同物 | ${m.same_item.top1.hit}/${m.same_item.top1.total}（${pct(m.same_item.top1.hit, m.same_item.top1.total)}） | ${m.same_item.top5.hit}/${m.same_item.top5.total}（${pct(m.same_item.top5.hit, m.same_item.top5.total)}） |`,
    `| 业务可替代（单列） | ${m.business_alt.top1.hit}/${m.business_alt.top1.total}（${pct(m.business_alt.top1.hit, m.business_alt.top1.total)}） | ${m.business_alt.top5.hit}/${m.business_alt.top5.total}（${pct(m.business_alt.top5.hit, m.business_alt.top5.total)}） |`,
    "",
    `- 四态：有候选 ${m.states.success_with_candidates} · 暂无可靠推荐 ${m.states.success_no_reliable} · 降级 ${m.states.degraded} · 系统失败 ${m.states.system_failed}`,
    `- 覆盖率 ${m.coverage.with_candidates}/${m.coverage.total}（${pct(m.coverage.with_candidates, m.coverage.total)}）`,
    `- 剔除：真值冲突 ${m.exclusions.truth_conflict} · 重复用例 ${m.exclusions.duplicate_case} · 其它 ${m.exclusions.not_strict_eligible}`,
    "",
    "## 二、失败分层",
    "",
  ];
  if (data.failures.length) {
    lines.push("| 没中的原因 | 例数 |", "|---|---:|", ...data.failures.map(f => `| ${f.reason} | ${f.count} |`));
    const failed = data.failures.reduce((sum, f) => sum + f.count, 0);
    const hit = m.code.top5.hit;
    lines.push("", `- 编码 Top5 命中 ${hit} 例；没中 ${failed} 例（含被剔除的）；另有同物/业务可替代命中但编码不同的，见逐例表。`);
  } else {
    lines.push("- 没有失败例：严格口径内编码全部进了 Top5。");
  }
  lines.push(
    "",
    "## 三、知识",
    "",
    `- 知识条目 ${k.knowledgeTotal} 条：生效 ${k.statuses.approved} · 草稿 ${k.statuses.draft} · 待人审 ${k.statuses.pending} · 否掉 ${k.statuses.rejected} · 已作废 ${k.statuses.expired}${k.unknown ? ` · 状态值不认识 ${k.unknown}` : ""}`,
    `- 关系条目 ${k.relationEntries} 条（其中 ${k.inactiveRelations} 条标了错误或失效，不上检索面）`,
  );
  if (data.candidates) {
    const byType = data.candidates.byType.map(x => `${x.type} ${x.count}`).join(" · ");
    lines.push(`- 本轮知识候选 ${data.candidates.total} 条：${byType || "无"}`);
  } else {
    lines.push("- 本轮没给决策记录，不产知识候选。");
  }
  lines.push(
    "",
    "## 四、体检",
    "",
  );
  if (data.doctorSummary.length) {
    lines.push("| 体检项 | 条数 |", "|---|---:|", ...data.doctorSummary.map(x => `| ${x.type} | ${x.count} |`));
  } else {
    lines.push("- 体检通过，无警示项。");
  }
  if (data.gaps) {
    const c = data.gaps.counts;
    lines.push(
      "",
      `- 召回归因 ${data.gaps.total} 条：任一路都没召回 ${c.miss_all_channels} · 进了通道没进池 ${c.ranked_below_cut} · 进了池没排上 ${c.in_pool_not_ranked} · 证据不足 ${c.insufficient_evidence}${c.hit ? ` · 已经展示 ${c.hit}` : ""}`,
    );
    if (data.gaps.rows.length) {
      lines.push("", "| 用例 | 分类 | 原因 |", "|---|---|---|", ...data.gaps.rows.map(g => `| ${g.case_id || "—"} | ${GAP_LABELS[g.gap] || g.gap} | ${g.reason} |`));
    }
  }
  lines.push(
    "",
    "## 五、逐例差异",
    "",
    "排名在完整候选里算，表里只展示前五个候选。差异原因一栏：编码命中的行记「—」，其余写没中的原因，被剔除的行写剔除原因。",
    "",
    ...renderDiffTable(data.evaluation),
    "",
  );
  if (data.evaluation.orphan_runs.length) {
    lines.push(`> 有 ${data.evaluation.orphan_runs.length} 条跑批没有对应真值，已忽略。`, "");
  }
  return lines.join("\n");
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) { throw new Error(`读不了${what}：${err.message}`); }
}

async function main() {
  const root = arg("--root");
  const truthRoot = arg("--truth");
  const runsFile = arg("--runs");
  const versionArg = arg("--version");
  const reportFile = arg("--report");
  if (!root || !truthRoot || !runsFile) {
    process.stderr.write("用法：node scripts/weekly-report.mjs --root <运行根> --truth <真值根> --runs <跑批.json> --version <json> [--decisions <f>] [--failures <f>] [--report 周报.md]\n");
    process.exitCode = 1;
    return;
  }
  let version;
  if (versionArg) {
    const raw = versionArg.trim().startsWith("{") ? versionArg : fs.readFileSync(versionArg, "utf8");
    try { version = JSON.parse(raw); }
    catch (err) { throw new Error(`--version 不是合法 JSON：${err.message}`); }
  }
  const runs = readJson(runsFile, "跑批");
  const decisionsFile = arg("--decisions");
  const failuresFile = arg("--failures");
  const decisions = decisionsFile ? (() => { const p = readJson(decisionsFile, "决策记录"); return Array.isArray(p) ? p : p?.decisions; })() : [];
  const failures = failuresFile ? (() => { const p = readJson(failuresFile, "失败例"); return Array.isArray(p) ? p : p?.cases; })() : [];
  const data = buildWeekly({ root, truthRoot, runs, version, decisions, failures });
  const md = renderWeekly(data);
  process.stdout.write(md);
  if (reportFile) fs.writeFileSync(reportFile, md, "utf8");
  if (!data.evaluation.ok) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/weekly-report.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`weekly-report: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
