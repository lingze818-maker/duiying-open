#!/usr/bin/env node
/**
 * scripts/metrics-report.mjs — 对影构件指标报告（对齐稿 v0.2 的 14 条）。
 *
 * 只评对影自己：指标的分子分母都以对影的输入/输出为准，真值取业务金标，
 * 不需要上游系统上线、不需要采购采纳记录。口径定义见 docs/specs/enterprise-eval-loop.md 2.7。
 *
 * 复用现有件，不另算第二遍：
 * - 召回组 S1–S4：直接用 `evaluate()` 的 metrics 与 rows（真值+跑批的同一套算法）。
 * - 采信/时效组 K1–K2、T1–T2：扫根把候选码映射回条目（`material_code` 或 `code`），
 *   再看条目自己的 frontmatter。
 * - 闭环组 L1：`scanKnowledge()`（周报用的同一个）。
 * - 权限 E2：`resolveUserLibs()`（企业服务的同一道闸）。
 *
 * 缺什么就标 `no-data` 并说缺什么，不拿 0 冒充达标。
 *
 *   node scripts/metrics-report.mjs --root <语料根> --truth <真值根> --runs <跑批.json> \
 *        --version '{"workflow":"…","knowledge":"…","product":"…","run_at":"…"}' \
 *        [--before <前一批.json>] [--ingest-log <勘误日志.json>] [--timings <计时.json>] \
 *        [--config <workspace.json>] [--strata <分组表.json>] [--json] [--report <out.md>]
 */
import fs from "node:fs";
import { evaluate } from "./acceptance-dry-run.mjs";
import { scanKnowledge } from "./weekly-report.mjs";
import { walkMarkdown, readFrontmatterOnly, resolvedRoot, SKIP_DIRS } from "../engine/scan.mjs";
import { reviewStatusOf, isSuppressed, isInactiveRelation } from "../engine/lib.mjs";
import { resolveUserLibs, isTruthLib } from "../engine/authz.mjs";

/** 根里条目索引：候选码 → 条目；以及全量条目（判取代链用）。 */
function scanEntries(root, exclude) {
  const rootFwd = resolvedRoot(root);
  const skip = exclude ? new Set([...SKIP_DIRS, ...exclude]) : SKIP_DIRS;
  const byCode = new Map();
  const relSet = new Set();
  const entries = [];
  for (const file of walkMarkdown(rootFwd, skip)) {
    const fm = readFrontmatterOnly(file);
    const rel = String(file).replace(/\\/g, "/").replace(rootFwd + "/", "");
    const code = String(fm.get("material_code") ?? fm.get("code") ?? "").trim().toLowerCase();
    const item = { rel, fm };
    entries.push(item);
    relSet.add(rel);
    if (code && !byCode.has(code)) byCode.set(code, item);
  }
  return { byCode, relSet, entries };
}

/** 一条「采购事实」算不算已确认：显式确认标记，或条目性质本来就是采购事实。 */
function isConfirmed(fm) {
  if (String(fm.get("confirmed") ?? "").toLowerCase() === "true") return true;
  const kind = String(fm.get("entry_kind") ?? "").trim().toLowerCase();
  return kind === "product";
}

function isSilent(fm) {
  return String(fm.get("suppress") ?? "").toLowerCase() === "true" || isInactiveRelation(fm);
}

const TARGETS = {
  min: (id, group, name, num, den, min, note) => ({ id, group, name, num, den, min, note }),
  max: (id, group, name, num, den, max, note) => ({ id, group, name, num, den, max, note }),
  info: (id, group, name, num, den, note) => ({ id, group, name, num, den, min: null, max: null, note }),
};

/** 算一条指标：分母为 0 时 no-data；没有达标线时 info。 */
function make(spec) {
  const base = {
    id: spec.id, group: spec.group, name: spec.name,
    numerator: spec.num, denominator: spec.den,
    target: spec.min != null ? { min: spec.min } : (spec.max != null ? { max: spec.max } : null),
  };
  if (!spec.den) return { ...base, value: null, status: "no-data", note: spec.note || "分母为 0，缺数据" };
  const value = spec.num / spec.den;
  if (!base.target) return { ...base, value, status: "info", note: spec.note || "" };
  const ok = base.target.min != null ? value >= base.target.min : value <= base.target.max;
  return { ...base, value, status: ok ? "pass" : "fail", note: spec.note || "" };
}

