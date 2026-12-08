import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluate } from "../scripts/acceptance-dry-run.mjs";
import {
  scanKnowledge, failureBreakdown, doctorSummary, candidateSummary,
  buildWeekly, renderWeekly,
} from "../scripts/weekly-report.mjs";

const RUNNER = fileURLToPath(new URL("../scripts/weekly-report.mjs", import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-weekly-"));
}

const VERSION = { workflow: "w1", knowledge: "k1", product: "p1", run_at: "2026-12-08" };

function writeFile(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

/** 语料根：知识条目覆盖五种状态、两条关系条目（一条错误关系）、一篇普通笔记。 */
function corpus() {
  const root = tmp();
  writeFile(root, "知识/草稿.md", "---\nentry_kind: knowledge\nreview_status: draft\n---\n\n# 草稿\n\n待审的知识卡。\n");
  writeFile(root, "知识/生效.md", "---\nentry_kind: knowledge\n---\n\n# 生效\n\n已生效的知识卡（缺省 approved）。\n");
  writeFile(root, "知识/待人审.md", "---\nentry_kind: knowledge\nreview_status: pending\n---\n\n# 待人审\n\n等人看。\n");
  writeFile(root, "知识/否掉.md", "---\nentry_kind: knowledge\nreview_status: rejected\n---\n\n# 否掉\n\n不要这条。\n");
  writeFile(root, "知识/作废.md", "---\nentry_kind: knowledge\nreview_status: expired\n---\n\n# 作废\n\n旧的。\n");
  writeFile(root, "知识/错关系.md", "---\nentry_kind: knowledge\nrelation_type: wrong\nrelation_target: 知识/生效.md\n---\n\n# 错关系\n\n这条关系标错了。\n");
  writeFile(root, "知识/同物.md", "---\nentry_kind: knowledge\nrelation_type: exact\nrelation_target: 知识/生效.md\n---\n\n# 同物\n\n完全同物关系。\n");
  writeFile(root, "笔记/普通.md", "---\ndate: 2026-12-01\n---\n\n# 普通笔记\n\n不是知识条目。\n");
  return root;
}

function truthRoot() {
  const dir = path.join(tmp(), "truth");
  writeFile(dir, "c1.md", "---\nentry_kind: truth\ncase_id: c1\ntruth_code: T1\n---\n");
  writeFile(dir, "c2.md", "---\nentry_kind: truth\ncase_id: c2\ntruth_code: T2\nsame_item: S2\n---\n");
  writeFile(dir, "c3.md", "---\nentry_kind: truth\ncase_id: c3\ntruth_code: T3\n---\n");
  writeFile(dir, "c4.md", "---\nentry_kind: truth\ncase_id: c4\ntruth_code: T4\nstrict_eligible: false\nexclusion_reason: truth_conflict\n---\n");
  return dir;
}

function runsFixture() {
  return { runs: [
    { case_id: "c1", candidates: ["T1", "X"] },                    // 编码 Top1
    { case_id: "c2", candidates: ["A", "S2", "B"] },               // 同物命中、编码不同
    { case_id: "c3", candidates: ["A", "B"] },                     // 未进池
    { case_id: "c4", candidates: ["T4"] },                         // 被剔除
  ] };
}

test("周报: 同一批跑批两次，渲染逐字节一致", () => {
  const root = corpus();
  const args = { root, truthRoot: truthRoot(), runs: runsFixture(), version: VERSION };
  const a = renderWeekly(buildWeekly({ ...args }));
  const b = renderWeekly(buildWeekly({ ...args }));
  assert.equal(a, b, "两次渲染必须一致（没有时间戳、没有随机顺序）");
});

test("周报: 评测数字与 evaluate 逐项对得上，不二次计算", () => {
  const root = corpus();
  const truth = truthRoot();
  const runs = runsFixture();
  const evaluation = evaluate({ truthRoot: truth, runs, version: VERSION });
  const md = renderWeekly(buildWeekly({ root, truthRoot: truth, runs, version: VERSION }));

  const m = evaluation.metrics;
  // 编码口径：两行都要对得上（分子/分母/百分比）。
  assert.ok(md.includes(`编码 | ${m.code.top1.hit}/${m.code.top1.total}`), "编码 Top1");
  assert.ok(md.includes(`${m.code.top5.hit}/${m.code.top5.total}`), "编码 Top5");
  assert.ok(md.includes(`同物 | ${m.same_item.top1.hit}/${m.same_item.top1.total}`), "同物 Top1");
  assert.ok(md.includes(`覆盖率 ${m.coverage.with_candidates}/${m.coverage.total}`), "覆盖率");
  assert.ok(md.includes(`有候选 ${m.states.success_with_candidates}`), "四态");
  assert.ok(md.includes(`真值冲突 ${m.exclusions.truth_conflict}`), "剔除");
  assert.ok(md.includes(`用例数：${evaluation.total}（严格口径 ${m.code.top5.total}；剔除 ${evaluation.total - m.code.top5.total}）`));
});

test("周报: 知识审核进度统计准确（五态、错关系、普通笔记不混入）", () => {
  const root = corpus();
  const k = scanKnowledge({ root });
  assert.equal(k.knowledgeTotal, 7, "七条 entry_kind: knowledge");
  // 生效、错关系、同物三条没写 review_status，按缺省计 approved。
  assert.deepEqual(k.statuses, { draft: 1, pending: 1, approved: 3, rejected: 1, expired: 1 });
  assert.equal(k.unknown, 0);
  assert.equal(k.relationEntries, 2, "两条带 relation_type");
  assert.equal(k.inactiveRelations, 1, "其中一条 wrong 不上检索面");

  const md = renderWeekly(buildWeekly({ root, truthRoot: truthRoot(), runs: runsFixture(), version: VERSION }));
  assert.match(md, /知识条目 7 条：生效 3 · 草稿 1 · 待人审 1 · 否掉 1 · 已作废 1/);
  assert.match(md, /关系条目 2 条（其中 1 条标了错误或失效/);
});

test("周报: 失败分层合计与未中例数一致；剔除的不算失败但可见", () => {
  const evaluation = evaluate({ truthRoot: truthRoot(), runs: runsFixture(), version: VERSION });
  const rows = evaluation.rows;
  const breakdown = failureBreakdown(rows);
  const total = breakdown.reduce((s, f) => s + f.count, 0);
  const notHit = rows.filter(r => r.diff_reason !== null).length;
  assert.equal(total, notHit, "分层合计等于没中的行数");
  assert.ok(breakdown.some(f => f.reason === "同物命中、编码不同"));
  assert.ok(breakdown.some(f => f.reason === "未进池"));
  assert.ok(breakdown.some(f => f.reason === "truth_conflict"), "被剔除的行带剔除原因");

  const md = renderWeekly(buildWeekly({ root: corpus(), truthRoot: truthRoot(), runs: runsFixture(), version: VERSION }));
  assert.match(md, /\| 未进池 \| 1 \|/);
  assert.match(md, /\| 同物命中、编码不同 \| 1 \|/);
  assert.match(md, /编码 Top5 命中 1 例；没中 3 例（含被剔除的）/);
});

test("周报: 给了决策与失败例才出候选与归因两段；不给时写明不产", () => {
  const root = corpus();
  const base = renderWeekly(buildWeekly({ root, truthRoot: truthRoot(), runs: runsFixture(), version: VERSION }));
  assert.match(base, /本轮没给决策记录，不产知识候选/);
  assert.equal(base.includes("召回归因"), false);

  const decisions = [
    { case_id: "Q1", input: { brand: "甲", name: "油", category: "润滑" }, candidates: ["C1"], selected: "C2", selected_facts: { brand: "乙", name: "油#", category: "润滑" }, confirmed: true },
    { case_id: "Q2", input: { brand: "甲", name: "油", category: "润滑" }, candidates: ["C1"], selected: "C2", selected_facts: { brand: "乙", name: "油#", category: "润滑" } },
  ];
  const failures = [
    { case_id: "f1", truth_code: "T9", channels: { lexical: ["A"] } },
    { case_id: "f2", truth_code: "T8", channels: { lexical: ["T8"] }, pool: ["A"] },
  ];
  const withExtra = renderWeekly(buildWeekly({ root, truthRoot: truthRoot(), runs: runsFixture(), version: VERSION, decisions, failures }));
  assert.match(withExtra, /本轮知识候选 \d+ 条：/);
  assert.match(withExtra, /召回归因 2 条：任一路都没召回 1 · 进了通道没进池 1/);
  assert.match(withExtra, /\| f1 \| 任一路都没召回 \|/);
});

test("周报: 体检项按类型计数；候选按四类计数", () => {
  const report = [
    { type: "title_quality", file: "a", detail: "" },
    { type: "title_quality", file: "b", detail: "" },
    { type: "missing_date", file: "c", detail: "" },
  ];
  assert.deepEqual(doctorSummary(report), [
    { type: "title_quality", count: 2 },
    { type: "missing_date", count: 1 },
  ]);
  const cands = [{ type: "brand_alias" }, { type: "brand_alias" }, { type: "same_item_code" }];
  assert.deepEqual(candidateSummary(cands), {
    total: 3,
    byType: [{ type: "brand_alias", count: 2 }, { type: "same_item_code", count: 1 }],
  });
});

test("周报: CLI 能跑并落文件；缺参数时直说用法", () => {
  const dir = tmp();
  const root = corpus();
  const truth = truthRoot();
  const runsFile = path.join(dir, "runs.json");
  fs.writeFileSync(runsFile, JSON.stringify(runsFixture()), "utf8");
  const outFile = path.join(dir, "weekly.md");
  const res = spawnSync(process.execPath, [
    RUNNER, "--root", root, "--truth", truth, "--runs", runsFile,
    "--version", JSON.stringify(VERSION), "--report", outFile,
  ], { encoding: "utf8" });
  assert.equal(res.status, 0, "没有系统失败就退出 0；被剔除与没中的不算系统失败");
  const md = fs.readFileSync(outFile, "utf8");
  assert.match(md, /^# 周报/);
  assert.match(md, /## 一、评测/);
  assert.match(md, /## 五、逐例差异/);

  const missing = spawnSync(process.execPath, [RUNNER], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--root <运行根>/);
});
