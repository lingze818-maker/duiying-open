#!/usr/bin/env node
/**
 * scripts/import-q02.mjs — 把交接包用例一次性导成「真值根 + 跑批 + 决策」（步骤 3/10 的落点）
 *
 * 两种输入：交接包的 SQLite 文件（用 Node 内置 node:sqlite，22.5+，不引 npm 依赖），或导出后的 JSON。
 * 没有 node:sqlite 时用 JSON（`sqlite3 --json` 或对方导出工具生成）。导入之后：
 *
 *   <out>/truth/<case_id>.md   真值根（每条一个 .md，entry_kind: truth）
 *   <out>/runs.json            跑批（case_id / candidates / state）
 *   <out>/decisions.json       决策记录（供知识候选与证据包用）
 *   <out>/version.json         评测版本（四段）
 *
 * 输入 JSON：
 * {
 *   "dataset": { "code": "…", "version": "…", "knowledge": "…" },
 *   "cases": [ {
 *     "case_id": "…",
 *     "input":  { "brand": "…", "name": "…", "category": "…" },
 *     "truth":  { "code": "…", "same_item": [], "pack_diff": [], "business_alt": [],
 *                 "strict_eligible": true, "exclusion_reason": "" },
 *     "candidates": ["码…"], "state": "success_with_candidates",
 *     "decision": { "selected": "…", "corrected_from": "…",
 *                   "selected_facts": { "brand": "…", "name": "…", "category": "…" }, "confirmed": false }
 *   } ]
 * }
 *
 * 用法：
 *   node scripts/import-q02.mjs --q02 <导出.json|交接包.db> --out <目录> [--version <json>] [--expect-cases 256] [--expect-strict 240] [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";

const STATES = new Set(["success_with_candidates", "success_no_reliable", "degraded", "system_failed"]);
const EXCLUSION = new Set(["truth_conflict", "duplicate_case"]);

/** 文件名安全：case_id 里的分隔符与危险字符换成 -。 */
function safeName(id) {
  const s = String(id).trim().replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
  return s || "case";
}

/** 单行化：frontmatter 值里不许有换行。 */
function flat(v) {
  return String(v ?? "").trim().replace(/[\r\n]+/g, " ");
}

/**
 * 校验并归一一条用例；返回 { row } 或 { error }。
 * 一次只报第一个错——导入阶段宁可早停，也别写出一半残根。
 */
function normalizeCase(c, seen) {
  const caseId = flat(c?.case_id);
  if (!caseId) return { error: "有一条用例缺 case_id" };
  if (seen.has(caseId)) return { error: `case_id 重复：${caseId}` };
  const code = flat(c?.truth?.code);
  if (!code) return { error: `用例 ${caseId} 缺 truth.code` };
  const sameItem = (Array.isArray(c?.truth?.same_item) ? c.truth.same_item : []).map(flat).filter(Boolean);
  if (sameItem.some(x => x.toLowerCase() === code.toLowerCase())) {
    return { error: `用例 ${caseId} 的 same_item 里出现了主码本身` };
  }
  const candidates = (Array.isArray(c?.candidates) ? c.candidates : []).map(flat).filter(Boolean);
  const state = flat(c?.state) || (candidates.length ? "success_with_candidates" : "success_no_reliable");
  if (!STATES.has(state)) return { error: `用例 ${caseId} 的 state 不认识：${state}` };
  const strictRaw = c?.truth?.strict_eligible;
  const strict = strictRaw === false ? false : true;
  const reason = flat(c?.truth?.exclusion_reason);
  if (reason && !EXCLUSION.has(reason)) {
    return { error: `用例 ${caseId} 的 exclusion_reason 不认识：${reason}（只能是 truth_conflict / duplicate_case；别的原因不写这个键）` };
  }
  if (reason && strict) return { error: `用例 ${caseId} 写了剔除原因却仍是 strict_eligible=true` };
  return {
    row: {
      caseId,
      code,
      sameItem,
      packDiff: (Array.isArray(c?.truth?.pack_diff) ? c.truth.pack_diff : []).map(flat).filter(Boolean),
      businessAlt: (Array.isArray(c?.truth?.business_alt) ? c.truth.business_alt : []).map(flat).filter(Boolean),
      strict,
      reason,
      input: {
        brand: flat(c?.input?.brand), name: flat(c?.input?.name), category: flat(c?.input?.category),
      },
      candidates,
      state,
      decision: c?.decision ? {
        selected: flat(c.decision.selected),
        corrected_from: flat(c.decision.corrected_from),
        selected_facts: {
          brand: flat(c.decision.selected_facts?.brand),
          name: flat(c.decision.selected_facts?.name),
          category: flat(c.decision.selected_facts?.category),
        },
        source: flat(c.decision.source) || (c.decision.confirmed === true ? "actual" : ""),
        confirmed: c.decision.confirmed === true,
      } : null,
    },
  };
}