const pct = (a, b) => (b ? `${a}/${b}` : `${a}/0`);

/**
 * 生成指标报告。
 * @param {object} p
 * @param {string} p.root 语料根
 * @param {string} p.truthRoot 真值根
 * @param {{runs: object[]}} p.runs 跑批（{ case_id, candidates, state }）
 * @param {object} p.version 跑批标识（workflow/knowledge/product/run_at）
 * @param {object[]} [p.before] 生效前的一批跑批（算 L2 增益）
 * @param {object[]} [p.ingestLog] 勘误日志（{ action, target, ok, still_returned, by, at }）
 * @param {number[]} [p.timings] 检索耗时样本（毫秒）
 * @param {object} [p.config] 权限表（算 E2）
 * @param {number} [p.p95Target] P95 达标线（毫秒），不给则只记录
 * @param {string[]} [p.exclude] 排除目录
 */
export function buildMetrics(p = {}) {
  const { root, truthRoot, runs, version, before, ingestLog, timings, config, p95Target, exclude, strata, allowIncompleteVersion } = p;
  const evaluation = evaluate({ truthRoot, runs, version, allowIncompleteVersion: allowIncompleteVersion === true });
  const knowledge = scanKnowledge({ root, exclude });
  const { byCode, relSet, entries } = scanEntries(root, exclude);

  const eligible = evaluation.rows.filter(r => r.strict_eligible);
  const top5Codes = [];
  for (const row of evaluation.rows) for (const c of row.candidates.slice(0, 5)) top5Codes.push(String(c));
  const hitEntries = top5Codes.map(c => byCode.get(c.toLowerCase())).filter(Boolean);
  const unlinked = top5Codes.length - hitEntries.length;

  const items = [];

  // 召回组：直接用 evaluate 的口径，不重算。
  const sm = evaluation.metrics.same_item;
  items.push(make(TARGETS.min("S1", "召回", "同物 Top1", sm.top1.hit, sm.top1.total, 0.65)));
  items.push(make(TARGETS.min("S2", "召回", "同物 Top5", sm.top5.hit, sm.top5.total, 0.85)));
  items.push(make(TARGETS.min("S3", "召回", "召回覆盖率", evaluation.metrics.coverage.with_candidates, evaluation.metrics.coverage.total, 0.90)));
  const notInPool = eligible.filter(r => r.same_item_rank == null).length;
  const noReliable = eligible.filter(r => r.state === "success_no_reliable").length;
  items.push(make(TARGETS.max("S4", "召回", "未进池率", notInPool, eligible.length, null,
    `同物码没进候选数组；其中「无可靠推荐」${noReliable} 例`)));

  // 采信组：候选码能映射到条目才谈得上采信。分母是候选出现次数（每次查询的前五条各计一次）。
  const perHit = "分母为候选出现次数（每次查询的前五条各计一次）";
  const confirmed = hitEntries.filter(e => isConfirmed(e.fm)).length;
  items.push(make(TARGETS.min("K1", "采信", "已确认来源占比", confirmed, hitEntries.length, 1,
    `${perHit}${unlinked ? `；另有 ${unlinked} 个候选码在根里找不到条目` : ""}`)));
  const unconfirmedKnowledge = hitEntries.filter(e => {
    const kind = String(e.fm.get("entry_kind") ?? "").trim().toLowerCase();
    return kind === "knowledge" && reviewStatusOf(e.fm) !== "approved";
  }).length;
  items.push(make(TARGETS.max("K2", "采信", "未确认混入率", unconfirmedKnowledge, hitEntries.length, 0, perHit)));

  // 时效组
  const silentTotal = entries.filter(e => isSilent(e.fm)).length;
  const silentLeaked = hitEntries.filter(e => isSilent(e.fm)).length;
  items.push(silentTotal
    ? make(TARGETS.min("T1", "时效", "沉默与作废剔除率", silentTotal - silentLeaked, silentTotal, 1))
    : { id: "T1", group: "时效", name: "沉默与作废剔除率", numerator: 0, denominator: 0, value: null, target: { min: 1 }, status: "no-data", note: "根里没有沉默/作废条目，无法判定" });
  const superseded = entries.filter(e => String(e.fm.get("superseded_by") ?? "").trim());
  const traceable = superseded.filter(e => relSet.has(String(e.fm.get("superseded_by")).replace(/\\/g, "/"))).length;
  items.push(superseded.length
    ? make(TARGETS.min("T2", "时效", "取代链可追溯率", traceable, superseded.length, 1))
    : { id: "T2", group: "时效", name: "取代链可追溯率", numerator: 0, denominator: 0, value: null, target: { min: 1 }, status: "no-data", note: "根里没有被取代条目" });

  // 勘误组：要日志，没给就明说。
  const log = Array.isArray(ingestLog) ? ingestLog : null;
  const corrections = log ? log.filter(e => e?.action === "correction" || e?.action === "removal") : null;
  if (!corrections || !corrections.length) {
    items.push({ id: "W1", group: "勘误", name: "旧卡退出率", numerator: 0, denominator: 0, value: null, target: { min: 1 }, status: "no-data", note: "没给 --ingest-log，缺勘误记录" });
    items.push({ id: "W2", group: "勘误", name: "留痕覆盖率", numerator: 0, denominator: 0, value: null, target: { min: 1 }, status: "no-data", note: "没给 --ingest-log，缺勘误记录" });
  } else {
    const exited = corrections.filter(e => e.ok === true && e.still_returned !== true).length;
    items.push(make(TARGETS.min("W1", "勘误", "旧卡退出率", exited, corrections.length, 1)));
    const traced = corrections.filter(e => String(e.by ?? "").trim() && String(e.at ?? "").trim() && String(e.target ?? "").trim()).length;
    items.push(make(TARGETS.min("W2", "勘误", "留痕覆盖率", traced, corrections.length, 1)));
  }

  // 闭环组
  items.push(make(TARGETS.info("L1", "闭环", "知识卡生效率", knowledge.statuses.approved, knowledge.knowledgeTotal,
    "只记录不设线——产出量不是能力，质量才是")));
  if (Array.isArray(before) && before.length) {
    const prev = evaluate({ truthRoot, runs: before, version, allowIncompleteVersion: allowIncompleteVersion === true });
    const delta = sm.top5.hit - prev.metrics.same_item.top5.hit;
    items.push({
      id: "L2", group: "闭环", name: "生效增益（同物 Top5 例数差）",
      numerator: delta, denominator: null, value: delta,
      target: { min: 1 }, status: delta > 0 ? "pass" : "info",
      note: `生效前 ${prev.metrics.same_item.top5.hit} 例 → 现在 ${sm.top5.hit} 例`,
    });
  } else {
    items.push({ id: "L2", group: "闭环", name: "生效增益（同物 Top5 例数差）", numerator: null, denominator: null, value: null, target: { min: 1 }, status: "no-data", note: "没给 --before，缺生效前的同批跑批" });
  }

  // 工程组
  const samples = Array.isArray(timings) ? timings.filter(t => Number.isFinite(t)) .sort((a, b) => a - b) : [];
  if (samples.length >= 5) {
    const idx = Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1);
    const p95 = samples[idx];
    items.push(make(p95Target ? TARGETS.max("E1", "工程", "检索 P95 延迟（ms）", p95, 1, p95Target) : TARGETS.info("E1", "工程", "检索 P95 延迟（ms）", p95, 1, "只记录，达标线待定")));
  } else {
    items.push({ id: "E1", group: "工程", name: "检索 P95 延迟（ms）", numerator: null, denominator: null, value: null, target: null, status: "no-data", note: "计时样本少于 5 个，缺 --timings" });
  }
  if (config && typeof config === "object") {
    const truthLibs = Object.keys(config.libs ?? {}).filter(name => isTruthLib(name, config));
    let leaks = 0;
    for (const user of Object.keys(config.users ?? {})) {
      const libs = resolveUserLibs(user, config);
      if (libs.some(name => truthLibs.includes(name))) leaks += 1;
    }
    items.push(make(TARGETS.max("E2", "工程", "权限隔离（越权用户数）", leaks, Math.max(1, Object.keys(config.users ?? {}).length), 0, truthLibs.length ? `真值库 ${truthLibs.length} 个` : "配置里没有真值库")));
  } else {
    items.push({ id: "E2", group: "工程", name: "权限隔离（越权用户数）", numerator: null, denominator: null, value: null, target: { max: 0 }, status: "no-data", note: "没给 --config，缺权限表" });
  }

  return {
    version: evaluation.version,
    root,
    total: evaluation.total,
    items,
    summary: summarize(items),
    strata: strataRows(evaluation, strata),
  };
}

