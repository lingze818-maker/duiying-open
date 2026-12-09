import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildMetrics, renderMetrics } from "../scripts/metrics-report.mjs";

const VERSION = { workflow: "wf-1", knowledge: "k-1", product: "p-1", run_at: "2026-12-09T10:00" };

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-metrics-"));
}

function put(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

/** 语料根：两个采购事实、两张知识卡（一张沉默、一张被取代）。 */
function corpus(root, { silentCode = "", breakChain = false } = {}) {
  put(root, "products/001.md", "---\nentry_kind: product\nmaterial_code: C001\n---\n\n# 商品一\n\n内容。\n");
  put(root, "products/002.md", "---\nentry_kind: product\nmaterial_code: C002\n---\n\n# 商品二\n\n内容。\n");
  put(root, "knowledge/k1.md", "---\nentry_kind: knowledge\nreview_status: approved\n---\n\n# 知识一\n\n一类规则。\n");
  put(root, "knowledge/silent.md", [
    "---", "entry_kind: knowledge", "suppress: true",
    silentCode ? `material_code: ${silentCode}` : "", "---", "", "# 沉默卡", "", "旧规则。", "",
  ].filter(l => l !== "").join("\n"));
  put(root, "knowledge/sup1.md", "---\nentry_kind: knowledge\nsuperseded_by: knowledge/k1.md\n---\n\n# 被取代\n\n旧。\n");
  if (breakChain) {
    put(root, "knowledge/broken.md", "---\nentry_kind: knowledge\nsuperseded_by: knowledge/不存在.md\n---\n\n# 断链\n\n旧。\n");
  }
}

function truth(root) {
  put(root, "A.md", "---\nentry_kind: truth\ncase_id: A\ntruth_code: C001\ninput: 甲类物料\n---\n\n# A\n");
  put(root, "B.md", "---\nentry_kind: truth\ncase_id: B\ntruth_code: C002\ninput: 乙类物料\n---\n\n# B\n");
}

const RUNS = [
  { case_id: "A", candidates: ["C001", "X9", "Y9"], state: "success_with_candidates" },
  { case_id: "B", candidates: ["X9", "Y9"], state: "success_with_candidates" },
];

function base(root, extra = {}) {
  const truthRoot = path.join(root, "_truth");
  return buildMetrics({ root, truthRoot, runs: RUNS, version: VERSION, ...extra });
}

const item = (report, id) => report.items.find(i => i.id === id);

test("指标: 14 条齐全，召回组直接取 evaluate 的口径", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  const r = base(root);
  assert.equal(r.items.length, 14);
  assert.deepEqual(r.items.map(i => i.id), ["S1", "S2", "S3", "S4", "K1", "K2", "T1", "T2", "W1", "W2", "L1", "L2", "E1", "E2"]);
  // S1/S2：A 命中、B 未进池 → 1/2，均低于线
  assert.equal(item(r, "S1").numerator, 1);
  assert.equal(item(r, "S1").denominator, 2);
  assert.equal(item(r, "S1").status, "fail");
  assert.equal(item(r, "S2").status, "fail");
  // 覆盖率 2/2 → 达标
  assert.equal(item(r, "S3").status, "pass");
  // 未进池 1/2，只记录不设线
  assert.equal(item(r, "S4").numerator, 1);
  assert.equal(item(r, "S4").status, "info");
});

test("指标: 采信组按码映射回条目——采购事实算已确认，未关联的码单列在说明里", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  const r = base(root);
  const k1 = item(r, "K1");
  assert.equal(k1.numerator, 1, "只有 C001 能映射到条目");
  assert.equal(k1.denominator, 1);
  assert.equal(k1.status, "pass");
  assert.match(k1.note, /4 个候选码在根里找不到条目/);
  assert.equal(item(r, "K2").status, "pass");
});

test("指标: 沉默条目混进候选时，T1 立刻掉下来（不放过泄漏）", () => {
  const root = tmp();
  corpus(root, { silentCode: "C-SILENT" });
  truth(path.join(root, "_truth"));
  const runs = RUNS.map(r => (r.case_id === "A" ? { ...r, candidates: ["C-SILENT", "C001"] } : r));
  const r = buildMetrics({ root, truthRoot: path.join(root, "_truth"), runs, version: VERSION });
  const t1 = item(r, "T1");
  assert.equal(t1.numerator, 0);
  assert.equal(t1.denominator, 1);
  assert.equal(t1.status, "fail");
});

