#!/usr/bin/env node
/**
 * scripts/acceptance-dry-run.mjs — 验收跑法与评测跑批。
 *
 * 两种模式：
 * 1. 题单模式（原有）：用一份本地题单对一个记忆根跑上浮，记录命中预期文件或正确说明未命中。
 * 2. 评测模式（第 3 步新增）：拿「工作流冻结输出 + 真值根」算编码/同物双口径、四态与覆盖率，
 *    并出逐例差异表。真值根与运行根必须分开（见 docs/specs/enterprise-eval-loop.md）。
 *
 *   node scripts/acceptance-dry-run.mjs --questions <题单.json> --root <记忆根> [--out 报告.json]
 *   node scripts/acceptance-dry-run.mjs --root <运行根或留空> --truth <真值根> --runs <跑批.json>
 *        --version '{"workflow":"w1","knowledge":"k1","product":"p1","run_at":"2026-12-07"}' [--report 报告.md]
 *
 * 题单：{ "questions": [ { "id", "query", "expect": "hit"|"miss", "path"? } ] }
 * 跑批：{ "runs": [ { "case_id", "candidates": ["码1","码2"], "state"? } ] }
 *   state 取 success_with_candidates / success_no_reliable / degraded / system_failed；
 *   缺省时按候选是否为空推断。
 * 真值根：一夹 .md，frontmatter 至少含
 *   entry_kind: truth / case_id / truth_code / strict_eligible（缺省 true）
 *   可选 same_item（逗号分隔，计入同物）/ pack_diff / business_alt / exclusion_reason。
 * 题单与真值都留在本机。不要把题库或真实数据提交进仓库。
 */
import fs from "node:fs";
import { search } from "../engine/core.mjs";
import { resolvedRoot, walkMarkdown, readMemoryFile } from "../engine/scan.mjs";

export async function runAcceptance({ root, questions, truthRoot, runs, version, limit = 10 } = {}) {
  // 评测模式：给了真值根或跑批就走双口径；题单模式保持不变。
  if (truthRoot || runs) return evaluate({ truthRoot, runs, version });

  const rootArg = root == null ? "" : String(root).trim();
  if (!rootArg) throw new Error("root 不能为空");
  const itemsIn = normalizeQuestions(questions);
  const items = [];
  for (const q of itemsIn) {
    const keywords = q.query.split(/[,，]/).map(part => part.trim()).filter(Boolean);
    const result = search({
      roots: [rootArg],
      keywords,
      queryText: q.query,
      limit,
    });
    const paths = result.results.map(item => item.path);
    const empty = result.total === 0 && result.results.length === 0;
    const explained = q.expect === "miss" && empty;
    const pass = q.expect === "hit" ? paths.includes(q.path) : explained;
    items.push({
      id: q.id,
      query: q.query,
      expect: q.expect,
      ...(q.path ? { path: q.path } : {}),
      paths,
      pass,
      ...(q.expect === "miss" ? { explained } : {}),
      ...(empty ? { note: "没有命中的记忆。" } : {}),
    });
  }
  const passed = items.filter(item => item.pass).length;
  return {
    ok: passed === items.length,
    total: items.length,
    passed,
    failed: items.length - passed,
    items,
  };
}

// ---- 评测模式：冻结输出 × 真值根 → 双口径 + 四态 + 逐例差异 ----

const STATES = new Set(["success_with_candidates", "success_no_reliable", "degraded", "system_failed"]);

function splitCodes(value) {
  return String(value ?? "")
    .split(/[,，]/)
    .map(s => s.trim())
    .filter(Boolean);
}

