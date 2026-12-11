#!/usr/bin/env node
/**
 * scripts/column-drill.mjs — 栏目流程演练（交付基准④的可执行版本）
 *
 * 基准④要的是「Wiki 管理人能说明通用栏目怎么维护、类目特殊栏目的数据从哪来、谁审核」。
 * 「讲清流程」是人做的事，但**流程本身能不能走通**可以先验：
 *
 *   配置校验 → 卡片归属 → 批准并留快照 → 快照可回滚 → 回填栏目 → 类目异常可查
 *
 * 哪一步断了，一眼看到断在哪。
 *
 * ⚠️ 会写库（批准、快照、回填）。请对隔离根跑。
 *
 * 用法：
 *   node scripts/column-drill.mjs --root <隔离根> --config <columns.json> \
 *        [--workspace <workspace.json>] [--report <演练.md>]
 */
import fs from "node:fs";
import path from "node:path";
import { readColumnsConfig, validateColumns, columnForCategory, scanIssues } from "../engine/columns.mjs";
import { ingest, restoreSnapshot } from "../engine/ingest.mjs";
import { walkMarkdown, readFrontmatterOnly, resolvedRoot, SKIP_DIRS } from "../engine/scan.mjs";
import { reviewStatusOf } from "../engine/lib.mjs";
import { backfillColumns } from "./knowledge-columns.mjs";

function relOf(root, abs) {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join("/");
}

/** 找第一张带 category 的已生效知识卡（栏目归属测试用）。 */
function firstCategorized(root) {
  const rootFwd = resolvedRoot(root);
  for (const file of walkMarkdown(rootFwd, SKIP_DIRS)) {
    const fm = readFrontmatterOnly(file);
    if (String(fm.get("entry_kind") ?? "").trim().toLowerCase() !== "knowledge") continue;
    if (reviewStatusOf(fm) !== "approved") continue;
    const cat = String(fm.get("category") ?? "").trim();
    if (cat) return { rel: relOf(root, file), category: cat };
  }
  return null;
}

/**
 * 跑一次栏目流程演练。返回 { steps, columns, tally }。
 * @returns {{ error: string } | { steps: object[], columns: object[], tally: object }}
 */
export function runColumnDrill({ root, configFile, workspaceFile = "", reviewedBy = "drill" } = {}) {
  const steps = [];
  const push = (name, ok, detail) => { steps.push({ name, ok, detail }); return ok; };

  if (!root) return { error: "root 不能为空" };
  if (!configFile) return { error: "没有栏目配置——先给 --config" };

  // ① 配置校验
  const cfg = readColumnsConfig(configFile);
  if (cfg.error) return { error: cfg.error };
  let authz = {};
  if (workspaceFile) {
    try { authz = JSON.parse(fs.readFileSync(workspaceFile, "utf8")); }
    catch (err) { return { error: `读不了权限表：${err.message}` }; }
  }
  const check = validateColumns(cfg.columns, authz);
  push("配置校验", check.ok, check.ok ? `${cfg.columns.length} 栏通过` : check.errors.slice(0, 3).join("；"));

  // ② 卡片归属
  const card = firstCategorized(root);
  const col = card ? columnForCategory(cfg.columns, card.category) : null;
  push("卡片能归到栏目", !!col,
    card ? `「${card.category}」→ ${col ? col.name : "没有对应栏目（配置里加一栏或补 category）"}` : "根里没有带 category 的已生效知识卡");

  // ③ 批准并留快照
  let snapshot = "";
  if (card) {
    const r = ingest({ root, review: "approve", replaces: card.rel, reviewed_by: reviewedBy, snapshot: true });
    snapshot = r.review?.snapshot ?? "";
    push("批准并留快照", !!snapshot, r.error || (snapshot ? `快照 ${snapshot}` : "批准了但没留快照"));
  } else {
    push("批准并留快照", false, "没有可批准的卡");
  }

  // ④ 快照可回滚（回到刚拍的这一版，验证回滚链路）
  if (snapshot && card) {
    const ver = Number((snapshot.match(/-v(\d+)\.md$/) || [])[1] || 0);
    const back = ver >= 1
      ? restoreSnapshot({ root, entry: card.rel, version: ver, reviewed_by: reviewedBy })
      : { error: "快照版本号取不出来" };
    push("快照可回滚", !back.error, back.error || `回到第 ${ver} 版，当前版本留作 ${back.restored?.kept_as ?? "—"}`);
  } else {
    push("快照可回滚", false, "没有快照可回滚");
  }

  // ⑤ 回填栏目归属
  const rows = backfillColumns({ root, columns: cfg.columns, dryRun: false });
  const done = rows.filter(r => r.status === "done").length;
  push("回填栏目归属", rows.length > 0 && done > 0, `${rows.length} 张知识卡：归属 ${done}、跳过 ${rows.length - done}`);

  // ⑥ 类目异常可查
  const issues = scanIssues(root);
  push("类目异常可查", true, issues.length ? `${issues.length} 条异常记录（${issues.slice(0, 3).map(i => i.caseId || i.path).join("、")}）` : "没有 MPM 匹配失败记录——不报错，只是没东西可查");

  const tally = { total: rows.length, done, skipped: rows.length - done };
  return { steps, columns: cfg.columns, tally };
}

/** 演练记录（Markdown）。 */
export function renderColumnDrill(result) {
  if (result.error) return `# 栏目流程演练\n\n> ${result.error}\n`;
  const lines = ["# 栏目流程演练", "", "| 步 | 结果 | 说明 |", "|---|---|---|"];
  for (const s of result.steps) lines.push(`| ${s.name} | ${s.ok ? "通过" : "**断在这**"} | ${String(s.detail).replace(/\|/g, "\\|")} |`);
  lines.push("");
  lines.push(`栏目 ${result.columns.length} 个；回填 ${result.tally.total} 张卡（归属 ${result.tally.done}、跳过 ${result.tally.skipped}）。`);
  lines.push("");
  lines.push("> 本演练在隔离根上跑；它验证流程是否走得通，不替代 Wiki 管理人把流程讲清楚。");
  return lines.join("\n") + "\n";
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

async function main() {
  const root = arg("--root");
  const configFile = arg("--config");
  if (!root || !configFile) {
    process.stderr.write("用法：node scripts/column-drill.mjs --root <隔离根> --config <columns.json> [--workspace <workspace.json>] [--report <演练.md>]\n");
    process.exitCode = 2;
    return;
  }
  const r = runColumnDrill({ root, configFile, workspaceFile: arg("--workspace"), reviewedBy: arg("--by") || "drill" });
  if (r.error) { process.stderr.write(r.error + "\n"); process.exitCode = 1; return; }
  const md = renderColumnDrill(r);
  process.stdout.write(md);
  const out = arg("--report");
  if (out) fs.writeFileSync(out, md, "utf8");
  if (r.steps.some(s => !s.ok)) process.exitCode = 1;
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/column-drill.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`column-drill: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