test("指标: 取代链断链时 T2 报未达标", () => {
  const root = tmp();
  corpus(root, { breakChain: true });
  truth(path.join(root, "_truth"));
  const r = base(root);
  const t2 = item(r, "T2");
  assert.equal(t2.denominator, 2);
  assert.equal(t2.numerator, 1);
  assert.equal(t2.status, "fail");
});

test("指标: 缺日志/缺计时/缺权限表一律标缺数据，不拿 0 冒充达标", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  const r = base(root);
  for (const id of ["W1", "W2", "L2", "E1", "E2"]) assert.equal(item(r, id).status, "no-data", id);
  const md = renderMetrics(r);
  assert.match(md, /缺数据/);
  assert.match(md, /合计 14 条/);
});

test("指标: 给了勘误日志、计时与权限表就真算；权限泄漏会被抓出来", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  const log = [
    { action: "correction", target: "ingest/a.md", ok: true, still_returned: false, by: "zhang", at: "2026-12-09 09:00" },
    { action: "correction", target: "ingest/b.md", ok: true, still_returned: false, by: "zhang", at: "2026-12-09 09:05" },
  ];
  const timings = [10, 12, 11, 15, 14, 13, 16, 12];
  const config = {
    libs: { common: { readers: ["*"] }, truth_a: { readers: ["evaluator"], truth: true } },
    users: { zhang: { libs: ["common"] }, leaky: { libs: ["*"] }, ev: { libs: ["truth_a"], evaluator: true } },
  };
  const r = buildMetrics({
    root, truthRoot: path.join(root, "_truth"), runs: RUNS, version: VERSION,
    ingestLog: log, timings, config, before: RUNS,
  });
  assert.equal(item(r, "W1").status, "pass");
  assert.equal(item(r, "W2").status, "pass");
  assert.equal(item(r, "E1").numerator, 16, "P95 取排序后的第 95 百分位（8 个样本 → 最大值）");
  // leaky 的 libs 有 "*"，但真值库不给非评测身份——resolveUserLibs 会把它挡掉，因此不泄漏
  assert.equal(item(r, "E2").numerator, 0);
  assert.equal(item(r, "E2").status, "pass");
  // 前后同批 → 增益 0，记 info 而不是达标
  assert.equal(item(r, "L2").status, "info");
  assert.equal(item(r, "L2").value, 0);
});

test("分层: 按调用方给的组拆开算召回，未分到组的单列，不硬塞", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  // A 命中 Top1、B 未进池；把 A 分到「一类」，B 不分组
  const r = buildMetrics({
    root, truthRoot: path.join(root, "_truth"), runs: RUNS, version: VERSION,
    strata: { 一类: ["A"] },
  });
  assert.ok(Array.isArray(r.strata));
  const first = r.strata.find(g => g.name === "一类");
  assert.equal(first.cases, 1);
  assert.deepEqual(first.top1, { hit: 1, total: 1 });
  assert.deepEqual(first.notInPool, { hit: 0, total: 1 });
  const rest = r.strata.find(g => g.name === "未分组");
  assert.equal(rest.cases, 1, "B 单列，不塞进「一类」");
  assert.deepEqual(rest.top5, { hit: 0, total: 1 });

  const md = renderMetrics(r);
  assert.match(md, /分层召回/);
  assert.match(md, /未分组/);
});

test("分层: 两种写法都收；分组里写了不存在的用例号会提示", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  const byCase = buildMetrics({ root, truthRoot: path.join(root, "_truth"), runs: RUNS, version: VERSION, strata: { A: "一类", B: "一类" } });
  const g = byCase.strata.find(x => x.name === "一类");
  assert.equal(g.cases, 2);
  assert.equal(byCase.strata.some(x => x.name === "未分组"), false, "全分完了就没有未分组行");

  const withGhost = buildMetrics({ root, truthRoot: path.join(root, "_truth"), runs: RUNS, version: VERSION, strata: { 一类: ["A", "不存在"] } });
  assert.deepEqual(withGhost.strata.unknown, ["不存在"]);
  assert.match(renderMetrics(withGhost), /找不到/);
});

test("分层: 不给分组时输出与原来一致", () => {
  const root = tmp();
  corpus(root); truth(path.join(root, "_truth"));
  const r = base(root);
  assert.equal(r.strata, null);
  const md = renderMetrics(r);
  assert.equal(md.includes("分层召回"), false);
});
