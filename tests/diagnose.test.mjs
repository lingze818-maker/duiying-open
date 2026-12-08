import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { attributeGap, diagnoseGaps, renderGapReport } from "../engine/diagnose.mjs";
import { search, runDoctor } from "../engine/core.mjs";

const RUNNER = fileURLToPath(new URL("../scripts/recall-diagnose.mjs", import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-diagnose-"));
}

// ---- 归因判定：三类各两例 + 证据不足 ----

test("归因: 任一路都没召回——两例都判 miss_all_channels", () => {
  for (const id of ["m1", "m2"]) {
    const r = attributeGap({
      case_id: id,
      truth_code: "T9",
      channels: { lexical: ["A1", "A2"], vector: ["B1"] },
      pool: ["A1", "A2", "B1"],
      shown: ["A1"],
    });
    assert.equal(r.gap, "miss_all_channels", id);
    assert.match(r.reason, /任何通道的候选里都没有/);
    assert.deepEqual(r.channels, ["lexical", "vector"]);
  }
});

test("归因: 进了通道没进池——两例都判 ranked_below_cut", () => {
  for (const id of ["c1", "c2"]) {
    const r = attributeGap({
      case_id: id,
      truth_code: "T7",
      channels: { lexical: ["A1", "T7"], vector: [] },
      pool: ["A1", "A2"],
      shown: ["A1"],
    });
    assert.equal(r.gap, "ranked_below_cut", id);
    assert.deepEqual(r.source_ranks, [{ channel: "lexical", rank: 2 }]);
    assert.match(r.reason, /没进融合池/);
  }
});

test("归因: 进了池没排上——两例都判 in_pool_not_ranked", () => {
  for (const id of ["r1", "r2"]) {
    const r = attributeGap({
      case_id: id,
      truth_code: "T5",
      channels: { lexical: ["A1", "T5"] },
      pool: ["A1", "A2", "T5"],
      shown: ["A1", "A2"],
    });
    assert.equal(r.gap, "in_pool_not_ranked", id);
    assert.equal(r.pool_rank, 3);
    assert.match(r.reason, /进了融合池（第 3 位）/);
  }
});

test("归因: 证据不足不猜；已经展示的不硬塞进三类", () => {
  const noLog = attributeGap({ case_id: "x1", truth_code: "T1", pool: ["T1"] });
  assert.equal(noLog.gap, "insufficient_evidence");
  assert.match(noLog.reason, /没有通道候选日志/);

  const noTruth = attributeGap({ case_id: "x2", channels: { lexical: ["T1"] } });
  assert.equal(noTruth.gap, "insufficient_evidence");
  assert.match(noTruth.reason, /没给真值码/);

  const emptyLists = attributeGap({ case_id: "x3", truth_code: "T1", channels: { lexical: [], vector: [] } });
  assert.equal(emptyLists.gap, "insufficient_evidence");

  const hit = attributeGap({
    case_id: "x4", truth_code: "T1",
    channels: { lexical: ["T1", "A1"] }, pool: ["T1"], shown: ["T1"],
  });
  assert.equal(hit.gap, "hit");
  assert.equal(hit.shown_rank, 1);
});

test("归因: 批量计数与 markdown 表", () => {
  const result = diagnoseGaps([
    { case_id: "a", truth_code: "T", channels: { lexical: ["X"] } },
    { case_id: "b", truth_code: "T", channels: { lexical: ["T", "X"] }, pool: ["X"] },
    { case_id: "c", truth_code: "T", channels: { lexical: ["T"] }, pool: ["T"], shown: ["X"] },
    { case_id: "d", truth_code: "T" },
  ]);
  assert.equal(result.total, 4);
  assert.deepEqual(result.counts, {
    miss_all_channels: 1, ranked_below_cut: 1, in_pool_not_ranked: 1, insufficient_evidence: 1, hit: 0,
  });
  const md = renderGapReport(result, { version: "w1/k1/p1" });
  assert.match(md, /# 召回诊断/);
  assert.match(md, /任一路都没召回 1/);
  for (const id of ["a", "b", "c", "d"]) assert.ok(md.includes(`| ${id} |`), id);
});

// ---- search() 的输出字段：只加输出，不动排序 ----

function corpus() {
  const root = tmp();
  const put = (rel, body) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, "utf8");
  };
  put("部署/发布.md", "---\ndate: 2026-03-01\n---\n\n# 发布流程\n\n发布前跑回归，回滚要先停流量。\n");
  put("部署/回滚.md", "---\ndate: 2026-04-10\n---\n\n# 回滚演练\n\n这次回滚演练用了十二分钟，停流量那一步耽搁了。\n");
  put("选型/数据库.md", "---\ndate: 2026-02-01\n---\n\n# 数据库选型\n\n数据库选 SQLite 起步，回滚要留备份。\n");
  put("会议/周会.md", "---\ndate: 2026-03-15\n---\n\n# 周会\n\n本周完成发布文档。\n");
  return root;
}