/** 读真值根：一夹 `.md`，`entry_kind: truth`。真值必须与运行根分开。 */
export function readTruthRoot(truthRoot) {
  const arg = truthRoot == null ? "" : String(truthRoot).trim();
  if (!arg) throw new Error("truthRoot 不能为空");
  const rootFwd = resolvedRoot(arg);
  const truths = new Map();
  for (const file of walkMarkdown(rootFwd, undefined)) {
    const doc = readMemoryFile(rootFwd, file);
    if (!doc) continue;
    if (String(doc.fm.get("entry_kind") ?? "").trim().toLowerCase() !== "truth") {
      throw new Error(`真值根里出现非真值条目：${doc.rel}（entry_kind 必须是 truth）`);
    }
    const caseId = String(doc.fm.get("case_id") ?? "").trim();
    const truthCode = String(doc.fm.get("truth_code") ?? "").trim();
    if (!caseId) throw new Error(`真值条目缺 case_id：${doc.rel}`);
    if (!truthCode) throw new Error(`真值条目缺 truth_code：${doc.rel}`);
    if (truths.has(caseId)) throw new Error(`真值里 case_id 重复：${caseId}`);
    const strictRaw = String(doc.fm.get("strict_eligible") ?? "true").trim().toLowerCase();
    truths.set(caseId, {
      case_id: caseId,
      truth_code: truthCode,
      strict_eligible: strictRaw !== "false",
      exclusion_reason: String(doc.fm.get("exclusion_reason") ?? "").trim(),
      same_item: splitCodes(doc.fm.get("same_item")),
      pack_diff: splitCodes(doc.fm.get("pack_diff")),
      business_alt: splitCodes(doc.fm.get("business_alt")),
      source: doc.rel,
    });
  }
  if (!truths.size) throw new Error("真值根里没有条目");
  return truths;
}

function normalizeRuns(runs) {
  const list = Array.isArray(runs) ? runs : runs?.runs;
  if (!Array.isArray(list) || !list.length) throw new Error("跑批结果需要 runs 数组");
  const map = new Map();
  for (const item of list) {
    const caseId = String(item?.case_id ?? "").trim();
    if (!caseId) throw new Error("跑批条目缺 case_id");
    if (map.has(caseId)) throw new Error(`跑批里 case_id 重复：${caseId}`);
    const raw = Array.isArray(item.candidates) ? item.candidates : [];
    const candidates = raw.map(c => typeof c === "string" ? c : String(c?.code ?? ""))
      .map(c => c.trim())
      .filter(Boolean);
    const declared = String(item.state ?? "").trim();
    if (declared && !STATES.has(declared)) throw new Error(`未知的 state：${declared}`);
    const state = declared || (candidates.length ? "success_with_candidates" : "success_no_reliable");
    map.set(caseId, { case_id: caseId, candidates, state });
  }
  return map;
}

function requireVersion(version) {
  const keys = ["workflow", "knowledge", "product", "run_at"];
  if (!version || typeof version !== "object" || Array.isArray(version)) {
    throw new Error(`评测需要版本号：${keys.join(" / ")}`);
  }
  const missing = keys.filter(k => !String(version[k] ?? "").trim());
  if (missing.length) throw new Error(`版本号缺字段：${missing.join("、")}`);
  return Object.fromEntries(keys.map(k => [k, String(version[k])]));
}

function rankOf(candidates, code) {
  const idx = candidates.indexOf(code);
  return idx < 0 ? null : idx + 1;
}

