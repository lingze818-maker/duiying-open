#!/usr/bin/env node
/**
 * scripts/knowledge-candidates.mjs — 把采购决策里的知识候选写成草稿条目（规格 2.4）。
 *
 * 两步分开：提取在 engine/knowledge.mjs（纯函数，只产候选），这里负责落盘。
 * 落盘只走现有 ingest()，写成 entry_kind: knowledge + review_status: draft 的草稿——
 * 不直接生效，等审核。同一批决策重跑会产生同内容的新草稿（append-only 的既有语义），
 * 所以先看 --dry-run 的输出再决定写不写。
 *
 *   node scripts/knowledge-candidates.mjs --root <语料根> --decisions <决策.json> [--dry-run]
 *        [--channel knowledge] [--types name_synonym,same_item_code] [--min-cases 2] [--limit 20]
 *
 * 按类型挂键：别名卡挂 alias + exact，同物异码挂 recode，类目规则挂 category + category_tendency（倾向卡）；
 * 目标商品不在库里时不硬造关系，正文写明「暂未挂上目标」。
 *
 * 决策文件：{ "decisions": [ { case_id, input:{brand,name,category}, candidates:[码…],
 *            selected, selected_facts:{brand,name,category}, corrected_from?, confirmed? } ] }
 * 没有决策文件时不产候选——知识来自真实裁定，不从语料里猜。
 */
import fs from "node:fs";
import { extractKnowledgeCandidates, describeCandidate } from "../engine/knowledge.mjs";
import { ingest } from "../engine/ingest.mjs";
import { walkMarkdown, readMemoryFile, resolvedRoot, SKIP_DIRS } from "../engine/scan.mjs";

/** 候选正文：证据表 + 影响面。正文保存证据（规格 2.4），frontmatter 保存关系。 */
export function renderEvidence(c) {
  const lines = [
    "## 证据",
    "",
    "| 用例 | 输入 | AI Top5 | 采购选码 |",
    "|---|---|---|---|",
    ...c.evidence.map(e => {
      const input = [e.input?.brand, e.input?.name, e.input?.category].filter(Boolean).join(" / ") || "—";
      return `| ${e.case_id} | ${input} | ${e.candidates.join(" / ") || "—"} | ${e.selected || "—"} |`;
    }),
    "",
    "## 影响面",
    "",
    `- 出现 ${c.count} 次，涉及 ${c.impact.cases} 例${c.confirmed ? "（含人工确认）" : ""}`,
    c.impact.categories.length ? `- 类目：${c.impact.categories.join("、")}` : "",
    "",
    "## 这条候选要回答什么",
    "",
    c.type === "brand_alias" ? `「${c.from}」与「${c.to}」是不是同一个牌子。`
      : c.type === "name_synonym" ? `「${c.from}」与「${c.to}」是不是同一个品名。`
        : c.type === "same_item_code" ? `编码 ${c.from} 与 ${c.to} 是不是同一件货。`
          : `类目「${c.category}」下是不是通常选品牌「${c.to}」。`,
    "",
    "> 草稿。审核通过（review_status 转 approved）之前不会被检索提起。",
    "",
  ];
  return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
}

/** 扫根建两个索引：物料码 → 条目、商品标题 → 条目。候选落卡时要挂目标。 */
function scanTargets(root) {
  const rootFwd = resolvedRoot(root);
  const byCode = new Map();
  const byTitle = new Map();
  for (const file of walkMarkdown(rootFwd, SKIP_DIRS)) {
    const doc = readMemoryFile(rootFwd, file);
    if (!doc) continue;
    const code = String(doc.fm.get("material_code") ?? "").trim().toLowerCase();
    if (code && !byCode.has(code)) byCode.set(code, doc.rel);
    const title = String(doc.title ?? "").trim();
    if (title && !byTitle.has(title)) byTitle.set(title, doc.rel);
  }
  return { byCode, byTitle };
}

/**
 * 按候选类型挂上对应的键：别名卡挂 alias + 同物关系，同物异码挂 recode 关系，类目规则挂 category。
 * 挂不上（目标不在库里）就返回原因，正文里写明——不硬造关系，ingest 也会拒绝不存在的目标。
 */