/** 真值条目的 Markdown。主码只写一个，同物码进 same_item。 */
function truthMarkdown(row) {
  const lines = ["---", "entry_kind: truth", `case_id: ${row.caseId}`, `truth_code: ${row.code}`];
  if (row.sameItem.length) lines.push(`same_item: ${row.sameItem.join(", ")}`);
  if (row.packDiff.length) lines.push(`pack_diff: ${row.packDiff.join(", ")}`);
  if (row.businessAlt.length) lines.push(`business_alt: ${row.businessAlt.join(", ")}`);
  if (!row.strict) lines.push("strict_eligible: false");
  if (row.reason) lines.push(`exclusion_reason: ${row.reason}`);
  const inputBits = [row.input.brand, row.input.name, row.input.category].filter(Boolean).join(" / ");
  if (inputBits) lines.push(`input: ${inputBits}`);
  lines.push("---", "", `# ${row.caseId}`, "");
  if (inputBits) lines.push(`输入摘要：${inputBits}`, "");
  return lines.join("\n");
}

/**
 * 导入。dryRun 时不写盘，只返回统计。
 * @returns {{ total: number, strict: number, excluded: number, files: string[], version: object, warnings: string[] } | { error: string }}
 */
export function importQ02({ q02, outDir = "", dryRun = false, version = null, now = null, groups = null } = {}) {
  const cases = Array.isArray(q02?.cases) ? q02.cases : null;
  if (!cases || !cases.length) return { error: "输入里没有 cases 数组，或它是空的" };
  const seen = new Set();
  const rows = [];
  for (const c of cases) {
    const r = normalizeCase(c, seen);
    if (r.error) return { error: r.error };
    seen.add(r.row.caseId);
    rows.push(r.row);
  }

  const warnings = [];
  for (const row of rows) {
    if (row.decision?.selected && !row.candidates.some(x => x.toLowerCase() === row.decision.selected.toLowerCase())) {
      warnings.push(`${row.caseId}：采购选码 ${row.decision.selected} 不在候选里（可能是改码，请确认 corrected_from）`);
    }
  }

  // 版本只能由调用方给：缺省不构造、不拿数据集编号/指纹/当前时间冒充生产版本。
  // 跑评测时必须显式 --version，否则 evaluate 会因缺段报错——这正是要的。
  const versionObj = version ?? null;

  const files = [];
  if (!dryRun) {
    if (!outDir) return { error: "要写盘就得给 --out 目录" };
    const truthDir = path.join(outDir, "truth");
    fs.mkdirSync(truthDir, { recursive: true });
    for (const row of rows) {
      const file = path.join(truthDir, `${safeName(row.caseId)}.md`);
      fs.writeFileSync(file, truthMarkdown(row), "utf8");
      files.push(file);
    }
    fs.writeFileSync(path.join(outDir, "runs.json"), JSON.stringify({
      ...(versionObj ? { version: versionObj } : {}),
      runs: rows.map(r => ({ case_id: r.caseId, candidates: r.candidates, state: r.state })),
    }, null, 1), "utf8");
    fs.writeFileSync(path.join(outDir, "decisions.json"), JSON.stringify({
      decisions: rows.filter(r => r.decision).map(r => ({
        case_id: r.caseId, input: r.input, candidates: r.candidates,
        selected: r.decision.selected,
        ...(r.decision.corrected_from ? { corrected_from: r.decision.corrected_from } : {}),
        selected_facts: r.decision.selected_facts,
        ...(r.decision.source ? { source: r.decision.source } : {}),
        confirmed: r.decision.confirmed,
      })),
    }, null, 1), "utf8");
    fs.writeFileSync(path.join(outDir, "version.json"), JSON.stringify(versionObj, null, 1), "utf8");
  }

  // 分组统计（可选）：分组由调用方给，仓内不认任何业务字段名。
  let groupStats = null;
  if (groups && typeof groups === "object" && !Array.isArray(groups)) {
    const g = new Map();
    for (const row of rows) {
      const name = String(groups[row.caseId] ?? "").trim() || "未分组";
      if (!g.has(name)) g.set(name, { name, total: 0, strict: 0 });
      const slot = g.get(name);
      slot.total += 1;
      if (row.strict) slot.strict += 1;
    }
    groupStats = [...g.values()];
  }

  const strict = rows.filter(r => r.strict).length;
  // 决策来源：采购实际选码 / 历史基线 / 无。把基线当裁定是编造，统计必须分开。
  const withActual = rows.filter(r => r.decision?.source === "actual").length;
  const withBaseline = rows.filter(r => r.decision?.source === "baseline").length;
  return { total: rows.length, strict, excluded: rows.length - strict, files, version: versionObj, warnings, groupStats, withActual, withBaseline };
}