/** 给定真值集合与跑批结果，算双口径指标与逐例差异。 */
export function evaluate({ truthRoot, runs, version } = {}) {
  const truths = readTruthRoot(truthRoot);
  const runMap = normalizeRuns(runs);
  const ver = requireVersion(version);

  const missing = [...truths.keys()].filter(id => !runMap.has(id));
  if (missing.length) throw new Error(`这些用例没有跑批结果：${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}`);

  const rows = [];
  for (const t of truths.values()) {
    const run = runMap.get(t.case_id);
    const top = run.candidates.slice(0, 5);
    const listed = [...new Set([t.truth_code, ...t.same_item, ...t.pack_diff])];
    // 排名在完整候选里算（才能识别「进池但排丢」），展示只取前五。
    const codeRank = rankOf(run.candidates, t.truth_code);
    let sameRank = null;
    for (const code of listed) {
      const r = rankOf(run.candidates, code);
      if (r && (sameRank === null || r < sameRank)) sameRank = r;
    }
    const row = {
      case_id: t.case_id,
      state: run.state,
      candidates: top,
      truth_code: t.truth_code,
      business_alt: t.business_alt,
      strict_eligible: t.strict_eligible,
      exclusion_reason: t.exclusion_reason,
      code_rank: codeRank,
      same_item_rank: sameRank,
      code_hit_top1: codeRank === 1,
      code_hit_top5: codeRank != null && codeRank <= 5,
      same_item_hit_top1: sameRank === 1,
      same_item_hit_top5: sameRank != null && sameRank <= 5,
      diff_reason: null,
    };
    row.diff_reason = diffReason(row);
    rows.push(row);
  }

  const eligible = rows.filter(r => r.strict_eligible);
  const count = (list, pred) => list.filter(pred).length;
  const metrics = {
    code: {
      top1: { hit: count(eligible, r => r.code_hit_top1), total: eligible.length },
      top5: { hit: count(eligible, r => r.code_hit_top5), total: eligible.length },
    },
    same_item: {
      top1: { hit: count(eligible, r => r.same_item_hit_top1), total: eligible.length },
      top5: { hit: count(eligible, r => r.same_item_hit_top5), total: eligible.length },
    },
    coverage: {
      with_candidates: count(rows, r => r.state === "success_with_candidates"),
      total: rows.length,
    },
    states: {
      success_with_candidates: count(rows, r => r.state === "success_with_candidates"),
      success_no_reliable: count(rows, r => r.state === "success_no_reliable"),
      degraded: count(rows, r => r.state === "degraded"),
      system_failed: count(rows, r => r.state === "system_failed"),
    },
    exclusions: {
      truth_conflict: count(rows, r => !r.strict_eligible && r.exclusion_reason === "truth_conflict"),
      duplicate_case: count(rows, r => !r.strict_eligible && r.exclusion_reason === "duplicate_case"),
      not_strict_eligible: count(rows, r => !r.strict_eligible && !r.exclusion_reason),
    },
  };
  const orphan = [...runMap.keys()].filter(id => !truths.has(id));
  return {
    mode: "evaluation",
    ok: metrics.states.system_failed === 0,
    version: ver,
    total: rows.length,
    metrics,
    orphan_runs: orphan,
    rows,
  };
}

function diffReason(row) {
  if (!row.strict_eligible) return row.exclusion_reason || "not_strict_eligible";
  if (row.state === "system_failed") return "系统失败";
  if (row.state === "degraded") return "降级返回";
  if (row.state === "success_no_reliable") return "无可靠推荐";
  if (row.code_hit_top5) return null;
  if (row.same_item_hit_top5) return "同物命中、编码不同";
  if (row.code_rank != null && row.code_rank > 5) return "进池排丢";
  return "未进池";
}

function pct(hit, total) {
  if (!total) return "—";
  return `${(hit / total * 100).toFixed(1)}%`;
}

/** 评测报告 markdown：版本、指标、四态、逐例差异。 */
export function renderReport(result) {
  const m = result.metrics;
  const v = result.version;
  const lines = [
    "# 评测回归表",
    "",
    `- 版本：workflow=${v.workflow} · knowledge=${v.knowledge} · product=${v.product} · run_at=${v.run_at}`,
    `- 用例数：${result.total}（严格口径 ${m.code.top5.total}；剔除 ${result.total - m.code.top5.total}）`,
    "",
    "## 双口径",
    "",
    "| 口径 | Top1 | Top5 |",
    "|---|---:|---:|",
    `| 编码 | ${m.code.top1.hit}/${m.code.top1.total}（${pct(m.code.top1.hit, m.code.top1.total)}） | ${m.code.top5.hit}/${m.code.top5.total}（${pct(m.code.top5.hit, m.code.top5.total)}） |`,
    `| 同物 | ${m.same_item.top1.hit}/${m.same_item.top1.total}（${pct(m.same_item.top1.hit, m.same_item.top1.total)}） | ${m.same_item.top5.hit}/${m.same_item.top5.total}（${pct(m.same_item.top5.hit, m.same_item.top5.total)}） |`,
    "",
    "## 四态与覆盖",
    "",
    `- 有候选 ${m.states.success_with_candidates} · 暂无可靠推荐 ${m.states.success_no_reliable} · 降级 ${m.states.degraded} · 系统失败 ${m.states.system_failed}`,
    `- 覆盖率 ${m.coverage.with_candidates}/${m.coverage.total}（${pct(m.coverage.with_candidates, m.coverage.total)}）`,
    `- 剔除：真值冲突 ${m.exclusions.truth_conflict} · 重复用例 ${m.exclusions.duplicate_case} · 其它 ${m.exclusions.not_strict_eligible}`,
    "",
    "## 逐例差异",
    "",
    "| 用例 | 状态 | Top5 | 真值 | 编码 | 同物 | 差异原因 |",
    "|---|---|---|---|---|---|---|",
    ...result.rows.map(r => `| ${r.case_id} | ${r.state} | ${r.candidates.join(" / ") || "—"} | ${r.truth_code} | ${r.code_hit_top5 ? (r.code_rank === 1 ? "Top1" : `Top${r.code_rank}`) : "未中"} | ${r.same_item_hit_top5 ? (r.same_item_rank === 1 ? "Top1" : `Top${r.same_item_rank}`) : "未中"} | ${r.diff_reason ?? "—"} |`),
    "",
  ];
  if (result.orphan_runs.length) lines.push(`> 有 ${result.orphan_runs.length} 条跑批没有对应真值，已忽略。`, "");
  return lines.join("\n");
}

