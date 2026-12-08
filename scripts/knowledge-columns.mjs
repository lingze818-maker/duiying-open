#!/usr/bin/env node
/**
 * scripts/knowledge-columns.mjs — Wiki 共创栏目三件事（规格 2.6，步骤 13）。
 *
 *   --check        校验栏目配置：缺补充人/审核人、模板不认识、栏目重名、引用没登记的人或组，一次列全。
 *   --backfill     给已生效的知识卡补栏目归属（column / column_template / backfill_status）。
 *                  按条目已有的 category 找栏目，找不到就不填——不猜类目。
 *   --mpm <json>   MPM 编码匹配失败 → 一条 draft 异常记录，可查（scanIssues）可审（review）。
 *
 * 落盘只走现有 ingest()（快照与审核痕同一套），改头只走 ingest 导出的 setFrontmatterKeys；
 * 读栏目配置与规则判定在 engine/columns.mjs。不新建服务、不建库。
 *
 *   node scripts/knowledge-columns.mjs --config <columns.json> [--workspace <workspace.json>] --check
 *   node scripts/knowledge-columns.mjs --config <columns.json> --root <语料根> --backfill [--dry-run]
 *   node scripts/knowledge-columns.mjs --config <columns.json> --root <语料根> --mpm <mpm.json> [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import { readColumnsConfig, validateColumns, columnForCategory } from "../engine/columns.mjs";
import { walkMarkdown, readFrontmatterOnly, resolvedRoot, SKIP_DIRS } from "../engine/scan.mjs";
import { reviewStatusOf } from "../engine/lib.mjs";
import { ingest, setFrontmatterKeys } from "../engine/ingest.mjs";
import { refreshIndexIfPresent } from "../engine/candidate-recall.mjs";

/** 读一个 JSON 文件；读不到或不是合法 JSON 返回 { error }。 */
function readJson(file) {
  try { return { value: JSON.parse(fs.readFileSync(file, "utf8")) }; }
  catch (err) { return { error: `读不了 ${file}：${err && err.message ? err.message : String(err)}` }; }
}

/** 校验栏目配置。给了 workspace 配置才校验人员是否登记；没给就明说跳过这一项。 */
export function checkColumns({ configFile, workspaceFile }) {
  const cfg = readColumnsConfig(configFile);
  if (cfg.error) return { ok: false, errors: [cfg.error], warnings: [] };
  let authz = {};
  const warnings = [];
  if (workspaceFile) {
    const ws = readJson(workspaceFile);
    if (ws.error) return { ok: false, errors: [ws.error], warnings };
    authz = ws.value?.authz ?? ws.value; // 允许 authz 平铺，也允许包在 authz 键里
  } else {
    warnings.push("没给 --workspace：只校验栏目自身（必填人非空、模板与规则受控），不校验这些人是否在权限表里登记");
  }
  const result = validateColumns(cfg.columns, authz);
  return { ...result, warnings, columns: cfg.columns };
}

/**
 * 结构化回填：扫已生效的知识卡，按 category 找栏目，补 column / column_template / backfill_status。
 * 类目缺失或配置里没有对应栏目时记 skipped 与原因，不改类目、不猜。
 */
export function backfillColumns({ root, columns, dryRun = false }) {
  const rootFwd = resolvedRoot(root);
  const rows = [];
  for (const file of walkMarkdown(rootFwd, SKIP_DIRS)) {
    const fm = readFrontmatterOnly(file);
    if (String(fm.get("entry_kind") ?? "").trim().toLowerCase() !== "knowledge") continue;
    if (reviewStatusOf(fm) !== "approved") continue;
    if (fm.get("snapshot_of")) continue; // 快照不参与回填
    const rel = String(file).replace(/\\/g, "/").replace(rootFwd + "/", "");
    const category = String(fm.get("category") ?? fm.get("selected_category") ?? "").trim();
    const col = columnForCategory(columns, category);
    const reason = col ? "" : (category ? `类目「${category}」在栏目配置里没有对应栏目` : "条目没写类目（category），不猜");
    rows.push({ path: rel, category, column: col?.name ?? null, status: col ? "done" : "skipped", reason });
    if (dryRun) continue;
    const abs = path.join(rootFwd, rel);
    const entries = col
      ? [["column", col.name], ["column_template", col.template], ["backfill_status", "done"]]
      : [["backfill_status", "skipped"], ["backfill_reason", reason]];
    try { fs.writeFileSync(abs, setFrontmatterKeys(fs.readFileSync(abs, "utf8"), entries), "utf8"); }
    catch (err) { rows[rows.length - 1].error = `写不回 ${rel}：${err && err.message ? err.message : String(err)}`; }
  }
  if (!dryRun) { try { refreshIndexIfPresent(root, { force: true }); } catch { /* 索引下一次检索补齐 */ } }
  return rows;
}