function keysFor(c, idx) {
  const to = String(c.to ?? "").trim();
  if (c.type === "category_rule") {
    const cat = String(c.category ?? "").trim();
    if (!cat) return { extra: {}, linked: false, reason: "类目规则没有类目字段" };
    const brand = String(c.to ?? "").trim();
    // 类目规则是「倾向」不是「约束」：写成 category_tendency 卡，用 tendencyFor 查，不进违规判定。
    return {
      extra: { category: cat, ...(brand ? { rule: "category_tendency", rule_args: `to=${brand}` } : {}) },
      linked: true,
      reason: "",
    };
  }
  if (c.type === "name_synonym" || c.type === "brand_alias") {
    const target = idx.byTitle.get(to) ?? idx.byCode.get(to.toLowerCase()) ?? "";
    return target
      ? { extra: { alias: String(c.from ?? "").trim(), relation_type: "exact", relation_target: target }, linked: true, reason: "" }
      : { extra: {}, linked: false, reason: `目标商品「${to}」不在库里，暂不能写成别名卡` };
  }
  if (c.type === "same_item_code") {
    const target = idx.byCode.get(to.toLowerCase()) ?? "";
    return target
      ? { extra: { relation_type: "recode", relation_target: target }, linked: true, reason: "" }
      : { extra: {}, linked: false, reason: `目标编码「${to}」在库里找不到商品条目` };
  }
  return { extra: {}, linked: false, reason: "" };
}

/**
 * 把候选写成草稿。dryRun 时只返回候选，不写库。
 * 按类型挂键：别名卡挂 alias、同物异码挂 recode、类目规则挂 category——挂上了检索/栏目/证据包才用得上。
 * @param {{root: string, decisions: object[], dryRun?: boolean, channel?: string, types?: string[], minCases?: number, limit?: number}} p
 * @returns {{ total: number, written: { candidate: object, file: string|null, linked: boolean, reason: string, error?: string }[] }}
 */
export function writeCandidates({ root, decisions, dryRun = false, channel = "knowledge", types = null, minCases = 0, limit = 0 } = {}) {
  let candidates = extractKnowledgeCandidates(decisions);
  if (Array.isArray(types) && types.length) candidates = candidates.filter(c => types.includes(c.type));
  if (minCases > 0) candidates = candidates.filter(c => c.cases.length >= minCases);
  if (limit > 0) candidates = candidates.slice(0, limit);
  const idx = scanTargets(root);
  const written = [];
  for (const c of candidates) {
    const keys = keysFor(c, idx);
    if (dryRun) { written.push({ candidate: c, file: null, linked: keys.linked, reason: keys.reason }); continue; }
    const body = renderEvidence(c) + (keys.linked ? "" : `\n> 暂未挂上目标：${keys.reason}\n`);
    const r = ingest({
      root,
      channel,
      summary: describeCandidate(c),
      content: body,
      event: "knowledge_candidate",
      entry_kind: "knowledge",
      review_status: "draft",
      ...keys.extra,
    });
    written.push({ candidate: c, file: r.file ?? null, linked: keys.linked, reason: keys.reason, ...(r.error ? { error: r.error } : {}) });
  }
  return { total: candidates.length, written };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

async function main() {
  const root = arg("--root");
  const decisionsFile = arg("--decisions");
  const dryRun = process.argv.includes("--dry-run");
  if (!root) {
    process.stderr.write("用法：node scripts/knowledge-candidates.mjs --root <语料根> --decisions <决策.json> [--dry-run]\n");
    process.exitCode = 1;
    return;
  }
  if (!decisionsFile) {
    process.stderr.write("没有决策文件：知识来自采购的真实裁定，不给 --decisions 就不产候选。\n");
    process.exitCode = 1;
    return;
  }
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(decisionsFile, "utf8")); }
  catch (err) {
    process.stderr.write(`读不了决策文件：${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  const decisions = Array.isArray(parsed) ? parsed : parsed?.decisions;
  if (!Array.isArray(decisions) || !decisions.length) {
    process.stderr.write("决策文件里没有 decisions 数组。\n");
    process.exitCode = 1;
    return;
  }
  const typesArg = arg("--types");
  const result = writeCandidates({
    root, decisions, dryRun,
    channel: arg("--channel") || "knowledge",
    types: typesArg ? typesArg.split(/[,，]/).map(s => s.trim()).filter(Boolean) : null,
    minCases: Number(arg("--min-cases") || 0) || 0,
    limit: Number(arg("--limit") || 0) || 0,
  });
  // 输出走 stdout：dry-run 给人看，真写时给调用方留记录。
  for (const w of result.written) {
    const line = describeCandidate(w.candidate);
    const link = w.linked ? "" : `（未挂目标：${w.reason}）`;
    process.stdout.write(w.error ? `✗ ${line} — ${w.error}\n` : `${w.linked ? "✓" : "·"} ${line}${link}${w.file ? ` → ${w.file}` : "（未写入，dry-run）"}\n`);
  }
  const failed = result.written.filter(w => w.error).length;
  const unlinked = result.written.filter(w => !w.linked).length;
  process.stdout.write(`\n候选 ${result.total} 条${failed ? `，失败 ${failed} 条` : ""}${unlinked ? `，其中 ${unlinked} 条未挂上目标（正文已注明原因）` : ""}${dryRun ? "（dry-run，未写库）" : "，均为草稿待审"}。\n`);
  if (failed) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/knowledge-candidates.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`knowledge-candidates: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