/** 分组的两种写法都收：{组名: [case_id…]} 或 {case_id: 组名}。 */
function normalizeStrata(strata) {
  if (!strata || typeof strata !== "object") return null;
  const groups = new Map();
  const entries = Object.entries(strata);
  const isCaseFirst = entries.length > 0 && entries.every(([, v]) => typeof v === "string");
  if (isCaseFirst) {
    for (const [caseId, group] of entries) {
      if (!groups.has(group)) groups.set(group, new Set());
      groups.get(group).add(caseId);
    }
  } else {
    for (const [group, ids] of entries) {
      if (!Array.isArray(ids)) continue;
      groups.set(group, new Set(ids.map(String)));
    }
  }
  return groups.size ? groups : null;
}

/**
 * 按调用方给的分组把召回组拆开看：每组各自算同物 Top1/Top5、覆盖率、未进池率。
 * 分组由调用方提供——仓内不认任何业务字段名；没分到组的用例单列一行，不硬塞进任何一组。
 * @returns {{ name: string, cases: number, top1: object, top5: object, coverage: object, notInPool: object }[]|null}
 */
export function strataRows(evaluation, strata) {
  const groups = normalizeStrata(strata);
  if (!groups) return null;
  const known = new Set(evaluation.rows.map(r => r.case_id));
  const assigned = new Set();
  const row = (name, rows) => {
    const eligible = rows.filter(r => r.strict_eligible);
    const withCand = rows.filter(r => r.state !== "system_failed").length;
    return {
      name,
      cases: rows.length,
      top1: { hit: eligible.filter(r => r.same_item_hit_top1).length, total: eligible.length },
      top5: { hit: eligible.filter(r => r.same_item_hit_top5).length, total: eligible.length },
      coverage: { hit: withCand, total: rows.length },
      notInPool: { hit: eligible.filter(r => r.same_item_rank == null).length, total: eligible.length },
    };
  };
  const out = [];
  for (const [name, ids] of groups) {
    const rows = evaluation.rows.filter(r => ids.has(r.case_id));
    for (const r of rows) assigned.add(r.case_id);
    out.push(row(name, rows));
  }
  const rest = evaluation.rows.filter(r => !assigned.has(r.case_id));
  if (rest.length) out.push(row("未分组", rest));
  // 分组里写了不存在的用例号时，别装作分到了——返回一个可核对的提示。
  const unknown = [...groups.values()].flatMap(s => [...s]).filter(id => !known.has(id));
  if (unknown.length) out.unknown = unknown;
  return out;
}