/**
 * MPM 编码匹配失败 → 异常记录。匹配成功（matched_code 非空）的不产。
 * 写成 draft 知识条目，`event: mpm_mismatch`；审核通过表示人已处理，否掉表示不处理——记录都留着。
 */
export function writeMpmIssues({ root, items, columns, dryRun = false, channel = "columns" }) {
  const list = Array.isArray(items) ? items : [];
  const written = [];
  for (const it of list) {
    const caseId = String(it?.case_id ?? "").trim().replace(/[\r\n]+/g, " ");
    const matched = String(it?.matched_code ?? "").trim();
    if (!caseId || matched) continue;
    const category = String(it?.category ?? "").trim();
    const col = columnForCategory(columns, category);
    const content = [
      "## 异常",
      "",
      `- 用例：${caseId}`,
      `- 输入编码：${String(it?.input_code ?? "").trim() || "—"}`,
      `- 类目：${category || "—"}`,
      "- 匹配结果：未匹配到 MPM 编码",
      "",
      "> 异常记录。可查、可审：审核通过表示已人工处理，否掉表示不处理。记录本身不参与检索（草稿）。",
      "",
    ].join("\n");
    if (dryRun) { written.push({ caseId, file: null }); continue; }
    const r = ingest({
      root, channel,
      summary: `MPM 编码匹配失败：${caseId}`,
      content,
      event: "mpm_mismatch",
      entry_kind: "knowledge",
      review_status: "draft",
      ...(col ? { column: col.name } : {}),
    });
    written.push({ caseId, file: r.file ?? null, ...(r.error ? { error: r.error } : {}) });
  }
  return written;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i + 1 >= process.argv.length) return "";
  return process.argv[i + 1];
}

async function main() {
  const configFile = arg("--config");
  const root = arg("--root");
  const dryRun = process.argv.includes("--dry-run");
  const askCheck = process.argv.includes("--check");
  const askBackfill = process.argv.includes("--backfill");
  const mpmFile = arg("--mpm");
  if (!configFile) {
    process.stderr.write("用法：node scripts/knowledge-columns.mjs --config <columns.json> [--check | --backfill --root <根> | --mpm <mpm.json> --root <根>]\n");
    process.exitCode = 1;
    return;
  }
  const cfg = readColumnsConfig(configFile);
  if (cfg.error) { process.stderr.write(cfg.error + "\n"); process.exitCode = 1; return; }

  if (askCheck) {
    const r = checkColumns({ configFile, workspaceFile: arg("--workspace") });
    for (const w of r.warnings) process.stdout.write(`! ${w}\n`);
    for (const e of r.errors) process.stdout.write(`✗ ${e}\n`);
    if (r.ok) process.stdout.write(`✓ 栏目配置 ${r.columns.length} 栏校验通过\n`);
    if (!r.ok) process.exitCode = 1;
  }

  if (askBackfill) {
    if (!root) { process.stderr.write("--backfill 要给 --root <语料根>\n"); process.exitCode = 1; return; }
    const rows = backfillColumns({ root, columns: cfg.columns, dryRun });
    for (const row of rows) {
      process.stdout.write(`${row.status === "done" ? "✓" : "·"} ${row.path} → ${row.column ?? "未归属"}${row.reason ? `（${row.reason}）` : ""}${row.error ? ` — ${row.error}` : ""}\n`);
    }
    const done = rows.filter(r => r.status === "done").length;
    process.stdout.write(`\n知识卡 ${rows.length} 张：归属 ${done} 张，跳过 ${rows.length - done} 张${dryRun ? "（dry-run，未写库）" : ""}。\n`);
  }

  if (mpmFile) {
    if (!root) { process.stderr.write("--mpm 要给 --root <语料根>\n"); process.exitCode = 1; return; }
    const parsed = readJson(mpmFile);
    if (parsed.error) { process.stderr.write(parsed.error + "\n"); process.exitCode = 1; return; }
    const items = Array.isArray(parsed.value) ? parsed.value : parsed.value?.items;
    if (!Array.isArray(items)) { process.stderr.write("MPM 文件要有 items 数组（或直接是数组）。\n"); process.exitCode = 1; return; }
    const written = writeMpmIssues({ root, items, columns: cfg.columns, dryRun });
    for (const w of written) process.stdout.write(`${w.error ? "✗" : "✓"} ${w.caseId}${w.file ? ` → ${w.file}` : "（dry-run）"}${w.error ? ` — ${w.error}` : ""}\n`);
    process.stdout.write(`\n匹配失败 ${written.length} 例${dryRun ? "（dry-run，未写库）" : "，均已写为待审异常记录"}。\n`);
    if (written.some(w => w.error)) process.exitCode = 1;
  }
}

const invoked = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/knowledge-columns.mjs");
if (invoked) {
  main().catch(err => {
    process.stderr.write(`knowledge-columns: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