test("输出字段: 展示的结果都有 in_pool，词面名次按词面分给；顺序与分数不受影响", () => {
  const root = corpus();
  const opts = { roots: [root], keywords: ["发布", "回滚"], limit: 10, rerank: false };
  const first = search({ ...opts });
  assert.ok(first.results.length >= 2);
  // 每条展示的结果都标了进池；至少有一条带词面名次。
  for (const r of first.results) {
    assert.equal(r.in_pool, true);
    assert.ok(r.source_rank && r.source_rank.lexical >= 1, r.title);
  }
  // 词面名次与展示顺序一致（纯词面查询、无重排时）。
  const lexicalRanks = first.results.map(r => r.source_rank.lexical);
  assert.deepEqual(lexicalRanks, [...lexicalRanks].sort((a, b) => a - b));
  // 分数单调不增：新字段没有把排序搅乱。
  const scores = first.results.map(r => r.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  // 重复跑结果一致。
  const second = search({ ...opts });
  assert.deepEqual(second.results.map(r => [r.path, r.score, r.source_rank]), first.results.map(r => [r.path, r.score, r.source_rank]));
});

test("输出字段: 联想带出来的邻居没有词面名次时，不给 source_rank", () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, "笔记"));
  fs.writeFileSync(path.join(root, "笔记", "邻居.md"),
    "---\ndate: 2026-01-01\n---\n\n# 邻居条目\n\n贝塔 伽马 德尔塔。仓库盘点记录。\n", "utf8");
  fs.writeFileSync(path.join(root, "笔记", "起点.md"),
    "---\ndate: 2026-01-02\n---\n\n# 起点\n\n阿尔法 贝塔 伽马 德尔塔。常规说明。\n", "utf8");
  const r = search({ roots: [root], keywords: ["阿尔法"], limit: 10, rerank: false });
  const neighbour = r.results.find(x => x.path === "笔记/邻居.md");
  assert.ok(neighbour, "邻居应被联想带出");
  assert.equal(neighbour.source_rank, undefined, "没有通道名次的条目不给 source_rank");
  assert.equal(neighbour.in_pool, true, "但它在池里");
});

test("输出字段: 向量通道的名次也标出来", () => {
  const root = corpus();
  const store = {
    search(vec, k) {
      return [{ id: "选型/数据库.md", score: 0.9 }, { id: "部署/回滚.md", score: 0.5 }].slice(0, k);
    },
  };
  const r = search({
    roots: [root], keywords: ["数据库"], limit: 10, rerank: false,
    vector: { store, queryVec: { tag: "v" } },
  });
  const db = r.results.find(x => x.path === "选型/数据库.md");
  assert.ok(db);
  assert.equal(db.source_rank.vector, 1, "向量第一");
  const rollback = r.results.find(x => x.path === "部署/回滚.md");
  if (rollback) assert.equal(rollback.source_rank.vector, 2);
});

// ---- runDoctor 接入 ----

test("doctor: 给了失败例才多归因行与 gaps；不给时与原来一致", () => {
  const root = corpus();
  const plain = runDoctor([root]);
  assert.equal(plain.gaps, undefined);
  assert.equal(plain.report.some(r => r.type === "attribution_gap"), false);

  const withFailures = runDoctor([root], undefined, { failures: [
    { case_id: "f1", truth_code: "T9", channels: { lexical: ["A"] } },
    { case_id: "f2", truth_code: "T8", channels: { lexical: ["T8"] }, pool: ["A"] },
  ] });
  const rows = withFailures.report.filter(r => r.type === "attribution_gap");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].file, "f1");
  assert.match(rows[0].detail, /miss_all_channels/);
  assert.equal(withFailures.gaps.total, 2);
  assert.equal(withFailures.gaps.counts.ranked_below_cut, 1);
  // 既有体检项数量不变。
  assert.equal(withFailures.report.filter(r => r.type !== "attribution_gap").length, plain.report.length);
});

// ---- CLI ----

test("CLI: 读失败例出归因表，可写文件；缺文件时直说", () => {
  const dir = tmp();
  const casesFile = path.join(dir, "cases.json");
  fs.writeFileSync(casesFile, JSON.stringify({
    version: "w1/k1/p1",
    cases: [
      { case_id: "a", truth_code: "T", channels: { lexical: ["X"] } },
      { case_id: "b", truth_code: "T", channels: { lexical: ["T"] }, pool: ["T"], shown: ["X"] },
    ],
  }), "utf8");
  const reportFile = path.join(dir, "gap.md");
  const res = spawnSync(process.execPath, [RUNNER, "--cases", casesFile, "--report", reportFile], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /# 召回诊断/);
  assert.match(res.stdout, /w1\/k1\/p1/);
  assert.ok(fs.readFileSync(reportFile, "utf8").includes("| b |"));

  const missing = spawnSync(process.execPath, [RUNNER], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--cases/);
});
