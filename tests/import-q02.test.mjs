import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importQ02, loadQ02FromSqlite } from "../scripts/import-q02.mjs";
import { evaluate } from "../scripts/acceptance-dry-run.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-q02-"));
}

const Q02 = {
  dataset: { code: "虚构联合集", version: "2026-09-08", knowledge: "k-1" },
  cases: [
    {
      case_id: "C-001",
      input: { brand: "甲牌", name: "靠尺", category: "尺类" },
      truth: { code: "A1", same_item: ["A2"] },
      candidates: ["A1", "B1"],
      state: "success_with_candidates",
      decision: { selected: "A1", selected_facts: { brand: "甲牌", name: "靠尺", category: "尺类" }, confirmed: true },
    },
    {
      case_id: "C-002",
      input: { brand: "", name: "润滑油", category: "油类" },
      truth: { code: "B2" },
      candidates: ["X1"],
      state: "success_no_reliable",
      decision: { selected: "B2", corrected_from: "X1", selected_facts: { brand: "乙牌", name: "润滑油 46#", category: "油类" } },
    },
    {
      case_id: "C-003",
      input: {},
      truth: { code: "C3", strict_eligible: false, exclusion_reason: "truth_conflict" },
      candidates: ["C3"],
      state: "success_with_candidates",
    },
  ],
};

test("导入: 生成真值根、跑批与决策，能直接喂给评测", () => {
  const out = tmp();
  const r = importQ02({ q02: Q02, outDir: out, version: { workflow: "wf-t", knowledge: "k-t", product: "p-t", run_at: "2026-12-11 10:00" } });
  assert.ok(!r.error, r.error);
  assert.equal(r.total, 3);
  assert.equal(r.strict, 2);
  assert.equal(r.excluded, 1);
  assert.equal(r.files.length, 3);

  const runs = JSON.parse(fs.readFileSync(path.join(out, "runs.json"), "utf8"));
  const ev = evaluate({ truthRoot: path.join(out, "truth"), runs: runs.runs, version: runs.version });
  assert.equal(ev.total, 3);
  assert.equal(ev.metrics.same_item.top1.total, 2, "剔除的那条不进严格口径");
  assert.equal(ev.metrics.same_item.top1.hit, 1, "C-001 同物码在第一位");

  const decisions = JSON.parse(fs.readFileSync(path.join(out, "decisions.json"), "utf8"));
  assert.equal(decisions.decisions.length, 2, "没有 decision 的不写进决策记录");
  assert.equal(decisions.decisions.find(d => d.case_id === "C-002").corrected_from, "X1");

  const truthFile = fs.readFileSync(path.join(out, "truth", "C-001.md"), "utf8");
  assert.match(truthFile, /^entry_kind: truth$/m);
  assert.match(truthFile, /^truth_code: A1$/m);
  assert.match(truthFile, /^same_item: A2$/m);
});

test("导入: dry-run 不写盘，但给出同样的统计", () => {
  const out = path.join(tmp(), "never");
  const r = importQ02({ q02: Q02, outDir: out, dryRun: true });
  assert.ok(!r.error, r.error);
  assert.equal(r.total, 3);
  assert.equal(fs.existsSync(out), false);
});

test("导入: 坏输入会明确报错，不写半截", () => {
  const bad = (patch) => importQ02({ q02: { ...Q02, cases: [{ ...Q02.cases[0], ...patch }] }, outDir: tmp() });

  assert.match(bad({ case_id: "" }).error, /缺 case_id/);
  assert.match(bad({ truth: {} }).error, /缺 truth\.code/);
  assert.match(bad({ truth: { code: "A1", same_item: ["A1"] } }).error, /same_item 里出现了主码/);
  assert.match(bad({ state: "weird" }).error, /state 不认识/);
  assert.match(bad({ truth: { code: "A1", exclusion_reason: "别的原因" } }).error, /exclusion_reason 不认识/);
  assert.match(bad({ truth: { code: "A1", strict_eligible: true, exclusion_reason: "truth_conflict" } }).error, /写了剔除原因却仍是 strict_eligible=true/);
});

test("导入: case_id 重复报错", () => {
  const r = importQ02({ q02: { cases: [Q02.cases[0], Q02.cases[0]] }, outDir: tmp() });
  assert.match(r.error, /case_id 重复/);
});