function normalizeQuestions(questions) {  if (!Array.isArray(questions) || questions.length === 0) throw new Error("题单是空的");
  return questions.map((q, index) => {
    const id = String(q?.id ?? index + 1);
    const query = String(q?.query ?? "").trim();
    if (!query) throw new Error(`题目 ${id} 缺少 query`);
    const expect = String(q?.expect ?? "");
    if (expect !== "hit" && expect !== "miss") throw new Error(`题目 ${id} 的 expect 只能是 hit 或 miss`);
    const file = q?.path == null ? "" : String(q.path).trim();
    if (expect === "hit" && !file) throw new Error(`题目 ${id} 期望命中但没有 path`);
    return { id, query, expect, path: file };
  });
}

function readQuestions(file) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) { throw new Error(`无法读取题单：${err.message}`); }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
  throw new Error("题单需要 questions 数组");
}

function arg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1 || index + 1 >= process.argv.length) return "";
  return process.argv[index + 1];
}

async function main() {
  const truthRoot = arg("--truth");
  const runsFile = arg("--runs");
  const reportFile = arg("--report");
  // 评测模式：真值根 + 跑批 + 版本，出双口径与逐例差异表。
  if (truthRoot || runsFile) {
    if (!truthRoot || !runsFile) {
      process.stderr.write("评测模式需要同时给 --truth <真值根> 与 --runs <跑批.json>\n");
      process.exitCode = 1;
      return;
    }
    let version;
    const versionArg = arg("--version");
    if (versionArg) {
      const raw = versionArg.trim().startsWith("{") ? versionArg : fs.readFileSync(versionArg, "utf8");
      try { version = JSON.parse(raw); }
      catch (err) { throw new Error(`--version 不是合法 JSON：${err.message}`); }
    }
    let runs;
    try { runs = JSON.parse(fs.readFileSync(runsFile, "utf8")); }
    catch (err) { throw new Error(`无法读取跑批：${err.message}`); }
    const result = evaluate({ truthRoot, runs, version });
    const md = renderReport(result);
    process.stdout.write(md);
    if (reportFile) fs.writeFileSync(reportFile, md, "utf8");
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const questionsFile = arg("--questions");
  const root = arg("--root");
  const out = arg("--out");
  if (!questionsFile || !root) {
    process.stderr.write("用法：node scripts/acceptance-dry-run.mjs --questions <题单.json> --root <记忆根> [--out 报告.json]\n");
    process.stderr.write("      或：--truth <真值根> --runs <跑批.json> --version <json> [--report 报告.md]\n");
    process.exitCode = 1;
    return;
  }
  const questions = readQuestions(questionsFile);
  if (questions.length < 20 || questions.length > 30) {
    process.stderr.write(`题单 ${questions.length} 题。练习跑建议 20 到 30 题。\n`);
  }
  const report = await runAcceptance({ root, questions });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  process.stdout.write(text);
  if (out) fs.writeFileSync(out, text, "utf8");
  if (!report.ok) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/acceptance-dry-run.mjs");
if (invoked) {
  main().then(
    () => process.exit(process.exitCode || 0),
    err => {
      process.stderr.write(`acceptance: ${err && err.message ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
