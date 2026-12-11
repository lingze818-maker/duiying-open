#!/usr/bin/env node
/**
 * scripts/decision-drill.mjs — 决策闭环演练（交付基准③的可执行版本）
 *
 * 基准③要的是「采购能裁定一条品牌冲突和一条同物异码，产品能把裁定追溯到要改的知识卡」。
 * 真人裁定没法替代，但**闭环本身可以先跑一遍**：裁定进来 → 生成候选 → 写成草稿 →
 * 审核通过 → 状态可查。哪一步断了，一眼能看到在哪。
 *
 * ⚠️ 这个脚本**会写库**（草稿与审核痕）。请对隔离根跑，不要对生产根跑。
 *
 * 用法：
 *   node scripts/decision-drill.mjs --root <隔离根> --decisions <裁定.json> [--report <演练.md>]
 *
 * 裁定文件与 knowledge-candidates 同格式：
 *   { "decisions": [ { case_id, input:{brand,name,category}, candidates:[码…],
 *       selected, selected_facts:{brand,name,category}, corrected_from?, confirmed? } ] }
 */
import fs from "node:fs";
import path from "node:path";
import { extractKnowledgeCandidates, describeCandidate } from "../engine/knowledge.mjs";
import { writeCandidates } from "./knowledge-candidates.mjs";
import { ingest } from "../engine/ingest.mjs";
import { scanKnowledge } from "./weekly-report.mjs";
import { search } from "../engine/core.mjs";

/** 绝对路径 → 根内相对路径。 */
function relOf(root, abs) {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join("/");
}

/**
 * 跑一次闭环演练。返回 { steps, cards, knowledge }。
 * 每一步都记「做了什么、结果、说明」，不做判断性结论——断在哪由人看。
 */
export function runDrill({ root, decisions, reviewedBy = "drill", quiet = true } = {}) {
  const steps = [];
  const push = (name, ok, detail) => { steps.push({ name, ok, detail }); return ok; };

  if (!root) return { error: "root 不能为空" };
  const list = Array.isArray(decisions) ? decisions : [];
  if (!list.length) return { error: "没有裁定，闭环无从开始——先给 --decisions" };

  // ① 生成候选
  const candidates = extractKnowledgeCandidates(list);
  push("生成知识候选", candidates.length > 0,
    candidates.length ? `${candidates.length} 条：${candidates.slice(0, 3).map(describeCandidate).join("；")}` : "一条都没产出——证据不足，或裁定里没有可比对的字段");

  // ② 写成草稿（复用 knowledge-candidates 的落盘，不另写一套）
  const written = writeCandidates({ root, decisions: list, dryRun: false }).written;
  const okDrafts = written.filter(w => w.file);
  push("写成草稿", okDrafts.length > 0,
    okDrafts.length ? `${okDrafts.length} 条草稿已落盘（draft，不参与检索）` : "草稿一条都没写成，看上一行的原因");

  // ③ 审核通过（模拟产品/采购确认）。未挂上目标的草稿不审——审了也没有关系可追溯。
  const approved = [];
  for (const w of okDrafts) {
    const rel = relOf(root, w.file);
    if (!w.linked) {
      approved.push({ rel, ok: true, skipped: true, detail: `跳过审核：${w.reason || "未挂上目标"}` });
      continue;
    }
    const r = ingest({ root, review: "approve", replaces: rel, reviewed_by: reviewedBy });
    approved.push({ rel, ok: !!r.review, detail: r.error || `${r.review.from} → ${r.review.to}` });
  }
  const audited = approved.filter(a => !a.skipped);
  const brief = approved.slice(0, 3).map(a => `${a.rel}（${a.detail}）`).join("；");
  push("审核通过", audited.length > 0 && audited.every(a => a.ok),
    approved.length ? `${brief}${approved.length > 3 ? `；共 ${approved.length} 条` : ""}` : "没有可审的草稿");

  // ④ 状态可查
  const k = scanKnowledge({ root });
  push("状态可查", k.statuses.approved > 0, `知识卡 ${k.knowledgeTotal} 张：生效 ${k.statuses.approved}、草稿 ${k.statuses.draft}`);

  // ⑤ 生效后可被检索提起（证明「追溯」不是只写在文件里）
  const probe = candidates[0];
  const word = probe?.to || probe?.category || "";
  let hits = [];
  if (word) {
    const r = search({ roots: [root], keywords: [word], limit: 5, rerank: false });
    hits = r.results.map(x => x.path);
  }
  push("生效后能被检索到", hits.length > 0, word ? `用「${word}」检索，命中 ${hits.length} 条` : "没有可用的检索词（候选缺 to 与 category）");

  return { steps, cards: approved, knowledge: k, probeWord: word, hits };
}

/** 演练记录（Markdown）。只写做了什么、结果如何，不下结论。 */
export function renderDrill(result) {
  if (result.error) return `# 决策闭环演练\n\n> ${result.error}\n`;
  const lines = ["# 决策闭环演练", "", "| 步 | 结果 | 说明 |", "|---|---|---|"];
  for (const s of result.steps) lines.push(`| ${s.name} | ${s.ok ? "通过" : "**断在这**"} | ${String(s.detail).replace(/\|/g, "\\|")} |`);
  lines.push("");
  lines.push(`知识卡最终状态：共 ${result.knowledge.knowledgeTotal} 张，生效 ${result.knowledge.statuses.approved}。`);
  lines.push("");
  lines.push("> 本演练在隔离根上跑；它验证的是链路是否走得通，不替代真人裁定。");
  return lines.join("\n") + "\n";
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

async function main() {
  const root = arg("--root");
  const decisionsFile = arg("--decisions");
  if (!root || !decisionsFile) {
    process.stderr.write("用法：node scripts/decision-drill.mjs --root <隔离根> --decisions <裁定.json> [--report <演练.md>]\n");
    process.exitCode = 2;
    return;
  }
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(decisionsFile, "utf8")); }
  catch (err) { process.stderr.write(`读不了裁定文件：${err.message}\n`); process.exitCode = 1; return; }
  const decisions = Array.isArray(parsed) ? parsed : parsed?.decisions;
  const r = runDrill({ root, decisions, reviewedBy: arg("--by") || "drill" });
  if (r.error) { process.stderr.write(r.error + "\n"); process.exitCode = 1; return; }
  const md = renderDrill(r);
  process.stdout.write(md);
  const out = arg("--report");
  if (out) fs.writeFileSync(out, md, "utf8");
  if (r.steps.some(s => !s.ok)) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/decision-drill.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`decision-drill: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
