import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBenchLibrary, benchOne, renderBench, runBench } from "../scripts/bench.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "duiying-bench-test-"));
}

test("造库：条目数、frontmatter、三档查询", () => {
  const dir = tmp();
  try {
    const lib = buildBenchLibrary(dir, 40);
    assert.equal(lib.count, 40);
    assert.equal(fs.readdirSync(dir).length, 40);
    const text = fs.readFileSync(path.join(dir, "p7.md"), "utf8");
    assert.match(text, /entry_kind: product/);
    assert.match(text, /material_code: P000007/);
    assert.match(text, /型号 M-7/);
    assert.deepEqual(lib.queries.map(q => q.kind), ["exact_model", "brand", "broad"]);
    // 精确型号这条必须真的存在，否则量到的「命中 0」是夹具错了，不是检索慢。
    assert.match(lib.queries[0].keywords[0], /^M-\d+$/);
    assert.ok(fs.existsSync(path.join(dir, `p${lib.queries[0].keywords[0].slice(2)}.md`)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("单组合计时：跑满 repeat 次、精确型号有命中", () => {
  const dir = tmp();
  try {
    buildBenchLibrary(dir, 40);
    const exact = benchOne({ root: dir, keywords: ["M-13"], repeat: 1 });
    assert.equal(exact.runs, 1);
    assert.ok(exact.median > 0);
    assert.ok(exact.p95 >= exact.median);
    assert.ok(exact.hits >= 1);

    const brand = benchOne({ root: dir, keywords: ["乙牌"], repeat: 2, useLinks: false });
    assert.equal(brand.runs, 2);
    assert.ok(brand.max >= brand.min);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("矩阵：行数 = 规模 × 查询 × 扩散，跑完删临时库", () => {
  const base = tmp();
  try {
    const { rows, keptDirs } = runBench({ sizes: [30], repeat: 1, rootBase: base });
    assert.equal(rows.length, 6);
    assert.ok(rows.every(r => r.size === 30 && r.median > 0));
    assert.deepEqual(rows.map(r => r.useLinks), [true, false, true, false, true, false]);
    assert.equal(keptDirs.length, 0);
    assert.equal(fs.readdirSync(base).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("--keep：库留在原地", () => {
  const base = tmp();
  try {
    const { keptDirs } = runBench({ sizes: [20], repeat: 1, rootBase: base, keep: true });
    assert.equal(keptDirs.length, 1);
    assert.ok(fs.existsSync(keptDirs[0]));
    assert.equal(fs.readdirSync(keptDirs[0]).length, 20);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("渲染：表头、中文档位、读法说明", () => {
  const md = renderBench({
    rows: [
      { size: 100, kind: "exact_model", keywords: "M-33", useLinks: true, runs: 1, median: 1.5, p95: 1.5, min: 1.5, max: 1.5, hits: 1 },
      { size: 100, kind: "broad", keywords: "尺类", useLinks: false, runs: 1, median: 12.25, p95: 12.25, min: 12.25, max: 12.25, hits: 25 },
    ],
  });
  assert.match(md, /\| 库规模 \| 查询 \| 扩散 \|/);
  assert.match(md, /精确型号/);
  assert.match(md, /宽泛类目/);
  assert.match(md, /1\.5/);
  assert.match(md, /12\.3/);
  assert.match(md, /单进程、同步、无缓存/);
});
