#!/usr/bin/env node
/**
 * scripts/import-q02.mjs — 把交接包用例一次性导成「真值根 + 跑批 + 决策」（步骤 3/10 的落点）
 *
 * 交接包的原始形态是 SQL 库；这里不吃 SQL（零依赖、不引驱动），吃的是**导出后的 JSON**。
 * 导出那一步由对方的导出工具或 `sqlite3 --json` 完成，格式见下。导入之后：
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
 *   node scripts/import-q02.mjs --q02 <导出.json> --out <目录> [--version <json>] [--dry-run]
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
export function importQ02({ q02, outDir = "", dryRun = false, version = null, now = null } = {}) {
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

  const versionObj = version ?? {
    workflow: flat(q02?.dataset?.code) || "q02",
    knowledge: flat(q02?.dataset?.knowledge) || "unspecified",
    product: flat(q02?.dataset?.version) || "unspecified",
    run_at: (now ? new Date(now) : new Date()).toISOString().slice(0, 16).replace("T", " "),
  };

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
      version: versionObj,
      runs: rows.map(r => ({ case_id: r.caseId, candidates: r.candidates, state: r.state })),
    }, null, 1), "utf8");
    fs.writeFileSync(path.join(outDir, "decisions.json"), JSON.stringify({
      decisions: rows.filter(r => r.decision).map(r => ({
        case_id: r.caseId, input: r.input, candidates: r.candidates,
        selected: r.decision.selected,
        ...(r.decision.corrected_from ? { corrected_from: r.decision.corrected_from } : {}),
        selected_facts: r.decision.selected_facts,
        confirmed: r.decision.confirmed,
      })),
    }, null, 1), "utf8");
    fs.writeFileSync(path.join(outDir, "version.json"), JSON.stringify(versionObj, null, 1), "utf8");
  }

  const strict = rows.filter(r => r.strict).length;
  return { total: rows.length, strict, excluded: rows.length - strict, files, version: versionObj, warnings };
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
    process.stderr.write("用法：node scripts/import-q02.mjs --q02 <导出.json> --out <目录> [--version <json>] [--dry-run]\n");
    process.exitCode = 2;
    return;
  }
  let q02;
  try { q02 = JSON.parse(fs.readFileSync(q02File, "utf8")); }
  catch (err) { process.stderr.write(`读不了导出文件：${err.message}\n`); process.exitCode = 1; return; }
  const versionRaw = arg("--version");
  let version = null;
  if (versionRaw) {
    try { version = JSON.parse(versionRaw); }
    catch (err) { process.stderr.write(`--version 不是合法 JSON：${err.message}\n`); process.exitCode = 2; return; }
  }
  const r = importQ02({ q02, outDir, dryRun, version });
  if (r.error) { process.stderr.write(r.error + "\n"); process.exitCode = 1; return; }
  for (const w of r.warnings) process.stdout.write(`! ${w}\n`);
  process.stdout.write(`导入 ${r.total} 例：严格口径 ${r.strict}、剔除 ${r.excluded}${dryRun ? "（dry-run，未写盘）" : `，真值 ${r.files.length} 条写到 ${outDir}`}\n`);
  process.stdout.write(`版本：${JSON.stringify(r.version)}\n`);
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/import-q02.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`import-q02: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