/**
 * 直接读交接包的 SQLite（只读）。用 Node 内置 `node:sqlite`（22.5+），**不引 npm 依赖**。
 * 表与列是交接包的固定 schema，缺表缺列直接报错——不猜、不兼容别的形状。
 * 所有查询都是常量 SQL，无外部输入拼接。
 * @param {string} file
 * @param {{expectCases?: number, expectStrict?: number}} expect 规模核对
 */
export async function loadQ02FromSqlite(file, expect = {}) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import("node:sqlite")); }
  catch {
    return { error: "读 SQLite 需要 Node 22.5+ 的内置 node:sqlite（本机没有）。可以先用 `sqlite3 --json` 或导出工具转成 JSON，再用 --q02 导入" };
  }
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); }
  catch (err) { return { error: `打不开 SQLite：${err && err.message ? err.message : String(err)}` }; }

  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  const need = {
    test_cases: ["case_uid", "source_case_id", "primary_truth_code", "strict_code_hit_eligible", "truth_conflict_flag",
      "customer_brand_input", "customer_material_name", "procurement_category_lv4",
      "actual_top1_code", "baseline_top1_code", "procurement_material_brand", "procurement_material_name"],
    baseline_candidates: ["case_uid", "candidate_rank", "material_code"],
  };
  for (const [table, cols] of Object.entries(need)) {
    if (!tables.has(table)) return { error: `交接包里没有表 ${table}——这个脚本只认交接包的 schema` };
    const have = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name));
    const missing = cols.filter(c => !have.has(c));
    if (missing.length) return { error: `${table} 缺列：${missing.join("、")}——交接包 schema 变了，先核对` };
  }

  const cases = db.prepare("SELECT * FROM test_cases").all();
  const candRows = db.prepare("SELECT case_uid, candidate_rank, material_code FROM baseline_candidates ORDER BY case_uid, candidate_rank").all();
  const byCase = new Map();
  for (const c of candRows) {
    if (!byCase.has(c.case_uid)) byCase.set(c.case_uid, []);
    byCase.get(c.case_uid).push(c.material_code);
  }

  let meta = {};
  if (tables.has("metadata")) {
    for (const row of db.prepare("SELECT key, value FROM metadata").all()) meta[row.key] = row.value;
  }

  const out = [];
  for (const c of cases) {
    const id = String(c.source_case_id ?? "").trim();
    const code = String(c.primary_truth_code ?? "").trim();
    if (!id || !code) continue;
    const candidates = (byCase.get(c.case_uid) ?? []).map(String);
    out.push({
      case_id: id,
      input: {
        brand: String(c.customer_brand_input ?? "").trim(),
        name: String(c.customer_material_name ?? "").trim(),
        category: String(c.procurement_category_lv4 ?? "").trim(),
      },
      truth: {
        code,
        strict_eligible: c.strict_code_hit_eligible === 0 ? false : true,
        ...(c.truth_conflict_flag === 1 ? { exclusion_reason: "truth_conflict" } : {}),
      },
      candidates,
      state: candidates.length ? "success_with_candidates" : "success_no_reliable",
      // 采购选码只认 actual_top1_code；baseline 是历史基线，不是采购裁定。
      // 没有 actual 时 confirmed 必须 false——把基线当确认等于编造裁定。
      ...(String(c.actual_top1_code ?? "").trim() || String(c.baseline_top1_code ?? "").trim()
        ? {
          decision: {
            selected: String(c.actual_top1_code ?? "").trim() || String(c.baseline_top1_code ?? "").trim(),
            source: String(c.actual_top1_code ?? "").trim() ? "actual" : "baseline",
            selected_facts: {
              brand: String(c.procurement_material_brand ?? "").trim(),
              name: String(c.procurement_material_name ?? "").trim(),
              category: String(c.procurement_category_lv4 ?? "").trim(),
            },
            confirmed: Boolean(String(c.actual_top1_code ?? "").trim()),
          },
        }
        : {}),
    });
  }
  db.close();

  const strictCount = out.filter(x => x.truth.strict_eligible).length;
  if (Number.isFinite(expect.expectCases) && expect.expectCases > 0 && out.length !== expect.expectCases) {
    return { error: `用例条数对不上：实际 ${out.length}，接手说明是 ${expect.expectCases}。不悄悄改分母——先核对导出是否完整` };
  }
  if (Number.isFinite(expect.expectStrict) && expect.expectStrict > 0 && strictCount !== expect.expectStrict) {
    return { error: `严格口径条数对不上：实际 ${strictCount}，接手说明是 ${expect.expectStrict}。不悄悄改分母——先核对剔除依据` };
  }

  return {
    q02: {
      dataset: {
        code: String(meta.dataset_id ?? "q02"),
        version: String(meta.dataset_version ?? ""),
        knowledge: String(meta.dataset_fingerprint ?? "").slice(0, 12),
      },
      cases: out,
    },
    stats: { total: out.length, strict: strictCount },
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

async function main() {
  const q02File = arg("--q02");
  const outDir = arg("--out");
  const dryRun = process.argv.includes("--dry-run");
  if (!q02File) {
    process.stderr.write("用法：node scripts/import-q02.mjs --q02 <导出.json|交接包.db> --out <目录> [--version <json>] [--expect-cases N] [--expect-strict N] [--dry-run]\n");
    process.exitCode = 2;
    return;
  }
  let q02;
  const isSql = /\.(db|sqlite|sqlite3)$/i.test(q02File);
  if (isSql) {
    const loaded = await loadQ02FromSqlite(q02File, {
      expectCases: Number(arg("--expect-cases")) || 0,
      expectStrict: Number(arg("--expect-strict")) || 0,
    });
    if (loaded.error) { process.stderr.write(loaded.error + "\n"); process.exitCode = 1; return; }
    q02 = loaded.q02;
    process.stdout.write(`从 SQLite 读到 ${loaded.stats.total} 例（严格口径 ${loaded.stats.strict}）\n`);
  } else {
    try { q02 = JSON.parse(fs.readFileSync(q02File, "utf8")); }
    catch (err) { process.stderr.write(`读不了导出文件：${err.message}\n`); process.exitCode = 1; return; }
  }
  const versionRaw = arg("--version");
  let version = null;
  if (versionRaw) {
    try { version = JSON.parse(versionRaw); }
    catch (err) { process.stderr.write(`--version 不是合法 JSON：${err.message}\n`); process.exitCode = 2; return; }
  }
  const groupsFile = arg("--groups");
  let groups = null;
  if (groupsFile) {
    try { groups = JSON.parse(fs.readFileSync(groupsFile, "utf8")); }
    catch (err) { process.stderr.write(`读不了分组表：${err.message}
`); process.exitCode = 1; return; }
  }
  const r = importQ02({ q02, outDir, dryRun, version, groups });
  if (r.error) { process.stderr.write(r.error + "\n"); process.exitCode = 1; return; }
  for (const w of r.warnings) process.stdout.write(`! ${w}\n`);
  process.stdout.write(`导入 ${r.total} 例：严格口径 ${r.strict}、剔除 ${r.excluded}${dryRun ? "（dry-run，未写盘）" : `，真值 ${r.files.length} 条写到 ${outDir}`}\n`);
  for (const g of r.groupStats ?? []) process.stdout.write(`  分组 ${g.name}：${g.total} 例（严格 ${g.strict}）\n`);
  process.stdout.write(`  决策记录：${r.withActual} 条来自采购实际选码、${r.withBaseline} 条来自历史基线（未确认）\n`);
  process.stdout.write(r.version
    ? `版本：${JSON.stringify(r.version)}\n`
    : "版本：未提供——跑评测时用 --version 显式给生产版本（workflow/knowledge/product/run_at），不要拿数据集编号或当前时间顶替\n");
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/import-q02.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`import-q02: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
