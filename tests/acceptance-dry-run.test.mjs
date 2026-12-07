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
const SPEC = fileURLToPath(new URL("../docs/specs/enterprise-eval-loop.md", import.meta.url));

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

test("评测: 真值字段受控——行内注释、清单外原因、自相矛盾都报错，不猜着读", () => {
  const dir = path.join(tmp(), "truth-strict");
  writeTruth(dir, "c1.md", "entry_kind: truth\ncase_id: c1\ntruth_code: T1");
  const runsOne = { runs: [{ case_id: "c1", candidates: ["T1"] }] };
  // 解析器不剥行内注释：照着样例在值后面写 # 说明，会被整个当成值。
  const base = "entry_kind: truth\ncase_id: c1\ntruth_code: T1\n";
  const bad = [
    ["strict_eligible: false   # 真值冲突", /strict_eligible 只能写 true 或 false（现在是「false   # 真值冲突」）/],
    ["strict_eligible: no", /strict_eligible 只能写 true 或 false/],
    ["strict_eligible: true\nexclusion_reason: truth_conflict", /自相矛盾/],
    ["strict_eligible: false\nexclusion_reason: 数据缺失", /exclusion_reason 不认识/],
    ["same_item: S1, S2   # 已生效同物", /same_item 里「S2   # 已生效同物」中间带空白/],
    ["pack_diff: P1\u3000P2", /pack_diff 里「P1\u3000P2」中间带空白/],
  ];
  for (const [fm, pattern] of bad) {
    const root = path.join(tmp(), "truth-bad");
    writeTruth(root, "c1.md", base + fm);
    assert.throws(() => evaluate({ truthRoot: root, runs: runsOne, version: VERSION }), pattern, fm);
  }
  // 真值主码：带注释、写多个，都不猜。
  for (const [line, pattern] of [
    ["truth_code: T1   # 说明", /truth_code 里「T1   # 说明」中间带空白/],
    ["truth_code: T1, T2", /只能有一个真值主码（现在 2 个）/],
  ]) {
    const root = path.join(tmp(), "truth-bad-code");
    writeTruth(root, "c1.md", `entry_kind: truth\ncase_id: c1\n${line}`);
    assert.throws(() => evaluate({ truthRoot: root, runs: runsOne, version: VERSION }), pattern, line);
  }
  assert.throws(() => readTruthRoot(path.join(tmp(), "no-such-root")), /真值根不存在/);

  // 写法上的合法变体照常接受：大小写不敏感的 False、数组与多行列表。
  writeTruth(dir, "c2.md", "entry_kind: truth\ncase_id: c2\ntruth_code: T2\nstrict_eligible: False\nsame_item: [S1, S2]");
  writeTruth(dir, "c3.md", "entry_kind: truth\ncase_id: c3\ntruth_code: T3\npack_diff:\n  - P1\n  - P2");
  const ok = evaluate({ truthRoot: dir, runs: { runs: [
    { case_id: "c1", candidates: ["T1"] },
    { case_id: "c2", candidates: ["S2"] },
    { case_id: "c3", candidates: ["P2"] },
  ] }, version: VERSION });
  assert.equal(ok.metrics.code.top5.total, 2, "False 照常剔除，分母 3 − 1");
  assert.equal(ok.metrics.exclusions.not_strict_eligible, 1, "false 没写原因，归其它剔除");
  assert.equal(ok.rows.find(r => r.case_id === "c2").same_item_rank, 1);
  assert.equal(ok.rows.find(r => r.case_id === "c3").same_item_rank, 1, "包装差异计入同物");
});

test("评测: 剔除三项互斥，加起来恒等于剔除总数", () => {
  const dir = path.join(tmp(), "truth-excl");
  writeTruth(dir, "c1.md", "entry_kind: truth\ncase_id: c1\ntruth_code: T1");
  writeTruth(dir, "c2.md", "entry_kind: truth\ncase_id: c2\ntruth_code: T2\nstrict_eligible: false\nexclusion_reason: truth_conflict");
  writeTruth(dir, "c3.md", "entry_kind: truth\ncase_id: c3\ntruth_code: T3\nstrict_eligible: false\nexclusion_reason: duplicate_case");
  writeTruth(dir, "c4.md", "entry_kind: truth\ncase_id: c4\ntruth_code: T4\nstrict_eligible: false");
  const result = evaluate({ truthRoot: dir, runs: { runs: [
    { case_id: "c1", candidates: ["T1"] },
    { case_id: "c2", candidates: ["T2"] },
    { case_id: "c3", candidates: ["T3"] },
    { case_id: "c4", candidates: ["T4"] },
  ] }, version: VERSION });
  const e = result.metrics.exclusions;
  assert.deepEqual(e, { truth_conflict: 1, duplicate_case: 1, not_strict_eligible: 1 });
  assert.equal(e.truth_conflict + e.duplicate_case + e.not_strict_eligible, result.total - result.metrics.code.top5.total);
  // 被剔除的用例哪怕全中，也不进严格口径的分子。
  assert.deepEqual(result.metrics.code.top1, { hit: 1, total: 1 });
  assert.equal(result.rows.find(r => r.case_id === "c4").diff_reason, "not_strict_eligible");
});

test("评测: 业务可替代单列统计，不计入同物；命中时不记成未进池", () => {
  const dir = path.join(tmp(), "truth-alt");
  writeTruth(dir, "c1.md", "entry_kind: truth\ncase_id: c1\ntruth_code: T1\nbusiness_alt: B1");
  writeTruth(dir, "c2.md", "entry_kind: truth\ncase_id: c2\ntruth_code: T2\nbusiness_alt: B2");
  writeTruth(dir, "c3.md", "entry_kind: truth\ncase_id: c3\ntruth_code: T3\nbusiness_alt: B3");
  const result = evaluate({ truthRoot: dir, runs: { runs: [
    { case_id: "c1", candidates: ["B1"] },
    { case_id: "c2", candidates: ["A", "B", "C", "D", "E", "F", "B2"] },
    { case_id: "c3", candidates: ["A"] },
  ] }, version: VERSION });
  assert.deepEqual(result.metrics.business_alt.top5, { hit: 1, total: 3 });
  assert.deepEqual(result.metrics.same_item.top5, { hit: 0, total: 3 }, "业务可替代不算同物");
  assert.deepEqual(result.metrics.code.top5, { hit: 0, total: 3 }, "也不算编码命中");
  const byId = Object.fromEntries(result.rows.map(r => [r.case_id, r]));
  assert.equal(byId.c1.diff_reason, "业务可替代命中（不计入同物）");
  assert.equal(byId.c2.diff_reason, "进池排丢", "替代码排在前五之外，同样是进池排丢");
  assert.equal(byId.c3.diff_reason, "未进池");
  assert.match(renderReport(result), /业务可替代（单列，不计入同物） \| 1\/3/);
});

test("评测: 同物码排到前五之外记进池排丢；只有大小写不同不算命中但点明", () => {
  const dir = path.join(tmp(), "truth-rank");
  writeTruth(dir, "c1.md", "entry_kind: truth\ncase_id: c1\ntruth_code: T1\nsame_item: S1");
  writeTruth(dir, "c2.md", "entry_kind: truth\ncase_id: c2\ntruth_code: t2");
  writeTruth(dir, "c3.md", "entry_kind: truth\ncase_id: c3\ntruth_code: T3");
  writeTruth(dir, "c4.md", "entry_kind: truth\ncase_id: c4\ntruth_code: T4");
  const result = evaluate({ truthRoot: dir, runs: { runs: [
    { case_id: "c1", candidates: ["A", "B", "C", "D", "E", "F", "S1"] },
    { case_id: "c2", candidates: ["T2"] },
    { case_id: "c3", candidates: ["T3"], state: "degraded" },
    { case_id: "c4", candidates: ["A"], state: "degraded" },
  ] }, version: VERSION });
  const byId = Object.fromEntries(result.rows.map(r => [r.case_id, r]));
  assert.equal(byId.c1.diff_reason, "进池排丢", "同物码在第 7 位：进了池，排丢");
  assert.equal(byId.c2.diff_reason, "编码大小写不一致");
  assert.equal(byId.c2.code_hit_top5, false, "大小写不同不替它算命中");
  assert.equal(byId.c3.diff_reason, null, "降级但命中：降级记在状态列，这里没有差异");
  assert.equal(byId.c3.state, "degraded");
  assert.equal(byId.c4.diff_reason, "降级返回");
  assert.deepEqual(result.metrics.code.top5, { hit: 1, total: 4 });
});

test("评测: 逐例表带输入摘要；输入里的竖线不会撑破表格", () => {
  const dir = path.join(tmp(), "truth-input");
  writeTruth(dir, "c1.md", "entry_kind: truth\ncase_id: c1\ntruth_code: T1\ninput: 带竖线|的输入");
  const result = evaluate({ truthRoot: dir, runs: { runs: [{ case_id: "c1", candidates: ["T1"] }] }, version: VERSION });
  assert.equal(result.rows[0].input, "带竖线|的输入");
  const md = renderReport(result);
  const table = md.slice(md.indexOf("| 用例 |")).split("\n").filter(l => l.startsWith("|"));
  const cols = table.map(l => l.replace(/\\\|/g, "").split("|").length);
  assert.equal(new Set(cols).size, 1, "表头与每一行的列数一致");
  assert.match(md, /\| c1 \| 带竖线\\\|的输入 \| success_with_candidates \| T1 \| T1 \| Top1 \| Top1 \| 未中 \| — \|/);
});

test("评测: 规格文档里的真值样例本身就是合法的真值条目", () => {
  // 样例教错写法，照抄的人就会算出错数字：样例必须过得了解析器。
  // 行尾先归一：Windows 上检出的工作树是 CRLF。
  const spec = fs.readFileSync(SPEC, "utf8").replace(/\r\n/g, "\n");
  const samples = [...spec.matchAll(/```markdown\n([\s\S]*?)\n```/g)]
    .map(m => m[1])
    .filter(block => block.startsWith("---\nentry_kind: truth"));
  assert.equal(samples.length, 2, "规格 2.3 应有一份合格用例与一份剔除用例");
  const dir = path.join(tmp(), "truth-from-spec");
  samples.forEach((block, i) => writeTruth(dir, `sample-${i}.md`, block.split("\n").slice(1, -1).join("\n")));
  const truths = readTruthRoot(dir);
  assert.equal(truths.size, 2);
  const kept = [...truths.values()].find(t => t.strict_eligible);
  const dropped = [...truths.values()].find(t => !t.strict_eligible);
  assert.deepEqual(kept.same_item, ["码A", "码B"]);
  assert.deepEqual(kept.pack_diff, ["码C"]);
  assert.deepEqual(kept.business_alt, ["码D"]);
  assert.equal(kept.input, "这条用例问的是什么，一句话");
  assert.equal(dropped.exclusion_reason, "truth_conflict");
});

