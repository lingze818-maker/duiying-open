import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importQ02 } from "../scripts/import-q02.mjs";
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
  const r = importQ02({ q02: Q02, outDir: out, now: "2026-12-11T09:00:00Z" });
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
