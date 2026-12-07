import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runAcceptance, evaluate, readTruthRoot, renderReport } from "../scripts/acceptance-dry-run.mjs";

const RUNNER = fileURLToPath(new URL("../scripts/acceptance-dry-run.mjs", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../examples/partner-xiaolin", import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-accept-"));
}

test("验收跑法记录命中文件，也记录正确地说明未命中", async () => {
  const questions = [
    { id: "hit-deploy", query: "部署", expect: "hit", path: "会议纪要.md" },
    { id: "miss-token", query: "no-such-ledger-441", expect: "miss" },
  ];
  const report = await runAcceptance({ root: EXAMPLE, questions });
  assert.equal(report.ok, true);
  assert.equal(report.total, 2);
  assert.equal(report.passed, 2);
  assert.equal(report.failed, 0);
  const hit = report.items.find(item => item.id === "hit-deploy");
  assert.equal(hit.pass, true);
  assert.ok(hit.paths.includes("会议纪要.md"));
  const miss = report.items.find(item => item.id === "miss-token");
  assert.equal(miss.pass, true);
  assert.equal(miss.explained, true);
  assert.equal(miss.note, "没有命中的记忆。");
  assert.deepEqual(miss.paths, []);

  const wrong = await runAcceptance({
    root: EXAMPLE,
    questions: [{ id: "bad", query: "部署", expect: "hit", path: "不存在.md" }],
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.items[0].pass, false);

  const falseMiss = await runAcceptance({
    root: EXAMPLE,
    questions: [{ id: "bad-miss", query: "部署", expect: "miss" }],
  });
  assert.equal(falseMiss.ok, false);
  assert.equal(falseMiss.items[0].explained, false);

  const dir = tmp();
  const file = path.join(dir, "questions.json");
  const out = path.join(dir, "report.json");
  fs.writeFileSync(file, JSON.stringify({ questions }));
  const res = spawnSync(process.execPath, [RUNNER, "--questions", file, "--root", EXAMPLE, "--out", out], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(written.ok, true);
  assert.equal(written.total, 2);
  assert.match(res.stderr, /20/);
});

// ---- 评测模式：冻结输出 × 真值根 → 双口径 + 四态 + 逐例差异 ----

const VERSION = { workflow: "w1", knowledge: "k1", product: "p1", run_at: "2026-12-07" };

function writeTruth(dir, name, fm) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `---\n${fm}\n---\n\n# 真值\n`, "utf8");
}

function truthRoot() {
  const dir = path.join(tmp(), "truth");
  writeTruth(dir, "c1.md", "entry_kind: truth\ncase_id: c1\ntruth_code: T1");
  writeTruth(dir, "c2.md", "entry_kind: truth\ncase_id: c2\ntruth_code: T2\nsame_item: S2");
  writeTruth(dir, "c3.md", "entry_kind: truth\ncase_id: c3\ntruth_code: T3");
  writeTruth(dir, "c4.md", "entry_kind: truth\ncase_id: c4\ntruth_code: T4\nstrict_eligible: false\nexclusion_reason: truth_conflict");
  writeTruth(dir, "c5.md", "entry_kind: truth\ncase_id: c5\ntruth_code: T5\nsame_item: S5");
  return dir;
}

function runsFixture(extra = []) {
  return { runs: [
    { case_id: "c1", candidates: ["T1", "X"] },
    { case_id: "c2", candidates: ["S2", "Y"] },
    { case_id: "c3", candidates: ["A", "B", "C", "D", "E", "F", "T3"] },
    { case_id: "c4", candidates: ["T4"] },
    { case_id: "c5", candidates: ["A", "B", "S5"] },
    ...extra,
  ] };
}