export function summarize(items) {
  const out = { total: items.length, pass: 0, fail: 0, info: 0, noData: 0 };
  for (const it of items) {
    if (it.status === "pass") out.pass += 1;
    else if (it.status === "fail") out.fail += 1;
    else if (it.status === "no-data") out.noData += 1;
    else out.info += 1;
  }
  return out;
}

const STATUS_LABEL = { pass: "达标", fail: "未达标", info: "记录", "no-data": "缺数据" };

export function renderMetrics(report) {
  const lines = [
    "## 对影构件指标（14 条）",
    "",
    `跑批：${report.version.workflow ?? "-"} / ${report.version.knowledge ?? "-"} / ${report.version.product ?? "-"} / ${report.version.run_at ?? "-"}`,
    "",
    "| 编号 | 组 | 指标 | 值 | 达标线 | 状态 | 说明 |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const it of report.items) {
    const value = it.value == null ? "—"
      : it.denominator ? `${pct(it.numerator, it.denominator)}（${(it.value * 100).toFixed(1)}%）`
        : String(it.numerator);
    const target = it.target
      ? (it.target.min != null ? `≥ ${(it.target.min * 100).toFixed(0)}%` : `≤ ${it.target.max <= 1 ? (it.target.max * 100).toFixed(0) + "%" : it.target.max}`)
      : "—";
    lines.push(`| ${it.id} | ${it.group} | ${it.name} | ${value} | ${target} | ${STATUS_LABEL[it.status]} | ${it.note || ""} |`);
  }
  const s = report.summary;
  lines.push("");
  lines.push(`合计 ${s.total} 条：达标 ${s.pass} · 未达标 ${s.fail} · 记录 ${s.info} · 缺数据 ${s.noData}。`);
  lines.push("");
  if (Array.isArray(report.strata) && report.strata.length) {
    lines.push("### 分层召回（分组由调用方提供）", "");
    lines.push("| 分组 | 用例 | 同物 Top1 | 同物 Top5 | 覆盖率 | 未进池 |");
    lines.push("|---|---|---|---|---|---|");
    const line = (o) => `${o.hit}/${o.total}${o.total ? `（${((o.hit / o.total) * 100).toFixed(1)}%）` : ""}`;
    for (const g of report.strata) {
      lines.push(`| ${g.name} | ${g.cases} | ${line(g.top1)} | ${line(g.top5)} | ${line(g.coverage)} | ${line(g.notInPool)} |`);
    }
    if (report.strata.unknown?.length) {
      lines.push("", `分组里有 ${report.strata.unknown.length} 个用例号在跑批里找不到：${report.strata.unknown.slice(0, 5).join("、")}${report.strata.unknown.length > 5 ? " 等" : ""}。`);
    }
    lines.push("");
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
  catch (err) { throw new Error(`读不了${what}（${file}）：${err.message}`); }
}

async function main() {
  const root = arg("--root");
  const truthRoot = arg("--truth");
  const runsFile = arg("--runs");
  const versionRaw = arg("--version");
  if (!root || !truthRoot || !runsFile) {
    process.stderr.write("用法：node scripts/metrics-report.mjs --root <语料根> --truth <真值根> --runs <跑批.json> --version '<json>'\n");
    process.exitCode = 1;
    return;
  }
  const version = versionRaw ? JSON.parse(versionRaw) : {};
  const runs = (() => { const p = readJson(runsFile, "跑批"); return Array.isArray(p) ? p : p?.runs; })();
  const beforeFile = arg("--before");
  const before = beforeFile ? (() => { const p = readJson(beforeFile, "生效前跑批"); return Array.isArray(p) ? p : p?.runs; })() : null;
  const logFile = arg("--ingest-log");
  const ingestLog = logFile ? (() => { const p = readJson(logFile, "勘误日志"); return Array.isArray(p) ? p : p?.entries; })() : null;
  const timingsFile = arg("--timings");
  const timings = timingsFile ? (() => { const p = readJson(timingsFile, "计时"); return Array.isArray(p) ? p : p?.timings; })() : null;
  const configFile = arg("--config");
  const config = configFile ? readJson(configFile, "权限表") : null;
  const strataFile = arg("--strata");
  const strata = strataFile ? readJson(strataFile, "分组表") : null;

  const report = buildMetrics({
    root, truthRoot, runs, version, before, ingestLog, timings, config, strata,
    p95Target: arg("--p95") ? Number(arg("--p95")) : undefined,
  });
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(report, null, 1) + "\n");
  } else {
    const md = renderMetrics(report);
    process.stdout.write(md);
    const out = arg("--report");
    if (out) fs.writeFileSync(out, md, "utf8");
  }
  // 有未达标项时退出码 1：CI/班次能直接看出来。
  if (report.summary.fail > 0) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/metrics-report.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`metrics-report: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