test("导入: 选码不在候选里给警告而不是报错（改码场景）", () => {
  const r = importQ02({ q02: Q02, outDir: tmp() });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /C-002：采购选码 B2 不在候选里/);
});

async function sqliteAvailable() {
  try { await import("node:sqlite"); return true; } catch { return false; }
}

test("导入: 直读交接包 SQLite（需要 node:sqlite，Node 18 自动跳过）", async (t) => {
  if (!(await sqliteAvailable())) { t.skip("本机 Node 没有 node:sqlite"); return; }
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(tmp(), "q02.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE test_cases (case_uid INTEGER, source_case_id TEXT, primary_truth_code TEXT, strict_code_hit_eligible INTEGER, truth_conflict_flag INTEGER, customer_brand_input TEXT, customer_material_name TEXT, procurement_category_lv4 TEXT, actual_top1_code TEXT, baseline_top1_code TEXT, procurement_material_brand TEXT, procurement_material_name TEXT)");
  db.exec("CREATE TABLE baseline_candidates (case_uid INTEGER, candidate_rank INTEGER, material_code TEXT)");
  db.exec("CREATE TABLE metadata (key TEXT, value TEXT)");
  const ins = db.prepare("INSERT INTO test_cases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  ins.run(1, "C-1", "A1", 1, 0, "甲牌", "靠尺", "尺类", "A1", "A1", "甲牌", "靠尺");
  ins.run(2, "C-2", "B2", 1, 0, "", "润滑油", "油类", "", "X1", "乙牌", "润滑油");
  ins.run(3, "C-3", "C3", 0, 1, "", "", "", "", "", "", "");
  const inc = db.prepare("INSERT INTO baseline_candidates VALUES (?,?,?)");
  inc.run(1, 1, "A1"); inc.run(2, 1, "X1");
  const inm = db.prepare("INSERT INTO metadata VALUES (?,?)");
  inm.run("dataset_id", "q02-handoff"); inm.run("dataset_version", "2026-09-08");
  db.close();

  const loaded = await loadQ02FromSqlite(file, { expectCases: 3, expectStrict: 2 });
  assert.ok(!loaded.error, loaded.error);
  assert.equal(loaded.stats.total, 3);
  assert.equal(loaded.stats.strict, 2);

  const out = tmp();
  const r = importQ02({ q02: loaded.q02, outDir: out, version: { workflow: "wf-t", knowledge: "k-t", product: "p-t", run_at: "2026-12-11 10:00" } });
  assert.ok(!r.error, r.error);
  const runs = JSON.parse(fs.readFileSync(path.join(out, "runs.json"), "utf8"));
  const ev = evaluate({ truthRoot: path.join(out, "truth"), runs: runs.runs, version: runs.version });
  assert.equal(ev.total, 3);
});

test("导入: SQLite 条数对不上时拒绝，不悄悄改分母", async (t) => {
  if (!(await sqliteAvailable())) { t.skip("本机 Node 没有 node:sqlite"); return; }
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(tmp(), "q02b.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE test_cases (case_uid INTEGER, source_case_id TEXT, primary_truth_code TEXT, strict_code_hit_eligible INTEGER, truth_conflict_flag INTEGER, customer_brand_input TEXT, customer_material_name TEXT, procurement_category_lv4 TEXT, actual_top1_code TEXT, baseline_top1_code TEXT, procurement_material_brand TEXT, procurement_material_name TEXT)");
  db.exec("CREATE TABLE baseline_candidates (case_uid INTEGER, candidate_rank INTEGER, material_code TEXT)");
  db.prepare("INSERT INTO test_cases VALUES (1,?,?,1,0,?,?,?,?,?,?,?)").run("C-1", "A1", "甲牌", "靠尺", "尺类", "A1", "A1", "甲牌", "靠尺");
  db.close();

  const loaded = await loadQ02FromSqlite(file, { expectCases: 256 });
  assert.match(loaded.error, /对不上/);
  assert.match(loaded.error, /不悄悄改分母/);
});

test("导入: 运行侧看不到真值（runs 只带码与状态）", () => {
  const out = tmp();
  const r = importQ02({ q02: Q02, outDir: out });
  assert.ok(!r.error, r.error);
  const runs = JSON.parse(fs.readFileSync(path.join(out, "runs.json"), "utf8"));
  for (const run of runs.runs) {
    assert.deepEqual(Object.keys(run).sort(), ["candidates", "case_id", "state"], "跑批条目不该带真值字段");
    assert.equal("truth_code" in run, false);
    assert.equal("truth" in run, false);
  }
  // 真值只在真值根里
  const truthFiles = fs.readdirSync(path.join(out, "truth"));
  assert.equal(truthFiles.length, 3);
});

test("导入: 分组由调用方给，只统计不判断（显式品牌/去品牌镜像能成对看）", () => {
  const out = tmp();
  const groups = { "C-001": "显式品牌", "C-002": "去品牌镜像", "C-003": "显式品牌" };
  const r = importQ02({ q02: Q02, outDir: out, groups });
  assert.ok(!r.error, r.error);
  const byName = Object.fromEntries((r.groupStats ?? []).map(g => [g.name, g]));
  assert.equal(byName["显式品牌"].total, 2);
  assert.equal(byName["显式品牌"].strict, 1, "剔除的那条不进严格口径");
  assert.equal(byName["去品牌镜像"].total, 1);
  // 没分组的不丢，落到「未分组」
  const r2 = importQ02({ q02: Q02, outDir: tmp(), groups: { "C-001": "甲" } });
  assert.equal(r2.groupStats.find(g => g.name === "未分组").total, 2);
});

test("导入: 不给版本时不构造假版本，runs.json 也没有 version（评测会拒绝）", () => {
  const out = tmp();
  const r = importQ02({ q02: Q02, outDir: out });
  assert.equal(r.version, null, "缺省不该编一个版本");
  const runs = JSON.parse(fs.readFileSync(path.join(out, "runs.json"), "utf8"));
  assert.equal("version" in runs, false);
  assert.throws(() => evaluate({ truthRoot: path.join(out, "truth"), runs: runs.runs, version: runs.version }), /版本/);
});

test("导入: 历史基线不当采购确认（actual 空时 confirmed 为 false）", async (t) => {
  if (!(await sqliteAvailable())) { t.skip("本机 Node 没有 node:sqlite"); return; }
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(tmp(), "q02c.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE test_cases (case_uid INTEGER, source_case_id TEXT, primary_truth_code TEXT, strict_code_hit_eligible INTEGER, truth_conflict_flag INTEGER, customer_brand_input TEXT, customer_material_name TEXT, procurement_category_lv4 TEXT, actual_top1_code TEXT, baseline_top1_code TEXT, procurement_material_brand TEXT, procurement_material_name TEXT)");
  db.exec("CREATE TABLE baseline_candidates (case_uid INTEGER, candidate_rank INTEGER, material_code TEXT)");
  const ins = db.prepare("INSERT INTO test_cases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  ins.run(1, "C-A", "A1", 1, 0, "甲牌", "靠尺", "尺类", "A1", "", "甲牌", "靠尺");      // 采购实际选码
  ins.run(2, "C-B", "B2", 1, 0, "", "润滑油", "油类", "", "X1", "乙牌", "润滑油");       // 只有历史基线
  ins.run(3, "C-C", "C3", 1, 0, "", "", "", "", "", "", "");                            // 都没有
  db.close();

  const loaded = await loadQ02FromSqlite(file);
  assert.ok(!loaded.error, loaded.error);
  const out = tmp();
  const r = importQ02({ q02: loaded.q02, outDir: out, version: { workflow: "w", knowledge: "k", product: "p", run_at: "2026-12-11 10:00" } });
  assert.equal(r.withActual, 1, "只有 actual 那条算采购选码");
  assert.equal(r.withBaseline, 1, "基线那条单独统计");
  const decisions = JSON.parse(fs.readFileSync(path.join(out, "decisions.json"), "utf8")).decisions;
  const byId = Object.fromEntries(decisions.map(d => [d.case_id, d]));
  assert.equal(byId["C-A"].confirmed, true);
  assert.equal(byId["C-B"].confirmed, false, "历史基线不算确认");
  assert.equal(byId["C-B"].source, "baseline");
  assert.equal("C-C" in byId, false, "没有选码的不写决策记录");
});
