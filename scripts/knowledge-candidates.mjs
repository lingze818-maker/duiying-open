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
 *        [--channel knowledge] [--target <同物异码要挂的商品条目相对路径>]
 *
 * 决策文件：{ "decisions": [ { case_id, input:{brand,name,category}, candidates:[码…],
 *            selected, selected_facts:{brand,name,category}, corrected_from?, confirmed? } ] }
 * 没有决策文件时不产候选——知识来自真实裁定，不从语料里猜。
 */
import fs from "node:fs";
import { extractKnowledgeCandidates, describeCandidate } from "../engine/knowledge.mjs";
import { ingest } from "../engine/ingest.mjs";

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

/**
 * 把候选写成草稿。dryRun 时只返回候选，不写库。
 * @returns {{ total: number, written: { candidate: object, file: string|null, error?: string }[] }}
 */
export function writeCandidates({ root, decisions, dryRun = false, channel = "knowledge", target = "" } = {}) {
  const candidates = extractKnowledgeCandidates(decisions);
  const written = [];
  for (const c of candidates) {
    if (dryRun) { written.push({ candidate: c, file: null }); continue; }
    const r = ingest({
      root,
      channel,
      summary: describeCandidate(c),
      content: renderEvidence(c),
      event: "knowledge_candidate",
      entry_kind: "knowledge",
      review_status: "draft",
      ...(target ? { relation_type: "exact", relation_target: target } : {}),
    });
    written.push({ candidate: c, file: r.file ?? null, ...(r.error ? { error: r.error } : {}) });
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
  const result = writeCandidates({
    root, decisions, dryRun,
    channel: arg("--channel") || "knowledge",
    target: arg("--target"),
  });
  // 输出走 stdout：dry-run 给人看，真写时给调用方留记录。
  for (const w of result.written) {
    const line = describeCandidate(w.candidate);
    process.stdout.write(w.error ? `✗ ${line} — ${w.error}\n` : `✓ ${line}${w.file ? ` → ${w.file}` : "（未写入，dry-run）"}\n`);
  }
  const failed = result.written.filter(w => w.error).length;
  process.stdout.write(`\n候选 ${result.total} 条${failed ? `，失败 ${failed} 条` : ""}${dryRun ? "（dry-run，未写库）" : "，均为草稿待审"}。\n`);
  if (failed) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/knowledge-candidates.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`knowledge-candidates: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