test("评测: 编码/同物双口径同时出，分母剔除与逐例差异对得上", () => {
  const result = evaluate({ truthRoot: truthRoot(), runs: runsFixture(), version: VERSION });
  assert.equal(result.total, 5);
  // 严格口径分母 4（c4 真值冲突被剔除）
  assert.deepEqual(result.metrics.code.top1, { hit: 1, total: 4 });
  assert.deepEqual(result.metrics.code.top5, { hit: 1, total: 4 });
  assert.deepEqual(result.metrics.same_item.top1, { hit: 2, total: 4 }, "c1 编码即同物、c2 同类码在第 1 位");
  assert.deepEqual(result.metrics.same_item.top5, { hit: 3, total: 4 }, "c5 同类码在第 3 位，只进 Top5");
  assert.deepEqual(result.metrics.coverage, { with_candidates: 5, total: 5 });
  assert.equal(result.metrics.states.success_with_candidates, 5);
  assert.equal(result.metrics.exclusions.truth_conflict, 1);
  assert.equal(result.ok, true);

  const byId = Object.fromEntries(result.rows.map(r => [r.case_id, r]));
  assert.equal(byId.c1.diff_reason, null);
  assert.equal(byId.c2.diff_reason, "同物命中、编码不同");
  assert.equal(byId.c3.diff_reason, "进池排丢", "第 7 名算进池排丢，不是未进池");
  assert.equal(byId.c3.candidates.length, 5, "表里只展示前五");
  assert.equal(byId.c5.diff_reason, "同物命中、编码不同");
  assert.equal(byId.c5.same_item_rank, 3);
  assert.equal(byId.c4.diff_reason, "truth_conflict");
  assert.equal(byId.c4.strict_eligible, false);
});

test("评测: 系统失败单列，不算业务拒答；有系统失败时 ok 为假", () => {
  const result = evaluate({
    truthRoot: truthRoot(),
    runs: { runs: [
      { case_id: "c1", candidates: ["T1"] },
      { case_id: "c2", candidates: ["S2"] },
      { case_id: "c3", candidates: [], state: "system_failed" },
      { case_id: "c4", candidates: ["T4"] },
      { case_id: "c5", candidates: ["A", "B", "S5"] },
    ] },
    version: VERSION,
  });
  assert.equal(result.metrics.states.system_failed, 1);
  assert.equal(result.metrics.states.success_no_reliable, 0);
  assert.equal(result.metrics.coverage.with_candidates, 4);
  assert.equal(result.rows.find(r => r.case_id === "c3").diff_reason, "系统失败");
  assert.equal(result.ok, false);
});

test("评测: 缺版本、缺跑批、真值根混入非真值条目都直接报错", () => {
  assert.throws(() => evaluate({ truthRoot: truthRoot(), runs: runsFixture() }), /版本号/);
  assert.throws(() => evaluate({ truthRoot: truthRoot(), runs: runsFixture(), version: { workflow: "w1" } }), /版本号缺字段/);
  assert.throws(() => evaluate({
    truthRoot: truthRoot(),
    runs: { runs: [{ case_id: "c1", candidates: ["T1"] }] },
    version: VERSION,
  }), /没有跑批结果/);

  const bad = path.join(tmp(), "bad-truth");
  writeTruth(bad, "x.md", "case_id: x\ntruth_code: T");
  assert.throws(() => readTruthRoot(bad), /非真值条目/);
});

test("评测: 报告含双口径与逐例差异表；CLI 可写 markdown", () => {
  const dir = tmp();
  const runsFile = path.join(dir, "runs.json");
  fs.writeFileSync(runsFile, JSON.stringify(runsFixture()), "utf8");
  const reportFile = path.join(dir, "report.md");
  const res = spawnSync(process.execPath, [
    RUNNER, "--truth", truthRoot(), "--runs", runsFile,
    "--version", JSON.stringify(VERSION), "--report", reportFile,
  ], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const md = fs.readFileSync(reportFile, "utf8");
  assert.match(md, /## 双口径/);
  assert.match(md, /## 逐例差异/);
  assert.match(md, /workflow=w1/);
  assert.match(md, /\| c3 \|/);
  assert.equal(md.split("\n").filter(l => l.startsWith("| c")).length, 5, "五个用例各一行");
});

